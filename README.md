# UNO Table

UNO Table is a React and TypeScript card-game prototype with three play modes:

- **Offline:** pass-and-play on one device, with private handoff screens.
- **LAN:** players on the same Wi-Fi/LAN connect to the host computer’s address and join with a four-digit room code.
- **Online:** players on different networks open the same publicly hosted app and join with a four-digit room code.
- **Draw rules:** Classic and No Mercy stack equal-or-higher draw penalties; No Mercy can escalate from +2 to +2, +4, +6, and +10.
- **UNO No Mercy:** drawing on a regular turn continues until a playable card is found, even if the player already has one; the player can play any legal card or pass.

LAN and online rooms use a Socket.IO server that owns the match state, validates moves, hides opponents’ hands, supports reconnection, and transfers host control when the host disconnects. Room state is in memory and expires if the server restarts.

## Requirements

- Node.js 20 or newer
- npm

## Local development

```powershell
npm install
npm run dev
```

Open the URL Vite prints. For LAN play, run:

```powershell
npm run dev:lan
```

The host shares the LAN address and four-digit code shown in the lobby. Other devices must be on the same network, open that address, and choose **LAN** before joining. Allow incoming TCP connections to port `5173` in the host firewall; Vite proxies Socket.IO traffic to the local game server on port `3001`.

For online play, deploy the combined web app and Socket.IO server at a publicly reachable URL over HTTPS. All players open that same URL, choose **Online**, and enter the room code. A code is not a connection address: players cannot join across networks unless the host’s app/server is reachable from the internet. A separate frontend origin requires `VITE_SOCKET_URL` at build time and `CORS_ORIGIN` on the server.

The guest profile/history live in browser local storage. Room reconnection credentials are stored locally so a player can rejoin the same in-memory room after a temporary disconnect.

## Checks and production bundle

```powershell
npm test
npm run build
```

`npm test` exercises the shared rules engine. `npm run build` type-checks the frontend and server and creates the static web bundle in `dist`.

To run the production server after building:

```powershell
$env:NODE_ENV = "production"
npm start
```

It serves both the web app and Socket.IO from port `3001` by default. Set `PORT` to the port required by your hosting provider. Use a host that supports a persistent Node.js process and WebSocket upgrades; serverless static hosting alone is not sufficient.

## PWA installation

The manifest and service worker are included. The service worker is registered for production builds; serve the site over HTTPS (or localhost during development) to enable PWA installation and offline asset caching. Browsers that expose the install prompt show an Install app control. On iOS/iPadOS, open the site in Safari and use **Share → Add to Home Screen**.

## Remaining scope and deployment limits

The multiplayer server currently keeps rooms in memory, so a process restart ends active rooms; it is a working starter server, not a horizontally scaled production service. This workspace does not include PostgreSQL persistence, secure guest-profile recovery across devices, text/voice chat, WebRTC signaling or TURN service, full achievements/analytics, a Capacitor project, a signed APK, or deployment credentials. The four-digit guest profile ID is generated in the browser and is not globally reserved; clearing browser data removes the local profile and results.

Voice requires WebRTC signaling and STUN/TURN infrastructure. An APK requires a configured Android SDK/Capacitor build and signing keys; no APK link is provided until a real build is hosted.
