# Tests

MediaSoupVTT is tested in tiers. Each tier proves something the one below it
cannot, and each one's assertions are written so they fail when the behaviour
breaks: a green run with no media flowing is not possible.

| Tier | Where | Runs | Proves | Needs |
|------|-------|------|--------|-------|
| Unit | `tests/unit/` (Vitest, happy-dom) | `bun run test` (part of `just check`); CI `ci.yml` | Client logic against v14-shaped Foundry test doubles (written from the public API pages; AVSettings, AVMaster and CameraViews reduced to the surface the module uses) and a fake signaling socket: the AVClient contract, signaling payloads, pause/resume, reconnect/ICE recovery, the settings UI | nothing |
| Server | `server/tests/`, `server/src/**` (cargo) | `just server-check`; CI `server-ci.yml` | The Rust SFU's signaling contract end to end over a WebSocket | Rust toolchain |
| SFU e2e | `tests/e2e/sfu/` (Playwright; Chromium, Firefox, WebKit) | `just test-e2e` / `bun run test:e2e`; CI `e2e.yml` | The **real bundle** loads and registers on a v14-shaped Foundry, and **real audio and video flow** browser -> SFU -> browser | a built `dist/` and SFU release binary |
| SFU load | `tests/e2e/load/` (separate `playwright.load.config.ts`) | `just load-test`; not in CI | How much CPU, memory and bandwidth the SFU uses as rooms grow, and what quality the peers get. Reports numbers; fails only if a peer cannot connect or receive | Linux, and the same builds as SFU e2e |
| Foundry e2e | `tests/e2e/foundry/` (separate `playwright.foundry.config.ts`) | `bunx playwright test -c playwright.foundry.config.ts` (see `tests/e2e/foundry/README.md`); CI `foundry-e2e.yml`, only when Foundry secrets exist | The module inside a real Foundry v14 server. **Not run yet**: no result from this tier exists so far | a Foundry license |

## Unit coverage

```sh
bun run test:coverage    # vitest run --coverage (V8 provider)
```

CI (`ci.yml`, job "Tests (Vitest)") runs this command in place of
`bun run test` and uploads `coverage/` as the `coverage` artifact.
Coverage is measured over `src/**` (minus `*.d.ts`). The report goes to
`coverage/` (git-ignored): a text table on stdout, `coverage/lcov.info` +
`coverage/lcov-report/index.html`, and `coverage/coverage-summary.json`.

The thresholds in `vitest.config.ts` sit about two points below the measured
numbers, so the run fails when coverage drops. They are a ratchet, so raise
them when new tests push coverage up, and never lower them to make a run pass:

| Scope | Statements | Branches | Functions | Lines |
|-------|-----------|----------|-----------|-------|
| global (`src/**`) | 90 | 82 | 93 | 94 |
| `src/client/MediaSoupAVClient.ts` | 89 | 82 | 90 | 92 |
| `src/ui/**` | 93 | 76 | 93 | 93 |

Coverage counts only lines that the unit doubles reach. It says nothing about
real media flow, which only the e2e tiers prove.

## Mutation tests

Coverage shows that a line ran, not that a test would notice it breaking.
Mutation tests change the code in small ways and list each change that no test
catches.

```sh
just mutation                                    # client, all of src/ (Stryker)
just mutation --mutate src/client/worldGlossary.ts   # one file
just server-mutation                             # SFU (cargo-mutants)
```

`mutation.yml` runs the client weekly and on demand (it is too long for every
PR), and fails below `thresholds.break` in `stryker.config.json`, a ratchet like
the coverage thresholds. The server runs on each PR that touches `server/src/`,
for the changed lines only. Add the missing test for a survivor; leave it, or
exclude it in `server/.cargo/mutants.toml`, only when no test could tell the
difference.

## SFU e2e tier (`tests/e2e/sfu/`)

### What runs

- `global-setup.ts` checks that `dist/` is built (every `esmodules` entry of
  `dist/module.json` exists), then starts:
  - the real SFU, `server/target/release/mediasoup-server`, on a free
    `127.0.0.1` port, with media on the host's own IPv4 address
    (Firefox's ICE does not connect to an SFU announced as 127.0.0.1), an auth
    token and the RTC port range 40000-40099;
  - a static server that serves a snapshot of `dist/` (copied to
    `test-results/e2e-dist/`, so a rebuild during the run cannot swap the
    bundle) at `/modules/mediasoup-vtt/`, the URL Foundry serves an installed
    module from, and the host page at `/`.

  It builds nothing: CI builds both beforehand, and `just test-e2e` builds
  them first. The server's output goes to `test-results/e2e-logs/`.
- `host/index.html` + `host/foundry-stub.js` is a small stand-in for the
  Foundry v14 client, written from the public API documentation
  (foundryvtt.com/api: `foundry.av.AVClient`, `AVMaster`, `AVSettings`,
  `CameraViews`, `ClientSettings`, `Hooks`) and the behaviour the module
  relies on; it contains no Foundry core code. It provides `Hooks`,
  `game.settings` (a `settings` Map; get() throws for unregistered keys),
  `game.user(s)`/`world`/`i18n` (loaded from the module's `lang/en.json`),
  an abstract `foundry.av.AVClient` whose abstract methods throw,
  `AVSettings` (set() persists and reports a diff to AVMaster and the
  client) and an `AVMaster` that connects (`initialize()` + `connect()`),
  applies the voice mode, answers the permission checks and turns
  `broadcast()` into `toggleBroadcast()`. Core's own voice-level analysis and
  push-to-talk key handling are not reproduced: voice detection is a double
  that records which levels stream it would watch, and the specs supply its
  verdict (`__e2e.speak()`) and the key (`__e2e.pushToTalk()`) directly. A
  CameraViews-like `ui.webrtc` renders a `.camera-view[data-user]
  video.user-camera` tile per `getConnectedUsers()` id and calls
  `setUserVideo` on it. The page imports the module's `esmodules` from its
  `module.json`, fires `init`/`i18nInit`/`setup`, creates AVMaster (which
  instantiates `CONFIG.WebRTC.clientClass`), and fires `ready`; the spec
  then calls `AVMaster#connect()`. Probes for the specs are on
  `window.__e2e`.
- Each peer is one Foundry user in its own browser context; each test gets its
  own world id, so its own SFU room. The browsers use their own fake camera and microphone, set up
  per project in `playwright.config.ts`.
- `playwright.config.ts` has one project per engine: `chromium-sfu`,
  `firefox-sfu` and `webkit-sfu`. CI runs WebKit on macOS, because Playwright's
  Linux WebKit has a different media stack from Safari's. In
  WebKit every peer gets its own browser (`support/peer.ts`), since WebKit
  mutes the capture of all pages but one.

### Specs

- `module.spec.ts`: the bundle sets `CONFIG.WebRTC.clientClass` to
  `MediaSoupAVClient` at import time; it extends `foundry.av.AVClient` and
  overrides every abstract method; AVMaster instantiates it; the three
  settings, the config menu and the `renderSettingsConfig` hook are
  registered, and the Settings-page help shows the live connection status.
- Tiles are read as the client left them: no spec forces a CameraViews
  render, so the client must re-render by itself when remote tracks arrive,
  change or go away. A tile check asserts the `<video>` holds the client's
  stream for that user (not the local capture), is playing, its clock
  advances, and its pixels (drawn to a canvas) are neither blank (black
  frames from a disabled track) nor frozen. Audio checks compare
  `inbound-rtp` `totalAudioEnergy` too: Chromium's fake microphone beeps, and
  a disabled track sends silence at the same packet rate.
- `av.spec.ts`:
  - two users each consume the other's audio and video; the dock tile plays
    the remote stream with a real, moving picture; `inbound-rtp` bytes,
    packets and audio energy grow between two samples, and video frames
    decode; "mute all" re-renders and mutes the remote tile;
  - a late joiner receives a peer that was already producing;
  - mute and hide (through `AVSettings`) release the microphone / camera and
    close its producer, so the other peer's consumer goes away while the other
    kind keeps flowing; unmute and show capture the device again and give a
    new consumer with audible audio and a real picture;
  - a disabled audio source closes the mic producer (the remote consumer goes
    away); re-enabling it gives exactly one new audio consumer;
  - a wrong token fails `connect()` with a notification and no reconnect
    loop; fixing the setting reconnects;
  - closing a peer's page removes its tracks from every other peer.
- `voice.spec.ts`: the broadcast decision is handed to AVMaster directly
  (push-to-talk key, voice-detection verdict, or a voice-mode change through
  `AVSettings`) and the module's response is asserted: its mic producer is
  paused/resumed at the SFU (the other peer sees the paused flag and its
  decoded audio energy stays flat or grows), the local track follows, voice
  detection is re-armed on an enabled levels stream when switching to voice
  activation, and the local speaking indicator is restored after re-arming.
- `tiles.spec.ts`: a player with no devices gets a camera tile until they
  leave the SFU room; an active user who never joins it (a headless Socket.IO
  client) gets none.
- `reconnect.spec.ts`: a dedicated SFU (RTC ports 40100-40149) is killed
  mid-session and restarted; both clients reconnect by themselves, get fresh
  consumers, and media flows again.

### Running it locally

```sh
bun install
just test-e2e            # builds dist/ and the SFU, then runs the suite in Chromium
just test-e2e firefox    # or webkit
# or, with both already built:
bun run test:e2e --project=chromium-sfu
bun run test:e2e:list    # list the specs without running them
bun run test:e2e:report  # open the last HTML report
```

- Browser: Playwright's own Chromium (`bunx playwright install chromium`, or `firefox`,
  `webkit`).
  To use another Chromium binary, e.g. a preinstalled one whose revision
  differs from the one this Playwright version pins, set
  `PW_CHROMIUM_PATH=/path/to/chrome`.
- Other overrides: `E2E_SFU_BINARY` (the server binary) and `E2E_DIST_DIR`
  (the module build; point it at a deliberately broken copy to check that the
  specs catch the break).
- The SFU build needs the mediasoup worker's C++ toolchain; see
  `server/README.md`. When a proxy blocks meson's subproject archive
  downloads, pre-fetch them into one directory and set
  `MESON_PACKAGE_CACHE_DIR` (details in `AGENTS.md`, "Server build notes").

### Limits

The host page is a stub: it proves the bundle against the v14 API shapes and
the real SFU, not against Foundry itself (its sockets, user activity, the real
CameraViews template). That is the Foundry e2e tier's job.

## SFU load test (`tests/e2e/load/`)

Opens rooms of peers that all send microphone and camera and receive each
other, then samples the server's `/proc` figures and each peer's `getStats()`.
The peers run the real bundle in Chromium, as in the SFU e2e tier. It always
starts its own SFU, a new one per step, and cannot be pointed at a running
server.

```sh
just load-test              # rooms of 2, 4, 6, 8 and 10 peers
just load-test 4,8,2x5      # a room of 4, a room of 8, two rooms of 5
```

The table goes to stdout and `test-results/load/results.md`, with the raw
numbers in `results.json` and one file per step. A step fails, and is left out
of the table, when any peer gets no data on one of its streams during the
sample. Each run empties the directory first. Results from one machine are in
[`server/README.md`](../server/README.md#capacity).

| Variable | Default | Meaning |
|---|---|---|
| `LOAD_STEPS` | `2,4,6,8,10` | Set by the recipe's argument. |
| `LOAD_WARMUP` | `15` | Seconds between the last peer joining and the sample, for the senders' bitrate to settle. |
| `LOAD_SECONDS` | `20` | Length of the sample. |
| `LOAD_VIEWERS` | `1` | Peers per room that decode what they receive. The others take the same packets but drop them before the decoder, so that the machine can hold more peers. "Viewed fps" and "Freezes" come from the viewers. |
| `LOAD_WORKERS` | `1` | `MEDIASOUP_NUM_WORKERS` of the server under test. |

Read "Host CPU" first. Close to 100% means that the browsers have used up the
machine, and worse quality from there on says nothing about the SFU.
