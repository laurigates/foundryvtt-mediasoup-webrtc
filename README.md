# MediaSoupVTT

A FoundryVTT module that carries the core audio/video conference through a
self-hosted [MediaSoup](https://mediasoup.org/) SFU instead of Foundry's
built-in peer-to-peer connections. It has two parts:

- **the module** (`src/`): a Foundry AVClient, bundled with `mediasoup-client`
  into `dist/mediasoup-vtt.mjs`;
- **the server** (`server/`): a Rust SFU built on the `mediasoup` crate. The
  module talks to it over a WebSocket. See [`server/README.md`](server/README.md).

## How it works

The module registers `MediaSoupAVClient` as `CONFIG.WebRTC.clientClass`, so it
replaces core's peer-to-peer client while the module is enabled. Foundry's own
A/V parts keep doing their jobs:

- AVMaster connects and disconnects the client;
- the camera dock (CameraViews) shows the video tiles;
- Configure Audio/Video (AVSettings) holds the devices, mute and hide state,
  the voice mode and the push-to-talk key.

The module adds no scene controls or player-list video of its own. Each
Foundry world joins its own room on the SFU (the room id is the world id), so
one server can serve several worlds.

## Compatibility

- `module.json`: `minimum` 13, `verified` 13.348.
- The client is written against the public v13/v14 API (`foundry.av.AVClient`,
  AVSettings, ApplicationV2). Foundry v14 (14.368) is the target.
- **Automated tests have not run inside a real Foundry server yet.** The unit
  tests and the SFU e2e suite run the module against v14-shaped test doubles
  and a stub page. The Foundry e2e job (`foundry-e2e.yml`, 14.368 gating,
  13.351 informational) has not run yet. `verified` is raised only after it
  passes.
- A manual check on Foundry 14.369 (2026-11-17, module 1.0.0, Chrome and
  Firefox, SFU behind a reverse proxy and NAT): two users joined and each saw
  and heard the other.

### Browsers

CI runs the SFU e2e suite (two and three players exchanging audio and video,
mute, hide, voice modes, reconnect) in one browser per engine. Results as of
2026-12-22, all 14 tests passing in each:

| Browser | Tested with | Status | Known issues |
|---------|-------------|--------|--------------|
| Chrome, Edge, Foundry desktop app | Chromium 160 (Playwright, Linux) | Supported | None known |
| Firefox | Firefox 162 (Playwright, Linux) | Supported | None known |
| Safari on macOS | WebKit 27.2 (Playwright, macOS) | Partial | Remote audio and video can start a few seconds late. A player who sends neither microphone nor camera may receive nothing |
| Safari on iPhone and iPad | Not tested | Unknown | |

The Safari issues have one cause: WebKit gives a page fewer network addresses
until it uses the microphone or camera, so receiving that starts before that
can get stuck. The module restarts it once sending works, which a player who
sends nothing never reaches. Safari itself has not been checked by hand.

## Server

The SFU needs a TCP port for the WebSocket (default 3000) and a UDP (and TCP)
port range for media (default 10000-10100) reachable from every player.

```sh
cd server
cp .env.example .env    # set MEDIASOUP_ANNOUNCED_IP and MEDIASOUP_SIGNING_KEY
cargo run --release     # or: docker compose up -d
```

- `MEDIASOUP_ANNOUNCED_IP` is required when the listen IP is `0.0.0.0` (the
  default): it is the address browsers send media to. Without it the server
  refuses to start, unless `MEDIASOUP_ALLOW_UNANNOUNCED=1` is set.
- `MEDIASOUP_SIGNING_KEY` (at least 32 bytes, e.g. `openssl rand -hex 32`)
  makes the server accept only per-user tokens, so no player can connect as
  another ([ADR-006](docs/blueprint/adrs/ADR-006-signed-per-user-tokens.md)).
  The older `MEDIASOUP_AUTH_TOKEN` shared secret still works but does not
  tell users apart. With neither set the server accepts anyone and logs a
  warning.
- For `wss://`, set `MEDIASOUP_TLS_CERT` and `MEDIASOUP_TLS_KEY`, or put the
  server behind a reverse proxy that terminates TLS.

Building the server needs Rust 1.88 or newer and the mediasoup worker's C++
build dependencies. The full variable list, Docker and reverse-proxy examples
are in [`server/README.md`](server/README.md).

## Installation

On the Foundry Setup screen, open **Add-on Modules**, click **Install
Module** and paste the manifest URL:

```
https://github.com/laurigates/foundryvtt-mediasoup-webrtc/releases/latest/download/module.json
```

For a manual install, unzip
`https://github.com/laurigates/foundryvtt-mediasoup-webrtc/releases/latest/download/mediasoup-vtt.zip`
into `Data/modules/mediasoup-vtt/`. The folder name must be `mediasoup-vtt`.

From source:

```sh
bun install
bun run build           # or: just build
cp -r dist/. /path/to/foundrydata/Data/modules/mediasoup-vtt/
```

## Setup in a world

1. Enable **MediaSoupVTT** in **Manage Modules**.
2. As the GM, set the server connection: in the sidebar **Settings** tab
   (labelled Game Settings in older versions), open **Configure Settings** and then
   the MediaSoupVTT section, or use its **Configure MediaSoup Server** menu.
3. Open **Configure Audio/Video** and set the conference mode to Audio/Video,
   Audio Only or Video Only. MediaSoup is used automatically; there is no
   separate mode to pick. On the **Server** tab, **Relay Server** set to
   *Custom relay server* (with URL, username and password) gives clients a
   TURN relay, such as coturn on `turns:<host>:443`, for networks that block
   the SFU's RTC ports. *Provided by signaling server* adds no relay.
4. Each user chooses their microphone, camera, voice mode and push-to-talk
   key in **Configure Audio/Video** as usual.

## Documentation

| Page | Covers |
|---|---|
| [Settings](docs/settings.md) | Every module setting, the shared token and the per-user signing key |
| [Troubleshooting](docs/troubleshooting.md) | No connection, no audio or video, missing tiles, HTTPS |

## Development

```sh
bun install
just dev             # Vite dev server, proxies to Foundry on :30000
just check           # typecheck + build + lint + unit tests with coverage (the local gate)
just server-check    # cargo fmt --check, clippy -D warnings, cargo test
```

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the rules of the road and
[`docs/client-architecture.md`](docs/client-architecture.md) for the
client's AVClient methods and transport events.

## Tests

| Tier | Command | CI | Needs |
|------|---------|----|-------|
| Unit (`tests/unit/`, Vitest) | `bun run test` | `ci.yml` | nothing |
| Server (`server/tests/`, cargo) | `just server-check` | `server-ci.yml` | Rust toolchain |
| SFU e2e (`tests/e2e/sfu/`, Playwright) | `just test-e2e`, or `bun run test:e2e` with both built | `e2e.yml` | built `dist/` and the SFU release binary |
| SFU load (`tests/e2e/load/`, Playwright) | `just load-test` | none | Linux, and the same builds as SFU e2e |
| Foundry e2e (`tests/e2e/foundry/`, Playwright) | `tests/e2e/foundry/scripts/run-foundry.sh start`, then `bunx playwright test -c playwright.foundry.config.ts` | `foundry-e2e.yml`, only when the Foundry secrets exist | a Foundry license |

The Foundry e2e tier has not run against a real Foundry server yet. A skipped
`foundry-e2e.yml` run (no secrets) is not a pass.

`just test-e2e firefox` and `just test-e2e webkit` run the other browsers.
`PW_CHROMIUM_PATH` points either Playwright tier at another Chromium binary.
Details: [`tests/README.md`](tests/README.md) and
[`tests/e2e/foundry/README.md`](tests/e2e/foundry/README.md).

## Not implemented

Server-side recording of the audio streams is a project goal (see
`REQUIREMENTS.md`) but is not implemented yet.

## License

MIT. See [LICENSE](LICENSE).
