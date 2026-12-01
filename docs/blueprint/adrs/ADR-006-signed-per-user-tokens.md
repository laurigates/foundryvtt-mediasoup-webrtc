---
id: ADR-006
title: Signed per-user tokens issued by a GM's browser
status: accepted
created: 2026-11-30
extends: ADR-004
---

# ADR-006: Signed per-user tokens issued by a GM's browser

## Context

The SFU authenticated a connection with one shared secret
(`MEDIASOUP_AUTH_TOKEN`, #118) and then took the client's word for its Foundry
user id. The module needs that secret to connect, so it lived in a world
setting, which Foundry sends to every player's browser.

Any player, or anyone who copied the token out of a browser, could therefore
connect claiming another user's id. The SFU allows one connection per user
per room, so the impostor evicted the real user (close code 4001), joined the
call as them, and, with the audio tap (ADR-005), received their nudges and
could consent to transcription in their name.

The fix is an identity the client cannot choose. The hard part is giving each
browser a credential for its own user without giving players the means to
make credentials for other users.

Facts this decision rests on, checked in the Foundry 14.364 server
(`handleCustomSocket`, which serves every `module.<id>` channel):

- The server relays a module socket message with the sender's user id, taken
  from the sender's session, as the handler's second argument. A client
  cannot forge it.
- An emit may carry `{recipients: [userId, ...]}`; the server then delivers it
  to those users' sockets only.
- World settings reach every client. Client settings live in that browser's
  `localStorage` only.

## Decision

1. **Token.** `v1.<payload>.<mac>`: `payload` is the unpadded base64url of the
   JSON `{"sub": userId, "room": worldId, "exp": unixSeconds}`, and `mac` the
   unpadded base64url HMAC-SHA256 of `v1.<payload>` under a signing key. Rust
   (`server/src/token.rs`) and TypeScript (`src/auth/token.ts`) implement it,
   and both test suites pin the same vector, computed independently.
2. **Server.** `MEDIASOUP_SIGNING_KEY` (at least 32 bytes) switches the SFU to
   signed mode. `authenticate` then requires a token that verifies, has not
   expired (60 s skew allowed), and names the room being joined. The peer's
   identity is the token's `sub`; a `userId` in the frame that differs is
   refused. Setting both the signing key and the shared token is a startup
   error, so the deployment is unambiguously in one mode.
3. **Issuer.** A GM enters the same key in the module's GM-restricted config
   dialog. It is stored as a client setting (`config: false`), so it stays in
   that GM's browser. Every browser holding the key listens on
   `module.mediasoup-vtt`. A player sends `tokenRequest`; the GM's browser
   signs **the relay's sender id** (any id in the request body is ignored)
   and answers with `tokenGrant` to that player alone. A player accepts a
   grant only from a GM. A GM's own browser mints its token locally.
4. **Lifetime.** Tokens last 7 days. A player caches its token in
   `localStorage`, asks for a new one in the last day, and keeps using the
   cached one while no GM answers.
5. **Legacy.** A non-empty shared token setting still takes precedence on the
   client, and the server still accepts it when no signing key is set. The
   module and server docs describe the switch.
6. **Session Scribe** needs nothing new: the tap is an outbound connection
   from the SFU to the scribe with its own bearer token
   (`MEDIASOUP_TAP_TOKEN`, ADR-005), and nudges arrive over it.

## Consequences

- A player can no longer connect, evict or receive nudges as another user. A
  stolen token impersonates only the user it was issued to, until it expires.
- A player who has never received a token cannot join A/V until a GM holding
  the key has been online once. At a table where the GM runs the session this
  costs nothing; a player-only call needs tokens issued beforehand.
- Each GM browser that should issue tokens needs the key entered once.
  Rotating the key on the server and in those browsers revokes every token.
- WebCrypto HMAC needs a secure context (HTTPS or localhost). A/V capture
  already does, so this adds no requirement.
- The key in a GM's `localStorage` is as safe as that browser profile. Anyone
  with it can mint tokens for any user, as before with the shared token, but
  it is no longer handed to every player.

## Alternatives considered

- **SFU checks the Foundry session.** The browser would hand its Foundry
  session cookie to the SFU, which would then call Foundry to resolve it.
  That gives the SFU a credential that can act as the user inside Foundry,
  and depends on undocumented server internals. Rejected.
- **Per-user secrets in Foundry data.** User documents and their flags are
  sent to every client, so there is no per-user private storage a GM can
  write for a player. Rejected.
- **Manual distribution.** The GM generates a token per player and each
  player pastes it into a client setting. Works without a GM online, but
  needs a hand-off per player per expiry. The socket broker covers the same
  ground automatically; manual entry can be added if player-only sessions
  need it.
- **Asymmetric signatures (Ed25519).** Would let the SFU hold only a public
  key, but the private key still sits in the GM's browser, which is the part
  that matters, and it adds key-pair handling to the setup. HMAC with one
  shared key keeps setup to one value. Revisit if the SFU is ever run by
  someone other than the GM.
