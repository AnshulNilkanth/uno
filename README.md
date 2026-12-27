# UNO Table

UNO Table is a React and TypeScript card game with offline pass-and-play, local-network rooms, and online multiplayer.

## Networking architecture

- **Offline:** the game runs entirely in the browser.
- **LAN:** the local Node.js server hosts Socket.IO rooms in memory. Devices on the same Wi-Fi network connect to the host.
- **Online/Vercel:** Vercel serves the app and short-lived API requests; it does not host a persistent game server or keep room state in a function's memory. Pusher Channels presence provides temporary room discovery and signaling, and Twilio issues temporary TURN credentials. WebRTC DataChannels carry lobby updates, actions, and game snapshots directly between browsers.
- The room host runs the existing UNO rules engine and validates every move. Guests send actions to the host; the host sends each player a snapshot containing only that player's hand. Full game state stays in host memory and is never persisted.
- Rooms are identified by random eight-character codes online and four-digit codes on the local LAN server. Pusher presence is temporary; there is no server-side room/game store. Rejoin credentials are kept in the browser for reconnecting.

Vercel Functions are not used as WebSocket servers. This avoids relying on per-instance function memory for room discovery or gameplay. Pusher signaling only exchanges temporary membership and WebRTC connection details; gameplay uses WebRTC DataChannels.

### Network and security limitations

- Direct WebRTC connectivity depends on NAT/firewall behavior. Twilio TURN is configured as a relay fallback; restrictive networks may still block connectivity.
- The host browser is authoritative for rules, but a fully client-side host-authoritative game cannot protect itself from a malicious host or recover a match after the host device is permanently lost. A host reload can recover while its browser's local data remains available.
- Guests can reconnect while the host browser remains available. Temporary host network disconnects get a brief recovery window; if the host does not return, the room closes. Reloading or closing the host tab loses the in-memory game state.
- The app has not been tested on Android Chrome, iOS Safari, or multiple external networks in this environment. See the test section before claiming device or carrier coverage.

## Requirements

- Node.js 20 or newer
- npm
- Pusher Channels application credentials for temporary presence and signaling
- Twilio Network Traversal Service credentials for short-lived STUN/TURN configuration

There are no database connections or database environment variables.

## Local development

```powershell
npm install
npm run dev
```

For same-Wi-Fi LAN play:

```powershell
npm run dev:lan
```

The local server uses in-memory room state and needs no provider configuration for LAN rooms. The standard `npm run dev` process does not mount Vercel API routes; use Vercel's local runtime to exercise online P2P.

To exercise the Vercel API routes locally, link the project, pull its development variables, and run Vercel's local runtime:

```powershell
npx vercel link
npx vercel env pull .env.local
npx vercel dev
```

Use `npm run dev:lan` separately for the local Socket.IO LAN server.

## Vercel deployment

1. Import the repository into Vercel. Use `npm run build` as the build command and `dist` as the output directory.
2. Configure the server-side environment variables in the Vercel Production environment. Add them to Preview too if preview deployments should allow online rooms:
   - `PUSHER_APP_ID`
   - `PUSHER_KEY`
   - `PUSHER_SECRET`
   - `PUSHER_CLUSTER`
   - `TWILIO_ACCOUNT_SID`
   - `TWILIO_API_KEY`
   - `TWILIO_API_SECRET`
3. Keep the Pusher secret and Twilio API secret server-side; do not use a `VITE_` prefix. The browser uses Pusher only through its public application key and the protected same-origin API routes.
4. If using a custom domain not reflected in Vercel's deployment host variables, set `ALLOWED_ORIGINS` to comma-separated exact origins, such as `https://uno.example.com`.
5. Redeploy and check `/api/health`. It reports whether the required configuration variables exist; it does not verify provider credentials or a live TURN allocation.
6. Open the deployed site in two separate browsers/devices. Create a room in one, join its eight-character code in the other, and try a complete game. A successful build or health response alone does not prove Pusher, TURN, or peer connectivity.

`vercel.json` enables Fluid Compute and excludes `/api/*` from the SPA fallback. Production gameplay does not depend on a Vercel WebSocket endpoint.

## Environment variables

| Variable | Required | Purpose |
| --- | --- | --- |
| `PUSHER_APP_ID` | Online | Server-side Pusher REST authentication |
| `PUSHER_KEY` | Online | Pusher application key |
| `PUSHER_SECRET` | Online | Signs room tickets and authorizes presence/signals |
| `PUSHER_CLUSTER` | Online | Pusher cluster |
| `TWILIO_ACCOUNT_SID` | Online | Requests short-lived ICE credentials |
| `TWILIO_API_KEY` | Online | Twilio API key for the credential request |
| `TWILIO_API_SECRET` | Online | Server-side Twilio API secret |
| `ALLOWED_ORIGINS` | Optional | Comma-separated additional exact browser origins |
| `PORT` | Optional/local | Local Node server port (default `3001`) |
| `APP_PORT` | Optional/local LAN | Port advertised to LAN players (default `5173`) |

`.env.example` lists the provider variables. Do not commit `.env.local` or provider secrets.

## Verification

```powershell
npm test
npm run build
```

Test online play with two different devices or separate browser profiles, preferably first on different networks. Confirm both players appear in the lobby, start each supported variant, perform turns from both devices, and reload/reconnect a guest while the host stays available. Testing browsers on one machine alone does not verify mobile Safari, Android, carrier NAT, or TURN fallback.
