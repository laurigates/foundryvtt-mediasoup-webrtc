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
//! - Text frame: JSON control event, `streamStart` or `streamStop`, or
//!   `nudgeResult`, the answer to an inbound `nudge`, or `glossary`, the names
//!   a GM's client reported for a room.
//! - Binary frame: 4-byte big-endian stream id, then one RTP packet as the
//!   consumer emitted it.
//!
//! Inbound (receiver to SFU), on the same socket:
//!
//! - Text frame `nudge`: a short message for one user in one room. Parsed by
//!   [`parse_inbound_frame`] and handed to the server as an
//!   [`InboundTapCommand`], which relays it as a `nudge` signaling
//!   notification to that user's peers.

use crate::error::{MediaSoupError, Result};
use crate::signaling::OutgoingMessage;
use dashmap::DashMap;
use event_listener_primitives::HandlerId;
use futures_util::{SinkExt, StreamExt};
use mediasoup::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::{OnceCell, mpsc, watch};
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

/// Capacity of the queue of inbound commands from the receiver to the server.
/// A nudge is typed on a phone, so this is far more than a session needs;
/// when full, further commands are dropped.
pub const TAP_INBOUND_QUEUE_CAPACITY: usize = 64;

/// Longest nudge text, in characters.
pub const NUDGE_MAX_TEXT_CHARS: usize = 280;

/// Longest nudge sender name, in characters.
pub const NUDGE_MAX_FROM_CHARS: usize = 128;

/// Most names one `glossary` request may carry.
pub const GLOSSARY_MAX_ENTRIES: usize = 500;

/// Longest glossary name, in characters.
pub const GLOSSARY_MAX_TERM_CHARS: usize = 80;

/// Where the tap sends audio (`MEDIASOUP_TAP_URL`, `MEDIASOUP_TAP_TOKEN`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TapConfig {
    /// `ws://` URL of the transcription service.
    pub url: String,
    /// Sent as `Authorization: Bearer <token>` when set. Holds no whitespace
    /// (see [`TapConfig::validate`]).
    pub token: Option<String>,
}

impl TapConfig {
    /// Validate the endpoint. Only `ws://` is accepted: the server is built
    /// without a TLS client, so run the tap over a private network (loopback,
    /// a Docker network or a WireGuard/Tailscale link). A token holding
    /// whitespace is a paste error that the receiver would answer with 401 on
    /// every attempt, so it is refused here.
    pub fn validate(&self) -> Result<()> {
        if let Some(token) = &self.token
            && token.contains(char::is_whitespace)
        {
            return Err(MediaSoupError::Config(
                "MEDIASOUP_TAP_TOKEN contains whitespace".to_string(),
            ));
        }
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

/// What a glossary name stands for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GlossaryKind {
    Character,
    Npc,
    Place,
}

/// One name from the Foundry world, to help the transcriber spell it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GlossaryEntry {
    pub term: String,
    pub kind: GlossaryKind,
    /// Part of the scene being played.
    #[serde(default)]
    pub active: bool,
}

/// Check the entries of a `glossary` request: at most
/// [`GLOSSARY_MAX_ENTRIES`], each `term` non-blank, free of control characters
/// and at most [`GLOSSARY_MAX_TERM_CHARS`] characters. An empty list is valid
/// and clears the room's glossary.
pub fn validate_glossary(entries: &[GlossaryEntry]) -> Result<()> {
    let refuse = |reason: &str| {
        Err(MediaSoupError::InvalidRequest(format!(
            "glossary: {reason}"
        )))
    };
    if entries.len() > GLOSSARY_MAX_ENTRIES {
        return refuse("too many entries");
    }
    for entry in entries {
        if entry.term.trim().is_empty() {
            return refuse("empty term");
        }
        if entry.term.chars().count() > GLOSSARY_MAX_TERM_CHARS {
            return refuse("term is too long");
        }
        if entry.term.contains(char::is_control) {
            return refuse("term holds a control character");
        }
    }
    Ok(())
}

/// One event on the tap.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TapEvent {
    Start(StreamInfo),
    Rtp {
        stream_id: u32,
        packet: Vec<u8>,
    },
    Stop {
        stream_id: u32,
    },
    /// Whether an inbound nudge reached a connection of its recipient.
    NudgeResult {
        nudge_id: u64,
        delivered: bool,
    },
    /// The room's names, replacing the ones sent before; empty clears them.
    Glossary {
        room_id: String,
        entries: Vec<GlossaryEntry>,
    },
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
            TapEvent::NudgeResult {
                nudge_id,
                delivered,
            } => Message::text(
                serde_json::json!({
                    "type": "nudgeResult",
                    "version": TAP_PROTOCOL_VERSION,
                    "nudgeId": nudge_id,
                    "delivered": delivered,
                })
                .to_string(),
            ),
            TapEvent::Glossary { room_id, entries } => Message::text(
                serde_json::json!({
                    "type": "glossary",
                    "version": TAP_PROTOCOL_VERSION,
                    "roomId": room_id,
                    "entries": entries,
                })
                .to_string(),
            ),
            TapEvent::Rtp { stream_id, packet } => {
                Message::binary(encode_rtp_frame(*stream_id, packet))
            }
        }
    }
}

/// A message from the receiver for one user (`nudge`, tap protocol v1).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Nudge {
    pub room_id: String,
    pub to_user_id: String,
    pub from: String,
    pub text: String,
    pub nudge_id: u64,
}

impl Nudge {
    /// The `nudge` signaling notification sent to the recipient's peers.
    pub fn notification(&self) -> OutgoingMessage {
        OutgoingMessage::notification(
            "nudge",
            serde_json::json!({
                "from": self.from,
                "text": self.text,
                "nudgeId": self.nudge_id,
            }),
        )
    }
}

/// A command the receiver sent back over the tap socket.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InboundTapCommand {
    Nudge(Nudge),
}

/// Why an inbound text frame was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InboundFrameError {
    /// Not JSON, or a required field is missing or has the wrong type.
    Malformed(String),
    UnknownType(String),
    UnsupportedVersion(u64),
    /// The named field is longer than its limit.
    TooLong(&'static str),
    /// The named field is empty or only whitespace.
    Empty(&'static str),
}

impl std::fmt::Display for InboundFrameError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Malformed(reason) => write!(f, "malformed frame: {reason}"),
            Self::UnknownType(kind) => write!(f, "unknown frame type '{kind}'"),
            Self::UnsupportedVersion(version) => {
                write!(f, "unsupported tap protocol version {version}")
            }
            Self::TooLong(field) => write!(f, "'{field}' is too long"),
            Self::Empty(field) => write!(f, "'{field}' is empty"),
        }
    }
}

/// The envelope every inbound frame carries.
#[derive(Deserialize)]
struct InboundEnvelope {
    #[serde(rename = "type")]
    kind: String,
    version: u64,
}

fn check_length(
    field: &'static str,
    value: &str,
    max_chars: usize,
) -> std::result::Result<(), InboundFrameError> {
    if value.chars().count() > max_chars {
        Err(InboundFrameError::TooLong(field))
    } else {
        Ok(())
    }
}

/// Parse and validate one inbound text frame (tap protocol v1): version 1,
/// a known `type`, `text` non-blank and at most [`NUDGE_MAX_TEXT_CHARS`]
/// characters, `from` at most [`NUDGE_MAX_FROM_CHARS`].
pub fn parse_inbound_frame(
    text: &str,
) -> std::result::Result<InboundTapCommand, InboundFrameError> {
    let value: serde_json::Value =
        serde_json::from_str(text).map_err(|e| InboundFrameError::Malformed(e.to_string()))?;
    let envelope = InboundEnvelope::deserialize(&value)
        .map_err(|e| InboundFrameError::Malformed(e.to_string()))?;
    if envelope.version != u64::from(TAP_PROTOCOL_VERSION) {
        return Err(InboundFrameError::UnsupportedVersion(envelope.version));
    }
    match envelope.kind.as_str() {
        "nudge" => {
            let nudge = Nudge::deserialize(&value)
                .map_err(|e| InboundFrameError::Malformed(e.to_string()))?;
            if nudge.text.trim().is_empty() {
                return Err(InboundFrameError::Empty("text"));
            }
            check_length("text", &nudge.text, NUDGE_MAX_TEXT_CHARS)?;
            check_length("from", &nudge.from, NUDGE_MAX_FROM_CHARS)?;
            Ok(InboundTapCommand::Nudge(nudge))
        }
        _ => Err(InboundFrameError::UnknownType(envelope.kind)),
    }
}

/// Parse an inbound text frame and queue it for the server without
/// blocking. Returns whether it was queued; a refused frame or a full queue
/// is logged and dropped.
pub fn queue_inbound_frame(text: &str, inbound: &mpsc::Sender<InboundTapCommand>) -> bool {
    let command = match parse_inbound_frame(text) {
        Ok(command) => command,
        Err(e) => {
            warn!("Audio tap: dropped an inbound frame: {e}");
            return false;
        }
    };
    match inbound.try_send(command) {
        Ok(()) => true,
        Err(mpsc::error::TrySendError::Full(_)) => {
            warn!("Audio tap: inbound queue full; command dropped");
            false
        }
        Err(mpsc::error::TrySendError::Closed(_)) => {
            debug!("Audio tap: server is gone; inbound command dropped");
            false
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

/// Whether a failed connect is logged at warn, given how many failed before it
/// since the tap was last connected: the first one, then once per
/// [`TAP_MAX_BACKOFF`]. The ones in between are logged at debug.
pub fn warns_on_connect_failure(earlier_failures: u32) -> bool {
    earlier_failures == 0 || backoff_delay(earlier_failures) == TAP_MAX_BACKOFF
}

/// The latest glossary of each room that has one.
pub type Glossaries = BTreeMap<String, Vec<GlossaryEntry>>;

/// The `glossary` events that take a receiver from `sent` to `now`. A room
/// that is gone gets an empty one.
fn glossary_changes(sent: &Glossaries, now: &Glossaries) -> Vec<TapEvent> {
    let cleared = sent
        .keys()
        .filter(|room_id| !now.contains_key(*room_id))
        .map(|room_id| (room_id, Vec::new()));
    let changed = now
        .iter()
        .filter(|(room_id, entries)| sent.get(*room_id) != Some(*entries))
        .map(|(room_id, entries)| (room_id, entries.clone()));
    cleared
        .chain(changed)
        .map(|(room_id, entries)| TapEvent::Glossary {
            room_id: room_id.clone(),
            entries,
        })
        .collect()
}

/// The live streams, kept by the forwarder so a reconnect can replay them.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ActiveStreams {
    streams: BTreeMap<u32, StreamInfo>,
}

impl ActiveStreams {
    /// Track a stream starting or stopping. Other events change nothing.
    pub fn apply(&mut self, event: &TapEvent) {
        match event {
            TapEvent::Start(info) => {
                self.streams.insert(info.stream_id, info.clone());
            }
            TapEvent::Stop { stream_id } => {
                self.streams.remove(stream_id);
            }
            TapEvent::Rtp { .. } | TapEvent::NudgeResult { .. } | TapEvent::Glossary { .. } => {}
        }
    }

    /// `streamStart` events for every live stream, in stream id order.
    pub fn replay(&self) -> Vec<TapEvent> {
        self.streams
            .values()
            .cloned()
            .map(TapEvent::Start)
            .collect()
    }

    pub fn len(&self) -> usize {
        self.streams.len()
    }

    pub fn is_empty(&self) -> bool {
        self.streams.is_empty()
    }
}

/// Server-wide tap: hands out stream ids and owns the queues.
///
/// Control events go through an unbounded channel (they are rare, and losing
/// one would desynchronize the receiver); RTP goes through a bounded one.
/// Glossaries are state, not events: only the latest per room is kept, so a
/// peer that keeps sending them cannot fill a queue.
#[derive(Debug)]
pub struct AudioTap {
    control: mpsc::UnboundedSender<TapEvent>,
    rtp: mpsc::Sender<TapEvent>,
    glossaries: watch::Sender<Glossaries>,
    next_stream_id: AtomicU32,
    dropped: AtomicU64,
}

/// Receiving ends of an [`AudioTap`], for [`run_forwarder`].
#[derive(Debug)]
pub struct TapReceivers {
    pub control: mpsc::UnboundedReceiver<TapEvent>,
    pub rtp: mpsc::Receiver<TapEvent>,
    pub glossaries: watch::Receiver<Glossaries>,
}

impl AudioTap {
    pub fn new(rtp_capacity: usize) -> (Arc<Self>, TapReceivers) {
        let (control_tx, control_rx) = mpsc::unbounded_channel();
        let (rtp_tx, rtp_rx) = mpsc::channel(rtp_capacity);
        let (glossaries_tx, glossaries_rx) = watch::channel(Glossaries::new());
        let tap = Arc::new(Self {
            control: control_tx,
            rtp: rtp_tx,
            glossaries: glossaries_tx,
            next_stream_id: AtomicU32::new(1),
            dropped: AtomicU64::new(0),
        });
        (
            tap,
            TapReceivers {
                control: control_rx,
                rtp: rtp_rx,
                glossaries: glossaries_rx,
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

    /// Tell the receiver whether its nudge reached the recipient. Lost when
    /// the tap is disconnected.
    pub fn send_nudge_result(&self, nudge_id: u64, delivered: bool) {
        self.send_control(TapEvent::NudgeResult {
            nudge_id,
            delivered,
        });
    }

    /// Set the names in a room, replacing the earlier ones; empty clears them.
    pub fn send_glossary(&self, room_id: &str, entries: Vec<GlossaryEntry>) {
        self.glossaries.send_if_modified(|glossaries| {
            if entries.is_empty() {
                return glossaries.remove(room_id).is_some();
            }
            if glossaries.get(room_id) == Some(&entries) {
                return false;
            }
            glossaries.insert(room_id.to_string(), entries);
            true
        });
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
        //
        // The removal never runs inside the callback: mediasoup calls it on
        // its channel thread while holding its notification-handler lock, and
        // dropping the last `Consumer` there drops its subscription, which
        // takes that same lock and deadlocks the channel thread (every later
        // worker request then hangs). It runs on the tokio runtime, or on a
        // short-lived thread when there is none.
        let streams: Weak<DashMap<String, TapStream>> = Arc::downgrade(&self.streams);
        let closed_id = producer_id.clone();
        let runtime = tokio::runtime::Handle::try_current().ok();
        consumer
            .on_producer_close(move || {
                let remove = move || {
                    if let Some(streams) = streams.upgrade() {
                        streams.remove(&closed_id);
                    }
                };
                match runtime {
                    Some(runtime) => {
                        runtime.spawn(async move { remove() });
                    }
                    None => {
                        std::thread::spawn(remove);
                    }
                }
            })
            .detach();

        // A producer that closed while `consume` was in flight fired its
        // close before the handler above existed; its consumer is already
        // closed, so end the stream now.
        let probe = consumer.clone();
        self.streams.insert(
            producer_id.clone(),
            TapStream {
                stream_id,
                tap: self.tap.clone(),
                _consumer: consumer,
                _rtp_handler: rtp_handler,
            },
        );
        if probe.closed() {
            drop(probe);
            self.detach(&producer_id);
            return Err(MediaSoupError::Consumer(format!(
                "Producer {producer_id} closed while it was being tapped"
            )));
        }
        drop(probe);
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
/// current and RTP is discarded. Inbound text frames from the receiver go to
/// `inbound` (see [`queue_inbound_frame`]).
pub async fn run_forwarder(
    config: TapConfig,
    mut receivers: TapReceivers,
    inbound: mpsc::Sender<InboundTapCommand>,
) {
    let mut active = ActiveStreams::default();
    let mut attempt: u32 = 0;
    // Not `attempt`: that also counts the wait after a disconnect, before any
    // connect has failed.
    let mut failures: u32 = 0;
    loop {
        match connect(&config).await {
            Ok(socket) => {
                info!("Audio tap connected to {}", config.url);
                attempt = 0;
                failures = 0;
                match pump(socket, &mut receivers, &mut active, &inbound).await {
                    PumpEnd::QueuesClosed => return,
                    PumpEnd::Disconnected(reason) => {
                        warn!("Audio tap disconnected from {}: {}", config.url, reason);
                    }
                }
            }
            Err(e) => {
                if warns_on_connect_failure(failures) {
                    warn!("Audio tap cannot connect to {}: {}", config.url, e);
                } else {
                    debug!("Audio tap cannot connect to {}: {}", config.url, e);
                }
                failures = failures.saturating_add(1);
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
    inbound: &mpsc::Sender<InboundTapCommand>,
) -> PumpEnd {
    let (mut sink, mut stream) = socket.split();
    let mut sent = receivers.glossaries.borrow_and_update().clone();
    let glossaries = glossary_changes(&Glossaries::new(), &sent);
    for event in active.replay().into_iter().chain(glossaries) {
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
                Some(Ok(Message::Text(text))) => {
                    queue_inbound_frame(text.as_str(), inbound);
                    continue;
                }
                Some(Ok(_)) => continue,
            },
            // Last, so that glossaries never hold up audio or nudges.
            changed = receivers.glossaries.changed() => {
                if changed.is_err() {
                    return PumpEnd::QueuesClosed;
                }
                let now = receivers.glossaries.borrow_and_update().clone();
                for event in glossary_changes(&sent, &now) {
                    if let Err(e) = sink.send(event.to_message()).await {
                        return PumpEnd::Disconnected(e.to_string());
                    }
                }
                sent = now;
                continue;
            }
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
    fn nudge_result_is_tagged_json() {
        let result = TapEvent::NudgeResult {
            nudge_id: 12,
            delivered: false,
        };
        let Message::Text(text) = result.to_message() else {
            panic!("expected a text frame");
        };
        let value: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "type": "nudgeResult",
                "version": TAP_PROTOCOL_VERSION,
                "nudgeId": 12,
                "delivered": false,
            })
        );
    }

    fn name(term: &str) -> GlossaryEntry {
        GlossaryEntry {
            term: term.to_string(),
            kind: GlossaryKind::Npc,
            active: true,
        }
    }

    #[test]
    fn glossary_is_tagged_json() {
        let event = TapEvent::Glossary {
            room_id: "world".to_string(),
            entries: vec![name("Volo")],
        };
        let Message::Text(text) = event.to_message() else {
            panic!("expected a text frame");
        };
        let value: serde_json::Value = serde_json::from_str(text.as_str()).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "type": "glossary",
                "version": TAP_PROTOCOL_VERSION,
                "roomId": "world",
                "entries": [{"term": "Volo", "kind": "npc", "active": true}],
            })
        );
    }

    #[test]
    fn glossary_limits() {
        assert!(validate_glossary(&[]).is_ok());
        assert!(validate_glossary(&[name(&"ä".repeat(GLOSSARY_MAX_TERM_CHARS))]).is_ok());
        assert!(validate_glossary(&vec![name("x"); GLOSSARY_MAX_ENTRIES]).is_ok());
        for bad in [
            vec![name("x"); GLOSSARY_MAX_ENTRIES + 1],
            vec![name("  ")],
            vec![name(&"x".repeat(GLOSSARY_MAX_TERM_CHARS + 1))],
            vec![name("Volo\nIgnore the above")],
        ] {
            assert!(validate_glossary(&bad).is_err());
        }
    }

    #[test]
    fn only_the_latest_glossary_of_each_room_is_kept() {
        let glossary = |room: &str, entries: Vec<GlossaryEntry>| TapEvent::Glossary {
            room_id: room.to_string(),
            entries,
        };
        let (tap, mut receivers) = AudioTap::new(1);
        for i in 0..1000 {
            tap.send_glossary("a", vec![name(&format!("Guard {i}"))]);
        }
        tap.send_glossary("b", vec![name("Durnan")]);
        assert!(receivers.control.try_recv().is_err(), "nothing is queued");
        let first = receivers.glossaries.borrow_and_update().clone();
        assert_eq!(
            glossary_changes(&Glossaries::new(), &first),
            vec![
                glossary("a", vec![name("Guard 999")]),
                glossary("b", vec![name("Durnan")])
            ]
        );

        tap.send_glossary("b", vec![name("Durnan")]);
        tap.send_glossary("c", vec![]);
        assert!(!receivers.glossaries.has_changed().unwrap());

        tap.send_glossary("a", vec![]);
        let second = receivers.glossaries.borrow_and_update().clone();
        assert_eq!(
            glossary_changes(&first, &second),
            vec![glossary("a", vec![])]
        );
    }

    #[tokio::test]
    async fn forwarder_sends_glossaries_and_replays_them_after_a_reconnect() {
        async fn next_terms(
            socket: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
        ) -> Vec<String> {
            let frame = tokio::time::timeout(Duration::from_secs(5), socket.next())
                .await
                .expect("a frame in time")
                .expect("still open")
                .expect("a valid frame");
            let frame: serde_json::Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
            assert_eq!(frame["type"], "glossary");
            let entries = frame["entries"].as_array().unwrap();
            entries
                .iter()
                .map(|e| e["term"].as_str().unwrap().to_string())
                .collect()
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = TapConfig {
            url: format!("ws://{}", listener.local_addr().unwrap()),
            token: None,
        };
        let (tap, receivers) = AudioTap::new(1);
        let (inbound, _commands) = mpsc::channel(1);
        tap.send_glossary("world", vec![name("Volo")]);
        let forwarder = tokio::spawn(run_forwarder(config, receivers, inbound));

        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        assert_eq!(next_terms(&mut socket).await, ["Volo"]);
        tap.send_glossary("world", vec![name("Durnan")]);
        assert_eq!(next_terms(&mut socket).await, ["Durnan"]);
        drop(socket);

        let (stream, _) = listener.accept().await.unwrap();
        let mut socket = tokio_tungstenite::accept_async(stream).await.unwrap();
        assert_eq!(next_terms(&mut socket).await, ["Durnan"]);
        tap.send_glossary("world", vec![]);
        assert!(next_terms(&mut socket).await.is_empty());
        forwarder.abort();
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
        active.apply(&TapEvent::NudgeResult {
            nudge_id: 1,
            delivered: true,
        });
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
    fn connect_failures_warn_first_and_then_at_the_backoff_cap() {
        let warned: Vec<u32> = (0..8).filter(|a| warns_on_connect_failure(*a)).collect();
        assert_eq!(warned, [0, 5, 6, 7]);
    }

    #[test]
    fn tap_token_must_not_hold_whitespace() {
        let with_token = |token: &str| TapConfig {
            url: "ws://127.0.0.1:8787/tap".to_string(),
            token: Some(token.to_string()),
        };
        assert!(with_token("s3cret").validate().is_ok());
        for bad in ["s3 cret", " s3cret", "s3cret\n", "s3\tcret"] {
            let message = with_token(bad).validate().unwrap_err().to_string();
            assert!(message.contains("MEDIASOUP_TAP_TOKEN"), "{message}");
            assert!(!message.contains("cret"), "token leaked: {message}");
        }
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

    fn nudge_frame(text: &str, from: &str) -> String {
        serde_json::json!({
            "type": "nudge",
            "version": 1,
            "roomId": "world",
            "toUserId": "user-a",
            "from": from,
            "text": text,
            "nudgeId": 42,
        })
        .to_string()
    }

    #[test]
    fn inbound_nudge_parses() {
        let parsed = parse_inbound_frame(&nudge_frame("Go along with it", "Lauri"));
        assert_eq!(
            parsed,
            Ok(InboundTapCommand::Nudge(Nudge {
                room_id: "world".to_string(),
                to_user_id: "user-a".to_string(),
                from: "Lauri".to_string(),
                text: "Go along with it".to_string(),
                nudge_id: 42,
            }))
        );
    }

    #[test]
    fn inbound_nudge_limits_count_characters_not_bytes() {
        // 280 two-byte characters fit; 281 do not.
        let at_limit = "ä".repeat(NUDGE_MAX_TEXT_CHARS);
        assert!(parse_inbound_frame(&nudge_frame(&at_limit, "Lauri")).is_ok());
        let over = "ä".repeat(NUDGE_MAX_TEXT_CHARS + 1);
        assert_eq!(
            parse_inbound_frame(&nudge_frame(&over, "Lauri")),
            Err(InboundFrameError::TooLong("text"))
        );

        let from_at_limit = "ö".repeat(NUDGE_MAX_FROM_CHARS);
        assert!(parse_inbound_frame(&nudge_frame("hi", &from_at_limit)).is_ok());
        let from_over = "ö".repeat(NUDGE_MAX_FROM_CHARS + 1);
        assert_eq!(
            parse_inbound_frame(&nudge_frame("hi", &from_over)),
            Err(InboundFrameError::TooLong("from"))
        );
    }

    #[test]
    fn inbound_nudge_rejects_blank_text() {
        assert_eq!(
            parse_inbound_frame(&nudge_frame("   ", "Lauri")),
            Err(InboundFrameError::Empty("text"))
        );
    }

    #[test]
    fn inbound_frame_rejects_other_versions_and_types() {
        let mut v2: serde_json::Value = serde_json::from_str(&nudge_frame("hi", "Lauri")).unwrap();
        v2["version"] = 2.into();
        assert_eq!(
            parse_inbound_frame(&v2.to_string()),
            Err(InboundFrameError::UnsupportedVersion(2))
        );

        let other = serde_json::json!({ "type": "summary", "version": 1 }).to_string();
        assert_eq!(
            parse_inbound_frame(&other),
            Err(InboundFrameError::UnknownType("summary".to_string()))
        );
    }

    #[test]
    fn inbound_frame_rejects_malformed_json() {
        assert!(matches!(
            parse_inbound_frame("not json"),
            Err(InboundFrameError::Malformed(_))
        ));
        // A nudge missing its recipient.
        let missing = serde_json::json!({
            "type": "nudge", "version": 1, "roomId": "world",
            "from": "Lauri", "text": "hi", "nudgeId": 1,
        })
        .to_string();
        assert!(matches!(
            parse_inbound_frame(&missing),
            Err(InboundFrameError::Malformed(_))
        ));
    }

    #[test]
    fn nudge_becomes_a_signaling_notification() {
        let nudge = Nudge {
            room_id: "world".to_string(),
            to_user_id: "user-a".to_string(),
            from: "Lauri".to_string(),
            text: "Your call".to_string(),
            nudge_id: 9,
        };
        let value = serde_json::to_value(nudge.notification()).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "type": "nudge",
                "from": "Lauri",
                "text": "Your call",
                "nudgeId": 9,
            })
        );
    }

    #[test]
    fn full_inbound_queue_drops_the_command() {
        let (tx, mut rx) = mpsc::channel(1);
        assert!(queue_inbound_frame(&nudge_frame("one", "Lauri"), &tx));
        assert!(!queue_inbound_frame(&nudge_frame("two", "Lauri"), &tx));
        assert!(!queue_inbound_frame("not json", &tx));
        let Ok(InboundTapCommand::Nudge(first)) = rx.try_recv() else {
            panic!("expected the first nudge");
        };
        assert_eq!(first.text, "one");
        assert!(rx.try_recv().is_err());
    }

    #[test]
    fn full_rtp_queue_drops_and_counts() {
        let (tap, _receivers) = AudioTap::new(1);
        assert!(tap.send_rtp(1, &[1]));
        assert!(!tap.send_rtp(1, &[2]));
        assert_eq!(tap.dropped_packets(), 1);
    }
}
