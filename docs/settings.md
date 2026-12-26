# Settings

| Setting | Key | Scope | Notes |
|---------|-----|-------|-------|
| MediaSoup Server WebSocket URL | `mediaSoupServerUrl` | world | `ws://` or `wss://`. Changing it reconnects every connected user. |
| MediaSoup Server Auth Token | `mediaSoupAuthToken` | world | Legacy: the server's `MEDIASOUP_AUTH_TOKEN`. A non-empty value is sent instead of a per-user token. Changing it reconnects every connected user. |
| Per-user Token Signing Key | `mediaSoupSigningKey` | client | GM only, set in the configuration dialog: the server's `MEDIASOUP_SIGNING_KEY`. Kept in that browser only. |
| MediaSoupVTT Debug Logging | `debugLogging` | client | Verbose console logging. |
| Allow session transcription | `transcriptionConsent` | client | Off by default. Each player opts in for themselves; the server's audio tap ([ADR-005](blueprint/adrs/ADR-005-audio-tap-for-session-transcription.md)) only forwards consenting players' microphones. Changing it reconnects that player. |

The configuration menu (GM only) edits the URL, the token and the signing
key in one dialog. The module's section on the Settings page shows the
connection status.

The shared token is a world setting, so every user in the world can read it,
and anyone holding it can connect as any user. The signing key fixes that: a
GM's browser that holds it signs a token for each player's own user, sent to
that player alone, and the player keeps it for seven days. To switch: set
`MEDIASOUP_SIGNING_KEY` on the server and unset `MEDIASOUP_AUTH_TOKEN`, enter
the same key in the dialog as a GM, and clear the shared token there. Each
player then needs a GM with the key online once before joining A/V.
