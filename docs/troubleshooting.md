# Troubleshooting

- **No connection:** check the URL, the token, and that TCP 3000 (or your
  `MEDIASOUP_LISTEN_ADDR` port) is reachable. With **Debug Logging** on, the
  browser console shows each signaling step.
- **Connected but no audio or video:** usually the announced IP or the RTC
  port range. `MEDIASOUP_ANNOUNCED_IP` must be an address the players can
  reach, and the RTC ports must be open (UDP, and TCP for the fallback).
- **The dock shows no tiles:** check that the conference mode in Configure
  Audio/Video is not Disabled and that the browser has camera and microphone
  permission.
- **One user sees the other's video, the other does not:** if the missing
  tile shows only the avatar (or no tile at all) while the user is
  connected, the viewing browser has that user hidden or muted. Core keeps
  this per browser (the hide and mute buttons on a tile), and it survives
  from earlier A/V setups. Check in that browser's console, then clear it:

  ```js
  game.webrtc.settings.client.users[game.users.getName("Name").id]
  ```

  ```js
  const id = game.users.getName("Name").id; await game.webrtc.settings.set("client", `users.${id}.hidden`, false); await game.webrtc.settings.set("client", `users.${id}.muted`, false); game.webrtc.render();
  ```
- **"You cannot use Audio/Video calls unless your Foundry VTT server is using
  SSL certificates":** Configure Audio/Video checks for a literal `https:`
  page, so it refuses a plain `http://localhost` development server even
  though the browser allows camera access there. The A/V client itself has
  no such check; as the GM, set the mode from the console and reload:

  ```js
  const cur = game.settings.get("core", "rtcWorldSettings"); await game.settings.set("core", "rtcWorldSettings", { ...(cur.toObject?.() ?? cur), mode: (foundry.av?.AVSettings ?? AVSettings).AV_MODES.AUDIO_VIDEO });
  ```

  Or serve Foundry over TLS (`sslCert` / `sslKey` in `options.json`).
- **Server-side symptoms** (users joining and leaving in a loop, port
  conflicts, reverse-proxy checks): see
  [`server/README.md` Troubleshooting](../server/README.md#troubleshooting).
