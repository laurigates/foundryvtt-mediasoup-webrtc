use crate::error::MediaSoupError;
pub use crate::tap::TapConfig;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::net::{IpAddr, SocketAddr};
use tracing::warn;

/// Server configuration
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Config {
    /// Address to listen on for WebSocket connections
    pub listen_addr: SocketAddr,

    /// HTTP server address for serving static files (optional)
    pub http_addr: Option<SocketAddr>,

    /// MediaSoup worker settings
    pub worker: WorkerConfig,

    /// Router settings
    pub router: RouterConfig,

    /// WebRTC transport settings
    pub webrtc: WebRtcConfig,

    /// Shared secret required from clients to connect. When `None`, the server
    /// runs unauthenticated (development only) and logs a warning. See #118.
    pub auth_token: Option<String>,

    /// HMAC key for signed per-user tokens (ADR-006). When set, `authenticate`
    /// requires a token minted for the claimed user and room, and the shared
    /// `auth_token` must be unset.
    pub signing_key: Option<String>,

    /// Optional native TLS termination. When set, the server accepts `wss://`
    /// directly; when `None`, it serves plain `ws://` and expects TLS to be
    /// terminated by a reverse proxy.
    pub tls: Option<TlsConfig>,

    /// Connection caps enforced before the WebSocket handshake (#118).
    #[serde(default)]
    pub limits: LimitsConfig,

    /// Audio tap for session transcription (ADR-005). `None` unless
    /// `MEDIASOUP_TAP_URL` is set.
    #[serde(default)]
    pub tap: Option<TapConfig>,
}

/// Default for `MEDIASOUP_MAX_CONNECTIONS`.
pub const DEFAULT_MAX_CONNECTIONS: usize = 500;

/// Default for `MEDIASOUP_MAX_CONNECTIONS_PER_IP`.
pub const DEFAULT_MAX_CONNECTIONS_PER_IP: usize = 32;

/// Caps on concurrent WebSocket connections. `0` means unlimited.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LimitsConfig {
    /// Open connections in total (`MEDIASOUP_MAX_CONNECTIONS`).
    pub max_connections: usize,

    /// Open connections from one source IP (`MEDIASOUP_MAX_CONNECTIONS_PER_IP`).
    /// Behind a reverse proxy every client has the proxy's address, so raise
    /// it or set it to 0 there.
    pub max_connections_per_ip: usize,
}

impl Default for LimitsConfig {
    fn default() -> Self {
        Self {
            max_connections: DEFAULT_MAX_CONNECTIONS,
            max_connections_per_ip: DEFAULT_MAX_CONNECTIONS_PER_IP,
        }
    }
}

/// Paths to the PEM-encoded certificate chain and private key for native TLS.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TlsConfig {
    pub cert_path: String,
    pub key_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerConfig {
    /// Number of worker processes to spawn
    pub num_workers: usize,

    /// Log level for MediaSoup worker
    pub log_level: String,

    /// Log tags to enable
    pub log_tags: Vec<String>,

    /// RTC port range for UDP/TCP
    pub rtc_min_port: u16,
    pub rtc_max_port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RouterConfig {
    /// Media codecs to support
    pub media_codecs: Vec<MediaCodec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaCodec {
    pub kind: String,
    pub mime_type: String,
    pub clock_rate: u32,
    pub channels: Option<u8>,
    pub parameters: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebRtcConfig {
    /// Listen IPs for WebRTC transports. Each one gets a UDP and/or a TCP
    /// `ListenInfo` depending on `enable_udp` / `enable_tcp`.
    pub listen_ips: Vec<ListenIp>,

    /// Offer UDP ICE candidates (`MEDIASOUP_ENABLE_UDP`, default on).
    #[serde(default = "default_true")]
    pub enable_udp: bool,

    /// Offer TCP ICE candidates (`MEDIASOUP_ENABLE_TCP`, default on). TCP lets
    /// clients behind UDP-blocking firewalls still connect.
    #[serde(default = "default_true")]
    pub enable_tcp: bool,

    /// Give UDP candidates a higher ICE priority than TCP
    /// (`MEDIASOUP_PREFER_UDP`, default on).
    #[serde(default = "default_true")]
    pub prefer_udp: bool,

    /// Permit a wildcard listen IP (`0.0.0.0` / `::`) without an announced IP
    /// (`MEDIASOUP_ALLOW_UNANNOUNCED=1`). Such a server advertises an
    /// unroutable ICE candidate, so this only makes sense for local testing.
    #[serde(default)]
    pub allow_unannounced: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListenIp {
    pub ip: String,
    pub announced_ip: Option<String>,
}

impl Config {
    /// Load configuration from environment variables and defaults
    pub fn load() -> Result<Self> {
        Self::from_env(&|name| std::env::var(name).ok())
    }

    /// [`Self::load`] with the variables read through `env`.
    pub(crate) fn from_env(env: Env<'_>) -> Result<Self> {
        let config = Config {
            listen_addr: env("MEDIASOUP_LISTEN_ADDR")
                .unwrap_or_else(|| "0.0.0.0:3000".to_string())
                .parse()?,

            http_addr: env("MEDIASOUP_HTTP_ADDR")
                .map(|addr| addr.parse())
                .transpose()?,

            worker: WorkerConfig {
                num_workers: env("MEDIASOUP_NUM_WORKERS")
                    .unwrap_or_else(|| "1".to_string())
                    .parse()
                    .unwrap_or(1),

                log_level: env("MEDIASOUP_LOG_LEVEL").unwrap_or_else(|| "warn".to_string()),

                log_tags: env("MEDIASOUP_LOG_TAGS")
                    .unwrap_or_else(|| "info".to_string())
                    .split(',')
                    .map(|s| s.trim().to_string())
                    .collect(),

                rtc_min_port: env("MEDIASOUP_RTC_MIN_PORT")
                    .unwrap_or_else(|| "10000".to_string())
                    .parse()
                    .unwrap_or(10000),

                rtc_max_port: env("MEDIASOUP_RTC_MAX_PORT")
                    .unwrap_or_else(|| "10100".to_string())
                    .parse()
                    .unwrap_or(10100),
            },

            router: RouterConfig {
                media_codecs: Self::default_media_codecs(),
            },

            webrtc: WebRtcConfig {
                listen_ips: vec![ListenIp {
                    ip: non_empty_env(env, "MEDIASOUP_LISTEN_IP")
                        .unwrap_or_else(|| "0.0.0.0".to_string()),
                    // An empty value (e.g. `MEDIASOUP_ANNOUNCED_IP=` in a
                    // compose file) means "unset", not "announce ''".
                    announced_ip: non_empty_env(env, "MEDIASOUP_ANNOUNCED_IP"),
                }],
                enable_udp: env_flag(env, "MEDIASOUP_ENABLE_UDP", true),
                enable_tcp: env_flag(env, "MEDIASOUP_ENABLE_TCP", true),
                prefer_udp: env_flag(env, "MEDIASOUP_PREFER_UDP", true),
                allow_unannounced: env_flag(env, "MEDIASOUP_ALLOW_UNANNOUNCED", false),
            },

            auth_token: env("MEDIASOUP_AUTH_TOKEN").filter(|s| !s.is_empty()),

            signing_key: non_empty_env(env, "MEDIASOUP_SIGNING_KEY"),

            tls: match (
                env("MEDIASOUP_TLS_CERT").filter(|s| !s.is_empty()),
                env("MEDIASOUP_TLS_KEY").filter(|s| !s.is_empty()),
            ) {
                (Some(cert_path), Some(key_path)) => Some(TlsConfig {
                    cert_path,
                    key_path,
                }),
                _ => None,
            },

            limits: LimitsConfig {
                max_connections: env_usize(
                    env,
                    "MEDIASOUP_MAX_CONNECTIONS",
                    DEFAULT_MAX_CONNECTIONS,
                ),
                max_connections_per_ip: env_usize(
                    env,
                    "MEDIASOUP_MAX_CONNECTIONS_PER_IP",
                    DEFAULT_MAX_CONNECTIONS_PER_IP,
                ),
            },

            tap: non_empty_env(env, "MEDIASOUP_TAP_URL").map(|url| TapConfig {
                url,
                token: non_empty_env(env, "MEDIASOUP_TAP_TOKEN"),
            }),
        };

        Ok(config)
    }

    /// Check the configuration for settings that would start a server that
    /// cannot carry media. Returns an error for fatal problems; logs a warning
    /// for risky-but-allowed ones.
    ///
    /// The main check: a wildcard listen IP (`0.0.0.0` / `::`) with no
    /// announced IP makes mediasoup advertise the wildcard itself as the ICE
    /// candidate, which no browser can reach, so no audio/video ever flows.
    /// That is an error unless `MEDIASOUP_ALLOW_UNANNOUNCED=1` is set.
    pub fn validate(&self) -> crate::error::Result<()> {
        let webrtc = &self.webrtc;

        if webrtc.listen_ips.is_empty() {
            return Err(MediaSoupError::Config(
                "No WebRTC listen IPs configured".to_string(),
            ));
        }
        if !webrtc.enable_udp && !webrtc.enable_tcp {
            return Err(MediaSoupError::Config(
                "Both MEDIASOUP_ENABLE_UDP and MEDIASOUP_ENABLE_TCP are disabled; \
                 WebRTC transports need at least one"
                    .to_string(),
            ));
        }
        if self.worker.rtc_min_port > self.worker.rtc_max_port {
            return Err(MediaSoupError::Config(format!(
                "MEDIASOUP_RTC_MIN_PORT ({}) is greater than MEDIASOUP_RTC_MAX_PORT ({})",
                self.worker.rtc_min_port, self.worker.rtc_max_port
            )));
        }

        self.validate_auth()?;

        for listen_ip in &webrtc.listen_ips {
            let ip: IpAddr = listen_ip.ip.parse().map_err(|_| {
                MediaSoupError::Config(format!(
                    "Invalid WebRTC listen IP '{}' (MEDIASOUP_LISTEN_IP)",
                    listen_ip.ip
                ))
            })?;

            if ip.is_unspecified() && listen_ip.announced_ip.is_none() {
                let msg = format!(
                    "WebRTC listen IP is {ip} but MEDIASOUP_ANNOUNCED_IP is not set: \
                     clients would be sent an unroutable {ip} ICE candidate and no \
                     media would flow. Set MEDIASOUP_ANNOUNCED_IP to the address \
                     clients reach this host on, or set MEDIASOUP_LISTEN_IP to a \
                     concrete interface address"
                );
                if webrtc.allow_unannounced {
                    warn!("{msg} (allowed by MEDIASOUP_ALLOW_UNANNOUNCED=1)");
                } else {
                    return Err(MediaSoupError::Config(format!(
                        "{msg} (or set MEDIASOUP_ALLOW_UNANNOUNCED=1 to start anyway)"
                    )));
                }
            }
        }

        Ok(())
    }

    /// Reject auth settings that cannot both hold: signed per-user tokens and
    /// the shared token are alternatives (ADR-006), and a short HMAC key is
    /// guessable.
    fn validate_auth(&self) -> crate::error::Result<()> {
        let Some(key) = &self.signing_key else {
            return Ok(());
        };
        if self.auth_token.is_some() {
            return Err(MediaSoupError::Config(
                "MEDIASOUP_SIGNING_KEY and MEDIASOUP_AUTH_TOKEN are both set; per-user \
                 tokens replace the shared token, so unset MEDIASOUP_AUTH_TOKEN"
                    .to_string(),
            ));
        }
        if key.len() < crate::token::MIN_KEY_LEN {
            return Err(MediaSoupError::Config(format!(
                "MEDIASOUP_SIGNING_KEY is {} bytes; use at least {} (e.g. `openssl rand -hex 32`)",
                key.len(),
                crate::token::MIN_KEY_LEN
            )));
        }
        Ok(())
    }

    /// Default media codecs for FoundryVTT compatibility
    fn default_media_codecs() -> Vec<MediaCodec> {
        vec![
            // Audio codecs
            MediaCodec {
                kind: "audio".to_string(),
                mime_type: "audio/opus".to_string(),
                clock_rate: 48000,
                channels: Some(2),
                parameters: None,
            },
            // Video codecs
            MediaCodec {
                kind: "video".to_string(),
                mime_type: "video/VP8".to_string(),
                clock_rate: 90000,
                channels: None,
                parameters: None,
            },
            MediaCodec {
                kind: "video".to_string(),
                mime_type: "video/VP9".to_string(),
                clock_rate: 90000,
                channels: None,
                parameters: Some(serde_json::json!({
                    "profile-id": 2
                })),
            },
            MediaCodec {
                kind: "video".to_string(),
                mime_type: "video/h264".to_string(),
                clock_rate: 90000,
                channels: None,
                parameters: Some(serde_json::json!({
                    "packetization-mode": 1,
                    "profile-level-id": "4d0032",
                    "level-asymmetry-allowed": 1
                })),
            },
        ]
    }
}

/// Looks up an environment variable by name.
pub(crate) type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

/// Read an environment variable, treating an empty (or whitespace-only) value
/// as unset.
fn non_empty_env(env: Env<'_>, name: &str) -> Option<String> {
    env(name)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

/// Read a boolean environment flag (`1`/`true`/`yes`/`on` or
/// `0`/`false`/`no`/`off`, case-insensitive), falling back to `default` when
/// unset, empty or unrecognised.
fn env_flag(env: Env<'_>, name: &str, default: bool) -> bool {
    parse_flag(non_empty_env(env, name).as_deref(), default)
}

/// Read a non-negative integer environment variable, falling back to
/// `default` when unset, empty or unparsable (the latter with a warning).
fn env_usize(env: Env<'_>, name: &str, default: usize) -> usize {
    parse_usize(name, non_empty_env(env, name).as_deref(), default)
}

fn parse_usize(name: &str, value: Option<&str>, default: usize) -> usize {
    match value {
        None => default,
        Some(v) => v.parse().unwrap_or_else(|_| {
            warn!("{name}={v:?} is not a non-negative integer; using {default}");
            default
        }),
    }
}

fn parse_flag(value: Option<&str>, default: bool) -> bool {
    match value.map(str::to_ascii_lowercase).as_deref() {
        Some("1" | "true" | "yes" | "on") => true,
        Some("0" | "false" | "no" | "off") => false,
        _ => default,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config_with(ip: &str, announced_ip: Option<&str>, allow_unannounced: bool) -> Config {
        Config {
            listen_addr: "127.0.0.1:0".parse().unwrap(),
            http_addr: None,
            worker: WorkerConfig {
                num_workers: 1,
                log_level: "warn".to_string(),
                log_tags: vec![],
                rtc_min_port: 10000,
                rtc_max_port: 10100,
            },
            router: RouterConfig {
                media_codecs: vec![],
            },
            webrtc: WebRtcConfig {
                listen_ips: vec![ListenIp {
                    ip: ip.to_string(),
                    announced_ip: announced_ip.map(str::to_string),
                }],
                enable_udp: true,
                enable_tcp: true,
                prefer_udp: true,
                allow_unannounced,
            },
            auth_token: None,
            signing_key: None,
            tls: None,
            limits: LimitsConfig::default(),
            tap: None,
        }
    }

    fn is_config_err(result: crate::error::Result<()>) -> bool {
        matches!(result, Err(MediaSoupError::Config(_)))
    }

    /// The validate() matrix: wildcard IPs need an announced IP unless the
    /// override is set; concrete IPs are always fine.
    #[test]
    fn validate_auth_rejects_both_modes_and_short_keys() {
        let key = "k".repeat(crate::token::MIN_KEY_LEN);
        let mut config = config_with("10.0.0.5", None, false);
        config.signing_key = Some(key.clone());
        assert!(config.validate().is_ok());

        config.auth_token = Some("shared".into());
        assert!(config.validate().is_err(), "both modes at once");

        config.auth_token = None;
        config.signing_key = Some(key[1..].to_string());
        assert!(config.validate().is_err(), "key one byte short");
    }

    #[test]
    fn validate_matrix() {
        // (listen ip, announced ip, allow_unannounced, expect ok)
        let cases = [
            ("0.0.0.0", None, false, false),
            ("::", None, false, false),
            ("0.0.0.0", None, true, true),
            ("::", None, true, true),
            ("0.0.0.0", Some("203.0.113.7"), false, true),
            ("::", Some("2001:db8::1"), false, true),
            ("0.0.0.0", Some("sfu.example.com"), false, true),
            ("127.0.0.1", None, false, true),
            ("192.168.1.10", None, false, true),
            ("192.168.1.10", Some("203.0.113.7"), false, true),
            ("not-an-ip", None, false, false),
            ("not-an-ip", None, true, false),
            ("", Some("203.0.113.7"), false, false),
        ];
        for (ip, announced, allow, expect_ok) in cases {
            let result = config_with(ip, announced, allow).validate();
            if expect_ok {
                assert!(
                    result.is_ok(),
                    "{ip:?}/{announced:?}/allow={allow}: expected Ok, got {result:?}"
                );
            } else {
                assert!(
                    is_config_err(result),
                    "{ip:?}/{announced:?}/allow={allow}: expected a Config error"
                );
            }
        }
    }

    #[test]
    fn validate_rejects_no_protocols_no_ips_and_inverted_port_range() {
        let mut config = config_with("127.0.0.1", None, false);
        config.webrtc.enable_udp = false;
        config.webrtc.enable_tcp = false;
        assert!(is_config_err(config.validate()));

        let mut config = config_with("127.0.0.1", None, false);
        config.webrtc.enable_udp = false;
        assert!(config.validate().is_ok(), "TCP-only is valid");

        let mut config = config_with("127.0.0.1", None, false);
        config.webrtc.listen_ips.clear();
        assert!(is_config_err(config.validate()));

        let mut config = config_with("127.0.0.1", None, false);
        config.worker.rtc_min_port = 20000;
        config.worker.rtc_max_port = 10000;
        assert!(is_config_err(config.validate()));
    }

    #[test]
    fn parse_flag_accepts_common_spellings() {
        for on in ["1", "true", "TRUE", "yes", "On"] {
            assert!(parse_flag(Some(on), false), "{on}");
        }
        for off in ["0", "false", "No", "OFF"] {
            assert!(!parse_flag(Some(off), true), "{off}");
        }
        assert!(parse_flag(None, true));
        assert!(!parse_flag(None, false));
        assert!(parse_flag(Some("garbage"), true));
    }

    #[test]
    fn parse_usize_falls_back_to_the_default() {
        assert_eq!(parse_usize("X", Some("0"), 7), 0, "0 is kept (unlimited)");
        assert_eq!(parse_usize("X", Some("64"), 7), 64);
        assert_eq!(parse_usize("X", None, 7), 7);
        assert_eq!(parse_usize("X", Some("-1"), 7), 7);
        assert_eq!(parse_usize("X", Some("lots"), 7), 7);
    }

    fn from_vars(vars: &[(&str, &str)]) -> Config {
        Config::from_env(&|name| {
            let (_, value) = vars.iter().find(|(n, _)| *n == name)?;
            Some((*value).to_string())
        })
        .expect("a valid configuration")
    }

    #[test]
    fn defaults_when_nothing_is_set() {
        let c = from_vars(&[]);
        assert_eq!(c.listen_addr, "0.0.0.0:3000".parse().unwrap());
        assert_eq!(c.http_addr, None);
        assert_eq!(c.worker.num_workers, 1);
        assert_eq!(
            (c.worker.rtc_min_port, c.worker.rtc_max_port),
            (10000, 10100)
        );
        assert_eq!(c.webrtc.listen_ips[0].ip, "0.0.0.0");
        assert_eq!(c.webrtc.listen_ips[0].announced_ip, None);
        assert!(c.webrtc.enable_udp && c.webrtc.enable_tcp && c.webrtc.prefer_udp);
        assert!(!c.webrtc.allow_unannounced);
        assert_eq!((c.auth_token, c.signing_key), (None, None));
        assert!(c.tls.is_none() && c.tap.is_none());
        assert_eq!(c.limits.max_connections, DEFAULT_MAX_CONNECTIONS);
        assert_eq!(
            c.limits.max_connections_per_ip,
            DEFAULT_MAX_CONNECTIONS_PER_IP
        );
        let codecs: Vec<&str> = (c.router.media_codecs.iter())
            .map(|codec| codec.mime_type.as_str())
            .collect();
        assert_eq!(
            codecs,
            ["audio/opus", "video/VP8", "video/VP9", "video/h264"]
        );
    }

    #[test]
    fn reads_every_variable() {
        let c = from_vars(&[
            ("MEDIASOUP_LISTEN_ADDR", "127.0.0.1:4000"),
            ("MEDIASOUP_HTTP_ADDR", "127.0.0.1:4001"),
            ("MEDIASOUP_NUM_WORKERS", "3"),
            ("MEDIASOUP_LOG_LEVEL", "debug"),
            ("MEDIASOUP_LOG_TAGS", "ice, dtls"),
            ("MEDIASOUP_RTC_MIN_PORT", "20000"),
            ("MEDIASOUP_RTC_MAX_PORT", "20100"),
            ("MEDIASOUP_LISTEN_IP", "10.0.0.5"),
            ("MEDIASOUP_ANNOUNCED_IP", " 203.0.113.7 "),
            ("MEDIASOUP_ENABLE_UDP", "0"),
            ("MEDIASOUP_ENABLE_TCP", "no"),
            ("MEDIASOUP_PREFER_UDP", "off"),
            ("MEDIASOUP_ALLOW_UNANNOUNCED", "1"),
            ("MEDIASOUP_AUTH_TOKEN", "shared"),
            ("MEDIASOUP_SIGNING_KEY", "key"),
            ("MEDIASOUP_TLS_CERT", "cert.pem"),
            ("MEDIASOUP_TLS_KEY", "key.pem"),
            ("MEDIASOUP_MAX_CONNECTIONS", "11"),
            ("MEDIASOUP_MAX_CONNECTIONS_PER_IP", "12"),
            ("MEDIASOUP_TAP_URL", "ws://127.0.0.1:9000/tap"),
            ("MEDIASOUP_TAP_TOKEN", "tap-token"),
        ]);
        assert_eq!(c.listen_addr, "127.0.0.1:4000".parse().unwrap());
        assert_eq!(c.http_addr, Some("127.0.0.1:4001".parse().unwrap()));
        assert_eq!(c.worker.num_workers, 3);
        assert_eq!(c.worker.log_level, "debug");
        assert_eq!(c.worker.log_tags, ["ice", "dtls"]);
        assert_eq!(
            (c.worker.rtc_min_port, c.worker.rtc_max_port),
            (20000, 20100)
        );
        assert_eq!(c.webrtc.listen_ips[0].ip, "10.0.0.5");
        assert_eq!(
            c.webrtc.listen_ips[0].announced_ip.as_deref(),
            Some("203.0.113.7")
        );
        assert!(!c.webrtc.enable_udp && !c.webrtc.enable_tcp && !c.webrtc.prefer_udp);
        assert!(c.webrtc.allow_unannounced);
        assert_eq!(c.auth_token.as_deref(), Some("shared"));
        assert_eq!(c.signing_key.as_deref(), Some("key"));
        let tls = c.tls.expect("TLS");
        assert_eq!(
            (tls.cert_path.as_str(), tls.key_path.as_str()),
            ("cert.pem", "key.pem")
        );
        assert_eq!(c.limits.max_connections, 11);
        assert_eq!(c.limits.max_connections_per_ip, 12);
        let tap = c.tap.expect("tap");
        assert_eq!(tap.url, "ws://127.0.0.1:9000/tap");
        assert_eq!(tap.token.as_deref(), Some("tap-token"));
    }

    #[test]
    fn empty_variables_count_as_unset() {
        let c = from_vars(&[
            ("MEDIASOUP_ANNOUNCED_IP", " "),
            ("MEDIASOUP_AUTH_TOKEN", ""),
            ("MEDIASOUP_SIGNING_KEY", ""),
            ("MEDIASOUP_TLS_CERT", ""),
            ("MEDIASOUP_TLS_KEY", ""),
            ("MEDIASOUP_TAP_URL", ""),
        ]);
        assert_eq!(c.webrtc.listen_ips[0].announced_ip, None);
        assert_eq!((c.auth_token, c.signing_key), (None, None));
        assert!(c.tls.is_none() && c.tap.is_none());
    }

    #[test]
    fn a_port_range_of_one_port_is_valid() {
        let mut config = config_with("127.0.0.1", None, false);
        config.worker.rtc_max_port = config.worker.rtc_min_port;
        assert!(config.validate().is_ok());
    }
}
