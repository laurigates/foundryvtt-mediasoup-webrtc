//! Opt-in audio tap for session transcription (ADR-005).
//!
//! For every audio producer of a peer that consented (`transcribe: true` in
//! `authenticate`), the room opens a consumer on a per-room `DirectTransport`.
//! The consumer's RTP callback pushes each packet into a bounded queue, and a
//! forwarder task streams the queue to an external service (Session Scribe)
//! over one WebSocket.
//!
//! Nothing here may block: mediasoup calls `on_rtp` on its own thread. When the
//! RTP queue is full, packets are dropped and counted.
//!
//! # Tap protocol v1
//!
//! - Text frame: JSON control event, `streamStart` or `streamStop`.
//! - Binary frame: 4-byte big-endian stream id, then one RTP packet as the
//!   consumer emitted it.

use crate::error::{MediaSoupError, Result};
use dashmap::DashMap;
use event_listener_primitives::HandlerId;
use futures_util::{SinkExt, StreamExt};
use mediasoup::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::{OnceCell, mpsc};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tracing::{debug, info, warn};

/// Version carried in every control event.
pub const TAP_PROTOCOL_VERSION: u8 = 1;

/// Capacity of the RTP queue between mediasoup callbacks and the forwarder.
/// At ~50 packets/s per speaker this is about 10 s of audio for 8 speakers.
pub const TAP_RTP_QUEUE_CAPACITY: usize = 4096;

/// Longest wait between reconnect attempts to the tap endpoint.
pub const TAP_MAX_BACKOFF: Duration = Duration::from_secs(30);

/// Where the tap sends audio (`MEDIASOUP_TAP_URL`, `MEDIASOUP_TAP_TOKEN`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TapConfig {
    /// `ws://` URL of the transcription service.
    pub url: String,
    /// Sent as `Authorization: Bearer <token>` when set.
    pub token: Option<String>,
}

impl TapConfig {
    /// Validate the endpoint. Only `ws://` is accepted: the server is built
    /// without a TLS client, so run the tap over a private network (loopback,
    /// a Docker network or a WireGuard/Tailscale link).
    pub fn validate(&self) -> Result<()> {
        if self.url.starts_with("ws://") {
            Ok(())
        } else if self.url.starts_with("wss://") {
            Err(MediaSoupError::Config(
                "MEDIASOUP_TAP_URL: wss:// is not supported; use ws:// over a private network"
                    .to_string(),
            ))
        } else {
            Err(MediaSoupError::Config(format!(
                "MEDIASOUP_TAP_URL must start with ws://, got '{}'",
                self.url
            )))
        }
    }
}

/// What the consumer of one tapped producer looks like to the receiver.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamInfo {
    pub stream_id: u32,
    pub room_id: String,
    pub user_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_name: Option<String>,
    pub producer_id: String,
    pub mime_type: String,
    pub clock_rate: u32,
    pub channels: u8,
    pub payload_type: u8,
}

/// One event on the tap.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TapEvent {
    Start(StreamInfo),
    Rtp { stream_id: u32, packet: Vec<u8> },
    Stop { stream_id: u32 },
}

impl TapEvent {
    /// The WebSocket frame for this event (tap protocol v1).
    pub fn to_message(&self) -> Message {
        match self {
            TapEvent::Start(info) => {
                let mut value = serde_json::to_value(info).unwrap_or_default();
                if let Some(object) = value.as_object_mut() {
                    object.insert("type".into(), "streamStart".into());
                    object.insert("version".into(), TAP_PROTOCOL_VERSION.into());
                }
                Message::text(value.to_string())
            }
            TapEvent::Stop { stream_id } => Message::text(
                serde_json::json!({
                    "type": "streamStop",
                    "version": TAP_PROTOCOL_VERSION,
                    "streamId": stream_id,
                })
                .to_string(),
            ),
            TapEvent::Rtp { stream_id, packet } => {
                Message::binary(encode_rtp_frame(*stream_id, packet))
            }
        }
    }
}

/// Binary frame: big-endian stream id, then the RTP packet.
pub fn encode_rtp_frame(stream_id: u32, packet: &[u8]) -> Vec<u8> {
    let mut frame = Vec::with_capacity(4 + packet.len());
    frame.extend_from_slice(&stream_id.to_be_bytes());
    frame.extend_from_slice(packet);
    frame
}

/// Inverse of [`encode_rtp_frame`]. `None` for a frame too short to hold a
/// stream id.
pub fn decode_rtp_frame(frame: &[u8]) -> Option<(u32, &[u8])> {
    let (id, packet) = frame.split_first_chunk::<4>()?;
    Some((u32::from_be_bytes(*id), packet))
}

/// Delay before reconnect attempt `attempt` (0-based): 1 s doubling to
/// [`TAP_MAX_BACKOFF`].
pub fn backoff_delay(attempt: u32) -> Duration {
    let secs = 1u64.checked_shl(attempt.min(16)).unwrap_or(u64::MAX);
    Duration::from_secs(secs).min(TAP_MAX_BACKOFF)
}

/// The live streams, kept by the forwarder so a reconnect can replay their
/// `streamStart` events.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ActiveStreams(BTreeMap<u32, StreamInfo>);

impl ActiveStreams {
    /// Track a control event. RTP events change nothing.
    pub fn apply(&mut self, event: &TapEvent) {
        match event {
            TapEvent::Start(info) => {
                self.0.insert(info.stream_id, info.clone());
            }
            TapEvent::Stop { stream_id } => {
                self.0.remove(stream_id);
            }
            TapEvent::Rtp { .. } => {}
        }
    }

    /// `streamStart` events for every live stream, in stream id order.
    pub fn replay(&self) -> Vec<TapEvent> {
        self.0.values().cloned().map(TapEvent::Start).collect()
    }

    pub fn len(&self) -> usize {
        self.0.len()
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// Server-wide tap: hands out stream ids and owns the queues.
///
/// Control events go through an unbounded channel (they are rare, and losing
/// one would desynchronize the receiver); RTP goes through a bounded one.
#[derive(Debug)]
pub struct AudioTap {
    control: mpsc::UnboundedSender<TapEvent>,
    rtp: mpsc::Sender<TapEvent>,
    next_stream_id: AtomicU32,
    dropped: AtomicU64,
}

/// Receiving ends of an [`AudioTap`], for [`run_forwarder`].
#[derive(Debug)]
pub struct TapReceivers {
    pub control: mpsc::UnboundedReceiver<TapEvent>,
    pub rtp: mpsc::Receiver<TapEvent>,
}

impl AudioTap {
    pub fn new(rtp_capacity: usize) -> (Arc<Self>, TapReceivers) {
        let (control_tx, control_rx) = mpsc::unbounded_channel();
        let (rtp_tx, rtp_rx) = mpsc::channel(rtp_capacity);
        let tap = Arc::new(Self {
            control: control_tx,
            rtp: rtp_tx,
            next_stream_id: AtomicU32::new(1),
            dropped: AtomicU64::new(0),
        });
        (
            tap,
            TapReceivers {
                control: control_rx,
                rtp: rtp_rx,
            },
        )
    }

    fn next_stream_id(&self) -> u32 {
        self.next_stream_id.fetch_add(1, Ordering::Relaxed)
    }

    fn send_control(&self, event: TapEvent) {
        if self.control.send(event).is_err() {
            debug!("Audio tap forwarder is gone; control event discarded");
        }
    }

    /// Queue one RTP packet without blocking. Returns whether it was queued.
    pub fn send_rtp(&self, stream_id: u32, packet: &[u8]) -> bool {
        let event = TapEvent::Rtp {
            stream_id,
            packet: packet.to_vec(),
        };
        match self.rtp.try_send(event) {
            Ok(()) => true,
            Err(_) => {
                let dropped = self.dropped.fetch_add(1, Ordering::Relaxed) + 1;
                if dropped.is_power_of_two() {
                    warn!("Audio tap queue full: {dropped} RTP packets dropped so far");
                }
                false
            }
        }
    }

    /// RTP packets dropped because the queue was full.
    pub fn dropped_packets(&self) -> u64 {
        self.dropped.load(Ordering::Relaxed)
    }
}

/// One tapped producer. Dropping it closes the consumer and emits
/// `streamStop`.
struct TapStream {
    stream_id: u32,
    tap: Arc<AudioTap>,
    _consumer: Consumer,
    _rtp_handler: HandlerId,
}

impl Drop for TapStream {
    fn drop(&mut self) {
        self.tap.send_control(TapEvent::Stop {
            stream_id: self.stream_id,
        });
    }
}

/// The tap's state inside one room: a lazily created `DirectTransport` and
/// the streams keyed by producer id.
pub struct RoomTap {
    tap: Arc<AudioTap>,
    room_id: String,
    transport: OnceCell<DirectTransport>,
    streams: Arc<DashMap<String, TapStream>>,
}

impl std::fmt::Debug for RoomTap {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RoomTap")
            .field("room_id", &self.room_id)
            .field("streams", &self.streams.len())
            .finish()
    }
}

/// The router's capabilities in the shape a consumer request takes. The
/// finalized form only adds fields the plain form accepts.
fn consumer_capabilities(router: &Router) -> Result<RtpCapabilities> {
    let finalized = serde_json::to_value(router.rtp_capabilities())?;
    Ok(serde_json::from_value(finalized)?)
}

/// Codec details of a consumer's first (only) audio codec.
fn audio_codec(consumer: &Consumer) -> Option<(String, u32, u8, u8)> {
    match consumer.rtp_parameters().codecs.first()? {
        RtpCodecParameters::Audio {
            mime_type,
            payload_type,
            clock_rate,
            channels,
            ..
        } => {
            let mime = serde_json::to_value(mime_type)
                .ok()?
                .as_str()
                .map(str::to_string)?;
            Some((mime, clock_rate.get(), channels.get(), *payload_type))
        }
        RtpCodecParameters::Video { .. } => None,
    }
}

impl RoomTap {
    pub fn new(tap: Arc<AudioTap>, room_id: String) -> Self {
        Self {
            tap,
            room_id,
            transport: OnceCell::new(),
            streams: Arc::new(DashMap::new()),
        }
    }

    /// Number of producers currently tapped.
    pub fn stream_count(&self) -> usize {
        self.streams.len()
    }

    /// Whether `producer_id` is tapped.
    pub fn is_tapped(&self, producer_id: &str) -> bool {
        self.streams.contains_key(producer_id)
    }

    /// Start forwarding an audio producer. Emits `streamStart`, then one RTP
    /// event per packet until the producer closes or [`RoomTap::detach`] is
    /// called. Returns the stream id.
    pub async fn attach(
        &self,
        router: &Router,
        user_id: &str,
        user_name: Option<&str>,
        producer: &Producer,
    ) -> Result<u32> {
        if producer.kind() != MediaKind::Audio {
            return Err(MediaSoupError::InvalidRequest(
                "Only audio producers can be tapped".to_string(),
            ));
        }
        let producer_id = producer.id().to_string();
        if let Some(existing) = self.streams.get(&producer_id) {
            return Ok(existing.stream_id);
        }

        let transport = self
            .transport
            .get_or_try_init(|| async {
                router
                    .create_direct_transport(DirectTransportOptions::default())
                    .await
                    .map_err(|e| MediaSoupError::Transport(e.to_string()))
            })
            .await?;

        let consumer = transport
            .consume(ConsumerOptions::new(
                producer.id(),
                consumer_capabilities(router)?,
            ))
            .await
            .map_err(|e| MediaSoupError::Consumer(e.to_string()))?;

        let (mime_type, clock_rate, channels, payload_type) = audio_codec(&consumer)
            .ok_or_else(|| MediaSoupError::Consumer("Tap consumer has no audio codec".into()))?;

        let stream_id = self.tap.next_stream_id();
        self.tap.send_control(TapEvent::Start(StreamInfo {
            stream_id,
            room_id: self.room_id.clone(),
            user_id: user_id.to_string(),
            user_name: user_name.map(str::to_string),
            producer_id: producer_id.clone(),
            mime_type,
            clock_rate,
            channels,
            payload_type,
        }));

        let tap = self.tap.clone();
        let rtp_handler = consumer.on_rtp(move |packet| {
            tap.send_rtp(stream_id, packet);
        });

        // A closed producer closes its consumer; drop the stream so the
        // receiver gets `streamStop`.
        let streams: Weak<DashMap<String, TapStream>> = Arc::downgrade(&self.streams);
        let closed_id = producer_id.clone();
        consumer
            .on_producer_close(move || {
                if let Some(streams) = streams.upgrade() {
                    streams.remove(&closed_id);
                }
            })
            .detach();

        self.streams.insert(
            producer_id.clone(),
            TapStream {
                stream_id,
                tap: self.tap.clone(),
                _consumer: consumer,
                _rtp_handler: rtp_handler,
            },
        );
        info!(
            "Tapping producer {} of user {} in room {} as stream {}",
            producer_id, user_id, self.room_id, stream_id
        );
        Ok(stream_id)
    }

    /// Stop forwarding a producer. Returns whether it was tapped.
    pub fn detach(&self, producer_id: &str) -> bool {
        self.streams.remove(producer_id).is_some()
    }
}

/// Stream tap events to `config.url` until both queues close, reconnecting
/// with backoff. While disconnected, control events keep [`ActiveStreams`]
/// current and RTP is discarded.
pub async fn run_forwarder(config: TapConfig, mut receivers: TapReceivers) {
    let mut active = ActiveStreams::default();
    let mut attempt: u32 = 0;
    loop {
        match connect(&config).await {
            Ok(socket) => {
                info!("Audio tap connected to {}", config.url);
                attempt = 0;
                match pump(socket, &mut receivers, &mut active).await {
                    PumpEnd::QueuesClosed => return,
                    PumpEnd::Disconnected(reason) => {
                        warn!("Audio tap disconnected from {}: {}", config.url, reason);
                    }
                }
            }
            Err(e) => {
                debug!("Audio tap cannot reach {}: {}", config.url, e);
            }
        }
        let delay = backoff_delay(attempt);
        attempt = attempt.saturating_add(1);
        if !drain_for(delay, &mut receivers, &mut active).await {
            return;
        }
    }
}

type TapSocket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn connect(config: &TapConfig) -> Result<TapSocket> {
    let mut request = config.url.as_str().into_client_request()?;
    if let Some(token) = &config.token {
        let value = HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| MediaSoupError::Config("Invalid MEDIASOUP_TAP_TOKEN".to_string()))?;
        request.headers_mut().insert("authorization", value);
    }
    let (socket, _) = tokio_tungstenite::connect_async(request).await?;
    Ok(socket)
}

enum PumpEnd {
    QueuesClosed,
    Disconnected(String),
}

async fn pump(
    socket: TapSocket,
    receivers: &mut TapReceivers,
    active: &mut ActiveStreams,
) -> PumpEnd {
    let (mut sink, mut stream) = socket.split();
    for event in active.replay() {
        if let Err(e) = sink.send(event.to_message()).await {
            return PumpEnd::Disconnected(e.to_string());
        }
    }
    loop {
        let event = tokio::select! {
            biased;
            control = receivers.control.recv() => match control {
                Some(event) => event,
                None => return PumpEnd::QueuesClosed,
            },
            rtp = receivers.rtp.recv() => match rtp {
                Some(event) => event,
                None => return PumpEnd::QueuesClosed,
            },
            incoming = stream.next() => match incoming {
                Some(Ok(Message::Close(_))) | None => {
                    return PumpEnd::Disconnected("closed by peer".to_string());
                }
                Some(Err(e)) => return PumpEnd::Disconnected(e.to_string()),
                Some(Ok(_)) => continue,
            },
        };
        active.apply(&event);
        if let Err(e) = sink.send(event.to_message()).await {
            return PumpEnd::Disconnected(e.to_string());
        }
    }
}

/// Wait `delay` while consuming the queues. Returns `false` once they close.
async fn drain_for(
    delay: Duration,
    receivers: &mut TapReceivers,
    active: &mut ActiveStreams,
) -> bool {
    let sleep = tokio::time::sleep(delay);
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            biased;
            control = receivers.control.recv() => match control {
                Some(event) => active.apply(&event),
                None => return false,
            },
            rtp = receivers.rtp.recv() => {
                if rtp.is_none() {
                    return false;
                }
            }
            () = &mut sleep => return true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn info(stream_id: u32) -> StreamInfo {
        StreamInfo {
            stream_id,
            room_id: "world".to_string(),
            user_id: "user-a".to_string(),
            user_name: Some("Lauri".to_string()),
            producer_id: "p1".to_string(),
            mime_type: "audio/opus".to_string(),
            clock_rate: 48000,
            channels: 2,
            payload_type: 100,
        }
    }

    #[test]
    fn rtp_frame_round_trips() {
        let packet = [0x80, 100, 0, 1, 2, 3];
        let frame = encode_rtp_frame(0x0102_0304, &packet);
        assert_eq!(&frame[..4], &[1, 2, 3, 4]);
        assert_eq!(decode_rtp_frame(&frame), Some((0x0102_0304, &packet[..])));
        assert_eq!(decode_rtp_frame(&[1, 2, 3]), None);
    }

    #[test]
    fn start_event_is_tagged_json() {
        let Message::Text(text) = TapEvent::Start(info(7)).to_message() else {
            panic!("expected a text frame");
        };
        let value: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(value["type"], "streamStart");
        assert_eq!(value["version"], TAP_PROTOCOL_VERSION);
        assert_eq!(value["streamId"], 7);
        assert_eq!(value["userName"], "Lauri");
        assert_eq!(value["mimeType"], "audio/opus");
        assert_eq!(value["payloadType"], 100);
    }

    #[test]
    fn start_event_omits_missing_user_name() {
        let mut anonymous = info(1);
        anonymous.user_name = None;
        let Message::Text(text) = TapEvent::Start(anonymous).to_message() else {
            panic!("expected a text frame");
        };
        assert!(!text.as_str().contains("userName"));
    }

    #[test]
    fn stop_and_rtp_events_encode() {
        let Message::Text(text) = (TapEvent::Stop { stream_id: 3 }).to_message() else {
            panic!("expected a text frame");
        };
        let value: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(value["type"], "streamStop");
        assert_eq!(value["streamId"], 3);

        let rtp = TapEvent::Rtp {
            stream_id: 3,
            packet: vec![9, 9],
        };
        let Message::Binary(bytes) = rtp.to_message() else {
            panic!("expected a binary frame");
        };
        assert_eq!(bytes.as_ref(), &[0, 0, 0, 3, 9, 9]);
    }

    #[test]
    fn active_streams_replay_live_starts_only() {
        let mut active = ActiveStreams::default();
        active.apply(&TapEvent::Start(info(2)));
        active.apply(&TapEvent::Start(info(1)));
        active.apply(&TapEvent::Rtp {
            stream_id: 1,
            packet: vec![],
        });
        active.apply(&TapEvent::Stop { stream_id: 2 });
        assert_eq!(active.replay(), vec![TapEvent::Start(info(1))]);
    }

    #[test]
    fn backoff_doubles_to_the_cap() {
        assert_eq!(backoff_delay(0), Duration::from_secs(1));
        assert_eq!(backoff_delay(1), Duration::from_secs(2));
        assert_eq!(backoff_delay(4), Duration::from_secs(16));
        assert_eq!(backoff_delay(5), TAP_MAX_BACKOFF);
        assert_eq!(backoff_delay(u32::MAX), TAP_MAX_BACKOFF);
    }

    #[test]
    fn tap_url_must_be_plain_ws() {
        let ok = TapConfig {
            url: "ws://127.0.0.1:8787/tap".to_string(),
            token: None,
        };
        assert!(ok.validate().is_ok());
        let tls = TapConfig {
            url: "wss://scribe.example/tap".to_string(),
            token: None,
        };
        assert!(tls.validate().unwrap_err().to_string().contains("wss://"));
        let http = TapConfig {
            url: "http://scribe".to_string(),
            token: None,
        };
        assert!(http.validate().is_err());
    }

    #[test]
    fn full_rtp_queue_drops_and_counts() {
        let (tap, _receivers) = AudioTap::new(1);
        assert!(tap.send_rtp(1, &[1]));
        assert!(!tap.send_rtp(1, &[2]));
        assert_eq!(tap.dropped_packets(), 1);
    }
}
