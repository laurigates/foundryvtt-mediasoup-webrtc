# MediaSoup SFU server

A Rust [mediasoup](https://mediasoup.org/) SFU for the `mediasoup-vtt`
FoundryVTT module. The module connects to it over a WebSocket for signaling;
audio and video flow over WebRTC between each browser and this server.

One server can host several Foundry worlds: each world gets its own room and
mediasoup router.

## Requirements

- Rust **1.88** or newer (`rust-version = "1.88"`, edition 2024).
- The `rustfmt` component (the `mediasoup-sys` build script uses it).
- A C++20 compiler (`build-essential` on Debian), Python 3.10+ with `pip`, and
  `python3-dev`. `mediasoup-sys` builds the C++ worker from source and
  pip-installs `invoke`, `meson` and `ninja` into its own build directory.
- Network access during the first build: the worker build downloads its
  subprojects.

Debian **bookworm** or newer meets these. Bullseye does not (its compiler and
Python are too old), which is why the Docker image is based on bookworm.

## Build and run

```bash
cd server
cargo build --release
cp .env.example .env        # then edit .env; at least MEDIASOUP_ANNOUNCED_IP
set -a; . ./.env; set +a
./target/release/mediasoup-server
```

The binary does not read `.env` itself; export the variables before starting
it (as above, or with systemd's `EnvironmentFile=`, or with docker compose).

Logging goes to stdout. `RUST_LOG` sets the filter for the server's own logs
(default `info`, e.g. `RUST_LOG=mediasoup_server=debug`). The mediasoup
worker's own log level is `MEDIASOUP_LOG_LEVEL`.

### Local checks

```bash
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test
```

`just server-check` in the repository root runs the same three.

Building the worker is slow and needs the toolchain above. For lint-only work,
`DOCS_RS=1 cargo clippy --all-targets -- -D warnings` skips the worker build.
It does not produce a runnable binary, and `cargo test` still needs the full
build. Server CI (`.github/workflows/server-ci.yml`) runs the full build, the
tests and a Docker image build.

`cargo test` covers config validation, TLS loading, message parsing and a
signaling end-to-end suite (`tests/signaling_e2e.rs`) that runs a real server
on loopback. The browser-level SFU tests live in the repository root
(`bun run test:e2e`) and use `server/target/release/mediasoup-server`, so run
`cargo build --release` first.

## Configuration

All configuration is by environment variable (`src/config.rs`). Boolean flags
accept `1`/`true`/`yes`/`on` and `0`/`false`/`no`/`off` (case-insensitive); an
empty or unrecognised value means the default.

| Variable | Default | Meaning |
|---|---|---|
| `MEDIASOUP_LISTEN_ADDR` | `0.0.0.0:3000` | WebSocket listen address. An unparsable value stops startup. |
| `MEDIASOUP_HTTP_ADDR` | unset | Parsed (an unparsable value stops startup) but not used by the server at present. |
| `MEDIASOUP_NUM_WORKERS` | `1` | Number of mediasoup worker processes. Rooms are assigned to workers round-robin. Must be at least 1. |
| `MEDIASOUP_LOG_LEVEL` | `warn` | Worker log level: `debug`, `warn`, `error`, `none`. Anything else means `warn`. |
| `MEDIASOUP_LOG_TAGS` | `info` | Comma-separated worker log tags (`info`, `ice`, `dtls`, `rtp`, `srtp`, `rtcp`, `rtx`, `bwe`, `score`, `simulcast`, `svc`, `sctp`, `message`). |
| `MEDIASOUP_RTC_MIN_PORT` | `10000` | Lowest ICE/RTP port. An unparsable value means the default. |
| `MEDIASOUP_RTC_MAX_PORT` | `10100` | Highest ICE/RTP port. Must not be below the minimum. |
| `MEDIASOUP_LISTEN_IP` | `0.0.0.0` | IP the WebRTC sockets bind to. `::` for IPv6 wildcard, or a concrete interface address. |
| `MEDIASOUP_ANNOUNCED_IP` | unset | Address put into ICE candidates: the public IP or DNS name clients reach this host on. A DNS name is resolved each time a transport is created and its address is announced. **Required** when `MEDIASOUP_LISTEN_IP` is a wildcard (the default). Empty means unset. |
| `MEDIASOUP_ALLOW_UNANNOUNCED` | off | Start with a wildcard listen IP and no announced IP anyway (logs a warning). Local testing only. |
| `MEDIASOUP_ENABLE_UDP` | on | Offer UDP ICE candidates. |
| `MEDIASOUP_ENABLE_TCP` | on | Offer TCP ICE candidates (fallback for networks that block UDP). |
| `MEDIASOUP_PREFER_UDP` | on | Give UDP candidates a higher ICE priority than TCP. |
| `MEDIASOUP_SIGNING_KEY` | unset | HMAC key for signed per-user tokens ([ADR-006](../docs/blueprint/adrs/ADR-006-signed-per-user-tokens.md)). At least 32 bytes. When set, `authenticate` needs a token minted for that user and room, and `MEDIASOUP_AUTH_TOKEN` must be unset. Enter the same value in the module's config dialog as a GM. |
| `MEDIASOUP_AUTH_TOKEN` | unset | Legacy shared secret clients must send in `authenticate`. Any holder can connect as any user; prefer `MEDIASOUP_SIGNING_KEY`. With neither set there is **no authentication** (a warning is logged). |
| `MEDIASOUP_TLS_CERT` | unset | PEM certificate chain for native `wss://`. |
| `MEDIASOUP_TLS_KEY` | unset | PEM private key for native `wss://`. TLS is enabled only when both are set; with just one, the server serves plain `ws://`. |
| `MEDIASOUP_MAX_CONNECTIONS` | `500` | Most open WebSocket connections in total. `0` means unlimited; unset, empty or unparsable means the default. |
| `MEDIASOUP_MAX_CONNECTIONS_PER_IP` | `32` | Most open connections from one source IP. `0` means unlimited. Behind a reverse proxy every client has the proxy's address: raise it or set it to `0` there. |
| `MEDIASOUP_TAP_URL` | unset | Enables the audio tap ([ADR-005](../docs/blueprint/adrs/ADR-005-audio-tap-for-session-transcription.md)): the audio of peers that sent `transcribe: true` is streamed to this `ws://` URL (a transcription service such as Session Scribe). `wss://` is not supported; keep the link on loopback or a private network. |
| `MEDIASOUP_TAP_TOKEN` | unset | Sent to the tap endpoint as `Authorization: Bearer <token>`. Surrounding whitespace is trimmed; whitespace inside it is a startup error. |

### Startup validation

After loading, the server checks the configuration and exits with a
`Configuration error` instead of starting in a state that cannot carry media:

- `MEDIASOUP_LISTEN_IP` must parse as an IP address.
- A wildcard listen IP (`0.0.0.0` or `::`) needs `MEDIASOUP_ANNOUNCED_IP`.
  Without it mediasoup would advertise the wildcard address as the ICE
  candidate, which no browser can reach, and no audio or video would flow.
  `MEDIASOUP_ALLOW_UNANNOUNCED=1` turns this error into a warning.
- At least one of `MEDIASOUP_ENABLE_UDP` and `MEDIASOUP_ENABLE_TCP` must be on.
- `MEDIASOUP_RTC_MIN_PORT` must not exceed `MEDIASOUP_RTC_MAX_PORT`.

A concrete listen IP (for example `192.168.1.10`) needs no announced IP; it is
advertised as is. Set `MEDIASOUP_ANNOUNCED_IP` as well when clients reach the
host through NAT.

## Networking

The server uses two kinds of ports:

- **Signaling:** the WebSocket port from `MEDIASOUP_LISTEN_ADDR` (TCP, default
  3000).
- **Media:** the range `MEDIASOUP_RTC_MIN_PORT`-`MEDIASOUP_RTC_MAX_PORT`, on
  **both UDP and TCP** when both protocols are enabled. Each client opens a send
  and a receive transport, and each transport takes one port per enabled
  protocol, so plan for about two ports per connected client per protocol. The
  default range of 101 ports is enough for roughly 50 clients.

Open both in the firewall, for example:

```bash
sudo ufw allow 3000/tcp
sudo ufw allow 10000:10100/udp
sudo ufw allow 10000:10100/tcp
```

Browsers on an `https://` Foundry page refuse a plain `ws://` connection, so a
real deployment needs TLS on the signaling port: either native TLS
(`MEDIASOUP_TLS_CERT` / `MEDIASOUP_TLS_KEY`) or a reverse proxy. The media
ports are not proxied; clients connect to them directly at the announced
address.

### Choosing the RTC range

The default 10000-10100 is easy to collide with on a host that runs other
services; a single port in use inside the range stops Docker from publishing
it (`failed to bind host port ... address already in use`). List what is
taken first (`ss -Hltnu`), and move the range with `MEDIASOUP_RTC_MIN_PORT` /
`MEDIASOUP_RTC_MAX_PORT` and the published ports together. 40000-40100 is a
range that rarely collides.

### Behind a home router (NAT)

When the server sits on a LAN and players connect from the internet:

- Set `MEDIASOUP_ANNOUNCED_IP` to the router's public (WAN) address.
- Forward the RTC range on the router, **UDP and TCP**, to the server host,
  with the **same internal ports** as the external ones (external 40000-40100
  to internal 40000-40100). A forward to the wrong internal port lets
  signaling work while no media ever arrives.
- Players on the same LAN as the server also connect to the public address,
  so the router must loop traffic back (NAT loopback, also called hairpin
  NAT). If HTTPS to your own public hostname works from inside the LAN,
  loopback is on for that port, but check the RTC range separately.

To test the media path, send UDP to the public address from inside the LAN
while capturing on the server host. The datagrams must arrive; on a Docker
host they also appear forwarded into the container:

```bash
# on the server host
sudo tcpdump -ni any 'udp port 40050'
# on another LAN machine
python3 -c 'import socket; socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b"probe", ("203.0.113.7", 40050))'
```

For a dynamic WAN address, set `MEDIASOUP_ANNOUNCED_IP` to the DDNS hostname
instead of the address. The server resolves it whenever a client creates a
transport, so after an address change media recovers when each client
reconnects, with no restart. The candidates carry the resolved address, not
the name, so browsers need not resolve hostname candidates.

### Rooms

The `roomId` in a client's `authenticate` frame selects its room. The module
sends the Foundry world id, so players of one world share a room and different
worlds on the same server are isolated. Each room has its own mediasoup router;
the router is created when the first peer joins and released when the last one
leaves. A missing or `null` `roomId` means the room `default`. Any other value
must be a non-empty string of at most 256 bytes.

### Resource limits

Against resource exhaustion (#118), the server enforces:

- **Connection caps** (`MEDIASOUP_MAX_CONNECTIONS`,
  `MEDIASOUP_MAX_CONNECTIONS_PER_IP`), checked when the TCP connection is
  accepted, before any TLS or WebSocket work. A refused connection is closed
  at once (the browser sees a failed WebSocket connect). Connections that have
  not authenticated yet count too.
- **Handshake timeout:** the TLS and WebSocket handshakes must finish within
  10 seconds; the `authenticate` frame then has 30 more.
- **Message size:** inbound WebSocket messages and frames are limited to
  256 KiB (legitimate requests are a few KiB). A bigger one closes the
  connection.
- **Per-peer objects:** at most 8 transports, 16 producers and 512 consumers
  per connection. A request over a limit gets the error
  `Too many <transports|producers|consumers>: at most N per peer`; the
  connection stays open.
- **Outgoing queue:** up to 1024 messages may wait for a peer. A peer that
  stops reading its socket until the queue is full is disconnected.

### Capacity

Measured on 2026-12-22 with `just load-test 2,4,6,8,10,12,2x5`, one mediasoup
worker, server version 1.3.6. The machine was a cloud VM with 4 vCPUs (Intel Xeon at 2.10 GHz)
and 16 GiB of RAM, and it ran the test browsers too. Every peer sends
microphone and 640x480 camera at 30 fps and receives everyone else in its room.
A consumer is one audio or video stream sent to one peer.

| Rooms x peers | Consumers | Server in / out | Server CPU (one core = 100%) | Server memory | Packet loss | Highest jitter | Highest round trip | Whole machine CPU |
|---|---|---|---|---|---|---|---|---|
| 1 x 2 | 4 | 1.6 / 1.6 Mbit/s | 2% | 24 MiB | 0% | 0 ms | 1 ms | 12% |
| 1 x 4 | 24 | 3.2 / 9.7 Mbit/s | 5% | 28 MiB | 0% | 1 ms | 1 ms | 29% |
| 1 x 6 | 60 | 4.8 / 24.1 Mbit/s | 9% | 32 MiB | 0% | 2 ms | 2 ms | 53% |
| 1 x 8 | 112 | 6.5 / 45.6 Mbit/s | 12% | 35 MiB | 0% | 3 ms | 4 ms | 72% |
| 1 x 10 | 180 | 8.2 / 73.5 Mbit/s | 14% | 40 MiB | 0% | 7 ms | 4 ms | 83% |
| 1 x 12 | 264 | 9.6 / 106.0 Mbit/s | 19% | 44 MiB | 0% | 14 ms | 12 ms | 98% |
| 2 x 5 | 80 | 8.2 / 32.6 Mbit/s | 12% | 38 MiB | 0% | 6 ms | 7 ms | 87% |

What this shows:

- **The SFU was never the limit.** At 12 peers the test browsers had used up
  the machine while the server used a fifth of one core. The point where the
  server itself degrades has not been measured; that needs a machine with more
  cores for the browsers.
- **Upload bandwidth runs out first on a home connection.** The server sends
  every camera to every other player, so its upload grows with
  `peers x (peers - 1)`. The test pattern averaged 0.8 Mbit/s per camera, while
  Chromium allows a 640x480 camera up to 1.7 Mbit/s. Plan for the higher
  figure: about 35 Mbit/s of upload for 5 players, 95 Mbit/s for 8.
- **One worker is enough for a few groups.** A worker runs on one core, and the
  mediasoup documentation puts it at
  [about 500 consumers](https://mediasoup.org/documentation/v3/scalability/),
  which is one room of 16 or six rooms of 7. Raise `MEDIASOUP_NUM_WORKERS`
  beyond that. A room stays on one worker, so more workers help more rooms, not
  a bigger room.
- **The default port range is the first configured limit**, at about 50
  clients (see [Networking](#networking)). The per-peer cap of 512 consumers
  is not reached until a room has 258 peers.

The network was the machine's own, so loss, jitter and round trip show what the
server and browsers add, not what players see over the internet.

## Signaling protocol

JSON text frames over the WebSocket. The client-side counterpart is
`src/client/MediaSoupVTTClient.ts`; message type names are shared in
`src/constants/index.ts`.

### Envelopes

- **Request** (client to server): `{ "type", "requestId", "userId"?, ...fields }`.
  Fields are top-level, not nested.
- **Response**: `{ "requestId", "data" }` on success, `{ "requestId", "error" }`
  on failure. `error` is a string.
- **Notification** (server to client): `{ "type", ...fields }`, no `requestId`.

A request without `requestId` is still handled but gets no reply. A frame that
is not valid JSON, or has the wrong shape, gets `{ "requestId"?, "error" }`
(with the `requestId` when one could be read). An unknown `type` gets the error
`Unknown method: <type>`.

### Requests

All ids refer to the caller's own transports, producers and consumers, except
`producerId` in `consume`, which names another peer's producer in the same
room.

| `type` | Request fields | `data` on success | Notes |
|---|---|---|---|
| `authenticate` | `token`, `userId`, `roomId`?, `sessionId`?, `reconnect`?, `userName`?, `transcribe`? | `{ users: [userId] }` | Must be the first frame. `users` lists the other users in the room, with or without producers. See below. A later `authenticate` is a no-op. |
| `getRouterRtpCapabilities` | none | router RTP capabilities | For `device.load()`. |
| `createWebRtcTransport` | `producing`?, `consuming`?, `sctpCapabilities`? | `{ id, iceParameters, iceCandidates, dtlsParameters, sctpParameters? }` | SCTP is enabled only when `sctpCapabilities` is sent. |
| `connectTransport` | `transportId`, `dtlsParameters` | `{}` | |
| `restartIce` | `transportId` | `{ iceParameters }` | For `transport.restartIce()`. |
| `produce` | `transportId`, `kind` (`audio`/`video`), `rtpParameters`, `appData`?, `paused`? | `{ id }` | `paused` (default `false`) creates the producer paused. Sends `newProducer` to the other peers. |
| `getProducers` | none | `{ producers: [{ producerId, userId, kind, paused }] }` | Every producer in the room except the caller's. Used on join. |
| `closeProducer` | `producerId` | `{}` | Sends `producerClosed` to the other peers. |
| `pauseProducer` | `producerId` | `{}` | Consumers of it get `producerPaused`. |
| `resumeProducer` | `producerId` | `{}` | Consumers of it get `producerResumed`. |
| `consume` | `transportId`, `producerId`, `rtpCapabilities` | `{ id, producerId, kind, rtpParameters, producerPaused }` | The consumer is created paused; resume it with `consumerResume`. Fails if the router cannot consume the producer with the given capabilities. |
| `consumerResume` | `consumerId` | `{}` | |
| `closeConsumer` | `consumerId` | `{}` | |
| `glossary` | `entries`: up to 500 of `{ term, kind, active? }`, `kind` one of `character`, `npc`, `place`, `term` at most 80 characters | `{}` | Names from the Foundry world, passed on to the audio tap; replaces the room's earlier list. Sent by a GM's client, but not verified as such. Discarded without a tap. |

### Notifications

| `type` | Fields | Sent to |
|---|---|---|
| `peerJoined` | `userId` | Every other peer in the room, when a user joins (not when a newer connection replaces the user's old one). |
| `peerLeft` | `userId` | Every other peer in the room, when a user's last connection is gone. |
| `newProducer` | `producerId`, `userId`, `kind`, `paused` | Every other peer in the room, when a producer is created. |
| `producerClosed` | `producerId` | Every other peer in the room, on `closeProducer`, disconnect or eviction. Consumers of that producer are closed on the server. |
| `producerPaused` | `producerId` | Each peer consuming that producer. |
| `producerResumed` | `producerId` | Each peer consuming that producer. |
| `nudge` | `from`, `text`, `nudgeId` | Every peer of the recipient user in the named room, when the tap receiver sends a `nudge` frame (see below). |

`kind` is always lowercase `audio` or `video`.

### Connection lifecycle

1. **Authenticate.** The first text frame must be `authenticate`, sent within
   30 seconds. With `MEDIASOUP_SIGNING_KEY` set, `token` must be a per-user
   token (`v1.<payload>.<mac>`, see ADR-006) signed for the `roomId` being
   joined; the peer's identity is the token's user, and a `userId` that
   differs is refused. Otherwise `token` must equal `MEDIASOUP_AUTH_TOKEN`
   (compared in constant time; ignored when no token is configured), and
   `userId` is taken as given; if missing, the server uses a random id. A
   wrong token, an invalid `roomId`, a different first message or a timeout
   gets an error reply (when the frame had a `requestId`) and the connection
   is dropped. The success reply is sent only after the peer has joined its
   room.
2. **Same user, same room.** When a `userId` joins a room it is already in (a
   reload, a second tab, a half-dead socket), the older connection is evicted:
   the other peers get `producerClosed` for its producers, its resources are
   released and its socket is closed with code **4001** and reason
   `Replaced by a newer connection for the same user`. The module does not
   reconnect after 4001, so two tabs do not keep evicting each other.
3. **Reconnects.** The module's reconnect loop sends `reconnect: true` and its
   per-page `sessionId` (at most 128 bytes; anything else counts as absent). A
   reconnect may replace only a connection with the same `sessionId`. If the
   same user is connected from another or unknown session, that is a newer tab,
   and the join is refused with `User <id> is already connected from another
   session`.
4. **Transcription consent.** `transcribe: true` (only a literal `true`)
   opts the player in to the audio tap; `userName` (trimmed, at most 128
   bytes) labels its streams. Without `MEDIASOUP_TAP_URL` both are ignored.
   Only audio producers of consenting peers are ever tapped.

   The tap receiver can send text frames back on the same socket. A
   `nudge` frame
   (`{"type":"nudge","version":1,"roomId","toUserId","from","text","nudgeId"}`,
   `text` non-blank and at most 280 characters, `from` at most 128) is relayed
   as a `nudge` notification to every peer of `toUserId` in `roomId`, and
   answered on the tap with
   `{"type":"nudgeResult","version":1,"nudgeId","delivered"}`; `delivered` is
   `false` when the room is unknown or the user is not in it. Invalid frames
   are logged and dropped without an answer; the nudge text itself is never
   logged. See ADR-005, "Tap protocol v1: inbound frames".
5. **Keepalive.** The server sends a WebSocket ping every 15 seconds. Any
   inbound frame, pong or otherwise, resets the count. After 3 consecutive
   pings with nothing received, the peer is dropped (so a dead client is
   noticed within about 45-60 seconds). Browsers answer pings on their own;
   these are protocol-level ping/pong frames, not JSON messages.
6. **Disconnect.** The peer leaves its room, the other peers get
   `producerClosed` for its producers, and the room's router is released once
   the room is empty.

## Deployment

### Docker

`Dockerfile` is a two-stage build on Debian bookworm (`rust:1.99.1-bookworm`
builder, `debian:bookworm-slim` runtime, non-root user). `docker-compose.yml`
maps the WebSocket port and the RTC range on UDP and TCP. The image `EXPOSE`s
the defaults (3000 and 10000-10100 on UDP and TCP); its health check reads the
port from `MEDIASOUP_LISTEN_ADDR`, so it follows a changed listen address:

```bash
cd server
MEDIASOUP_ANNOUNCED_IP=203.0.113.7 MEDIASOUP_AUTH_TOKEN=change-me \
  docker compose up --build
```

Released images are published to
`ghcr.io/laurigates/mediasoup-vtt-server` (`linux/amd64`), tagged with the
module version (`1.0.0`, `1.0`, `1`). Server and module share one signaling
protocol, so run the image tag that matches the installed module version. To
use it instead of building, replace `build: .` in the compose file with
`image: ghcr.io/laurigates/mediasoup-vtt-server:1`.

Inside the container the server listens on `0.0.0.0`, so
`MEDIASOUP_ANNOUNCED_IP` is required; without it the container exits at
startup with the validation error above. The address must be the one browsers
use to reach the Docker host, not the container address.

Mapping a large port range through Docker's proxy is slow to start. For larger
ranges, `network_mode: host` is an alternative.

The compose file has an optional `nginx` service (profile `reverse-proxy`) for
TLS termination. It expects your own `nginx.conf` and `ssl/` next to the
compose file; neither is included.

### Reverse proxy

The proxy only needs to carry the WebSocket. Example nginx location:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    '' close;
}

server {
    listen 443 ssl;
    server_name sfu.example.com;

    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_read_timeout 120s;
    }
}
```

The module's server URL is then `wss://sfu.example.com`.

The server does not look at the WebSocket request path, so it can also live
under a path on the Foundry host itself, which needs no extra DNS name or
certificate. Add a location to Foundry's existing `server` block:

```nginx
location /sfu {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_read_timeout 3600s;
}
```

The module's server URL is then `wss://foundry.example.com/sfu`. In Nginx
Proxy Manager, paste the location into the Foundry proxy host's **Advanced**
tab. Check the upgrade from outside with:

```bash
curl -si --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==' https://foundry.example.com/sfu | head -1
```

`HTTP/1.1 101 Switching Protocols` means the proxy carries the WebSocket. The
server then waits for the auth message and closes the connection, logging
`Authentication failed` for it.

### systemd

```ini
[Unit]
Description=MediaSoup SFU for FoundryVTT
After=network.target

[Service]
Type=simple
User=mediasoup
Group=mediasoup
EnvironmentFile=/etc/mediasoup/server.env
ExecStart=/usr/local/bin/mediasoup-server
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

`server.env` uses the same `KEY=value` lines as `.env.example`.

## Module settings

In Foundry, enable A/V in the Audio/Video configuration and set the module
setting **MediaSoup Server WebSocket URL** (`ws://host:3000`, or `wss://...`
behind TLS). Then, as a GM, open the module's configuration dialog and enter
**Per-user Token Signing Key** (the value of `MEDIASOUP_SIGNING_KEY`). The key
stays in that GM's browser; while that GM is online, each player's browser
asks it for a token signed for the player's own user and keeps it for seven
days. A player who has never received a token cannot join A/V until a GM with
the key has been online once.

The older **MediaSoup Server Auth Token** (`MEDIASOUP_AUTH_TOKEN`) still works,
but it is a world setting: every player can read it and connect as anyone.
Leave it blank when you use the signing key; a non-empty value takes
precedence.

## Troubleshooting

- **Exits at startup with `MEDIASOUP_ANNOUNCED_IP is not set`:** set it to the
  address clients reach the host on, or bind `MEDIASOUP_LISTEN_IP` to a
  concrete address.
- **Connects, but no audio or video:** the announced address is wrong or the
  RTC range is blocked. Check both UDP and TCP on the range, and look at the
  `iceCandidates` in the `createWebRtcTransport` response.
- **A user joins, creates producers, and leaves again every 15-50 seconds**
  (`Added peer` / `Created producer` / `Removed peer` repeating for the same
  user): ICE never connects, so the module restarts ICE twice and then
  reconnects from scratch. No media packets reach the RTC range; see
  [Behind a home router](#behind-a-home-router-nat) for the forward and
  loopback checks.
- **`failed to bind host port ... address already in use` at container
  start:** a port inside the RTC range is taken; see
  [Choosing the RTC range](#choosing-the-rtc-range).
- **`Invalid authentication token`:** with a signing key, the GM's key does
  not match `MEDIASOUP_SIGNING_KEY`, the shared token setting is still filled
  in, or no GM with the key has been online to issue the player a token (the
  server log names the reason). Without one, the module's token does not
  match `MEDIASOUP_AUTH_TOKEN`.
- **One client keeps dropping another:** both use the same Foundry user; see
  close code 4001 above.
- **More detail:** `RUST_LOG=mediasoup_server=debug` and, for ICE/DTLS,
  `MEDIASOUP_LOG_LEVEL=debug MEDIASOUP_LOG_TAGS=info,ice,dtls`.

## Security

See [SECURITY_AUDIT.md](SECURITY_AUDIT.md) for the authentication model, its
known limitations, the resource limits and dependency advisories.

## License

MIT, as the rest of the repository (see `../LICENSE`).
