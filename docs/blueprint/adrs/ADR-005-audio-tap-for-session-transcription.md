---
id: ADR-005
title: Audio tap for session transcription
status: accepted
created: 2026-11-30
extends: ADR-001
---

# ADR-005: Audio tap for session transcription

## Context

[ADR-001](ADR-001-mediasoup-sfu-architecture.md) chose an SFU partly so the
server could hand players' audio to "an external D&D helper application" for
transcription and summaries. It sketched this as piping RTP into FFmpeg inside
the server process. Nothing was built.

The helper now has a concrete shape: Session Scribe, a separate service that
transcribes each player's microphone, keeps rolling summaries, and serves a
phone page (repo `foundryvtt-session-scribe`). It needs, per speaker, the Opus
packets plus who is speaking.

Constraints:

- A slow or crashed consumer must never affect the call. mediasoup delivers
  RTP callbacks on its own thread, which must not block.
- Players must opt in. A player who has not agreed is never forwarded.
- The SFU should not gain decoders, speech models or HTTP endpoints.

## Decision

Add an opt-in **audio tap** to the server (`server/src/tap.rs`).

- **Off unless configured.** The tap exists only when `MEDIASOUP_TAP_URL` is
  set. `MEDIASOUP_TAP_TOKEN`, if set, is sent as `Authorization: Bearer`.
- **Per-player consent.** The client sends `transcribe: true` in its
  `authenticate` payload, and optionally `userName`. Only audio producers of
  peers that sent `transcribe: true` are tapped.
- **In-process capture with `DirectTransport`.** Each room lazily creates one
  `DirectTransport` on its router. For each consenting audio producer the room
  opens a consumer on it; the consumer's `on_rtp` callback receives every RTP
  packet. No extra ports, no FFmpeg, no SDP files. This replaces ADR-001's
  FFmpeg sketch.
- **Never block.** Callbacks push events into a bounded queue with
  `try_send`. When the queue is full, RTP is dropped (and counted); speech
  recognition tolerates gaps better than the SFU tolerates stalls.
- **One outbound WebSocket.** A forwarder task connects to the scribe,
  reconnects with backoff, and on each (re)connect replays `streamStart` for
  every live stream so the scribe can resume. RTP produced while disconnected
  is dropped.

### Wire format (tap protocol v1)

Text frames are JSON control events:

```json
{"type":"streamStart","version":1,"streamId":7,"roomId":"waterdeep","userId":"abc123","userName":"Lauri","producerId":"…","mimeType":"audio/opus","clockRate":48000,"channels":2,"payloadType":100}
{"type":"streamStop","version":1,"streamId":7}
```

Binary frames carry one RTP packet each: a 4-byte big-endian `streamId`
followed by the RTP packet exactly as the consumer emitted it (header, header
extensions, Opus payload). `payloadType` in `streamStart` is the consumer's
negotiated payload type, which identifies Opus in the packets.

`streamId` is a server-local counter and is only meaningful within one tap
connection's lifetime of `streamStart`/`streamStop` pairs.

## Consequences

### Positive

- Speaker attribution is exact: one stream per player, labelled with the
  Foundry user id and name. The scribe needs no diarization.
- The SFU stays small: no codecs or models, one optional outbound socket.
- The scribe can run on another machine (for example a GPU box). Opus is about
  32 kbit/s per speaker, and only while speaking.

### Negative

- `userId` is client-supplied and protected only by the shared
  `MEDIASOUP_AUTH_TOKEN`; a token holder could claim another user's id and
  consent flag. Per-user tokens (already a tracked follow-up) fix this.
- Packets lost while the scribe is disconnected are gone; the tap does not
  buffer.

### Out of scope here

- The client-side opt-in setting, the GM world switch and the in-game
  "transcribing" indicator (a separate client change).
- Everything in the scribe: decoding, VAD, speech-to-text, summaries, the
  phone page and how nudges are composed there. The SFU only relays them
  (see "Tap protocol v1: inbound frames").

## Tap protocol v1: inbound frames

Added after acceptance; the decision above is unchanged. The receiver may send
text frames back on the tap socket. Binary frames from the receiver are
ignored. Version 1 defines one inbound frame, `nudge`: a short message from
the scribe's phone page to one player (for example "Wait, ask me first" to
the friend playing the phone user's character).

```json
{"type":"nudge","version":1,"roomId":"waterdeep","toUserId":"abc123","from":"Lauri","text":"Wait, ask me first","nudgeId":12}
```

- `version` must be `1`, `type` must be a known frame type.
- `text` must not be blank and is at most 280 characters; `from` is at most
  128 characters (characters, not bytes). `nudgeId` is a non-negative
  integer chosen by the receiver.
- A valid frame is queued (bounded, 64 commands; dropped when full) for the
  server, which sends the signaling notification
  `{"type":"nudge","from","text","nudgeId"}` to every peer whose `userId` is
  `toUserId` in room `roomId` (a user holds one connection per room; a newer
  tab replaces the older one).
- The server answers every nudge it takes from the queue on the same socket:

  ```json
  {"type":"nudgeResult","version":1,"nudgeId":12,"delivered":true}
  ```

  `delivered` is `true` when the notification was queued for at least one
  connection of that user, and `false` when the room is unknown or the user is
  not in it. It does not prove that the player saw it: a browser that died
  within the last keepalive window (about a minute) still counts as connected.
- An invalid frame, or one dropped because the queue is full, is logged and
  gets no answer, and an answer is lost when the tap disconnects first. The
  receiver must treat a missing answer as "unknown", which is also what it gets
  from a server older than `nudgeResult`. The nudge text is never logged.

`nudgeResult` was added to version 1 later (2026-12-22). It needs no version
bump: a receiver that does not know it ignores the frame.

The module shows a delivered nudge as a notification and as a chat message
whispered to the local user. The text is untrusted (it is typed on a phone),
so the module escapes it before it reaches HTML.

`toUserId`, like `userId` in `streamStart`, is the client-supplied Foundry
user id, so the same caveat under Negative applies.

## Tap protocol v1: glossary

Added 2026-12-22; no version bump, since a receiver that does not know the
frame ignores it. It carries the live half of the scribe's glossary
(ADR-0001 in `foundryvtt-session-scribe`), so the scribe needs no Foundry login.

```json
{"type":"glossary","version":1,"roomId":"waterdeep","entries":[{"term":"Volo","kind":"npc","active":true}]}
```

- A GM's client sends the signaling request `glossary` when it connects and,
  within 2 s, when actors, tokens, scenes or users change the list. The server checks
  the limits (500 entries, 80 characters each, no control characters) and
  forwards it.
- Each frame replaces the room's earlier list; an empty one clears it, which
  the server also sends when the room empties. The server keeps only the latest
  list of each room, so lists that change faster than the tap can send them are
  skipped, not queued. After a reconnect it sends the latest ones again.
- `kind` is `character`, `npc` or `place`. `active` marks the active scene and
  listed actors with a token in it that is not hidden.
- **Only names players can already see are sent**, because the scribe's phone
  page is read by a player:
  - actors on which every player has at least Limited ownership, and the
    characters assigned to players
  - the active scene, and scenes in the navigation bar on which every player has
    at least Limited ownership, by their navigation name
  - no token names: whether players have seen a token depends on walls, light
    and fog, which the GM's client does not know
- If the GM leaves while players stay, the last list remains until the room
  empties or a GM returns.
- The server does not know who is a GM and accepts the list from any
  authenticated peer. A player could send false names; the effect is limited to
  spelling.
