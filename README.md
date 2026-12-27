# UNO Table

UNO Table is a React and TypeScript card game with three play modes:

- **Offline:** pass-and-play on one device.
- **LAN:** the local Node.js server hosts rooms for devices on the same Wi-Fi network. On Vercel, choosing LAN uses the Vercel-hosted online server instead; Vercel cannot host inside a player's local network.
- **Online:** Vercel Functions host Socket.IO WebSocket connections; Redis stores authoritative room and game state and coordinates broadcasts between function instances.

Classic UNO, UNO Flip, No Mercy, house rules, private hands, reconnect credentials, host transfer, card actions, and game history remain in the app.

## Architecture

- The shared rules engine is in `src/game/engine.ts`.
- Local development and LAN use `server/index.ts` with an in-memory room store.
- Vercel Online uses `api/socket-io/[...path].ts` for the nested `/api/socket-io/socket.io` WebSocket endpoint. It accepts WebSocket transport only because Vercel Functions do not provide Socket.IO's polling transport to the same function instance. The SPA fallback explicitly excludes `/api/*` so API requests cannot be served `index.html`.
- Production room mutations use Redis room records and per-room Redis locks. The Socket.IO Redis adapter broadcasts between Vercel function instances. No production room state depends on a process-local `Map`.
- Vercel function connections end at the configured maximum duration (300 seconds here). Clients reconnect and restore their room/game from Redis. Redis retains active rooms for up to six hours and rooms with no connected seats for two minutes.
- Offline mode stays entirely local. Vercel cannot host a game server inside a player's local Wi-Fi network; true LAN mode is available when running the local server. The deployed app maps a LAN selection to its Redis-backed online room service.

Vercel's current [WebSocket documentation](https://vercel.com/docs/functions/websockets) supports WebSockets on Functions, requires WebSocket transport for Socket.IO, and recommends external state and cross-instance messaging. Idle connections use provisioned memory and are subject to function duration and usage limits. The project configures a 300-second maximum; see [Vercel function limits](https://vercel.com/docs/functions/limitations).

## Requirements

- Node.js 20 or newer
- npm
- A Redis database for Vercel Online (Upstash Redis through the Vercel Marketplace is supported)

## Local development

```powershell
npm install
npm run dev
```

Vite prints the local URL. This starts the web app and local game server; rooms use in-memory storage, so no Redis variables are needed.

For LAN play:

```powershell
npm run dev:lan
```

Share the host's LAN address and room code. Other devices must be on the same network and open that address. Allow inbound TCP port `5173` in the host firewall. Vite proxies Socket.IO to the local server on port `3001`.

On the deployed Vercel app, selecting **LAN / Vercel** instead creates a Vercel-hosted room that works over the internet. Set `REDIS_URL` as described below; this is not a local Wi-Fi server.

Offline pass-and-play requires no server.

## Vercel and Redis setup

1. Push this repository to GitHub and import it into Vercel. Use the repository root as the project root, `npm run build` as the build command, and `dist` as the output directory. `vercel.json` enables Fluid compute, configures the Socket.IO function duration, and provides the SPA fallback.
2. In Vercel **Storage / Marketplace**, create or connect an Upstash Redis database.
3. In the Upstash database console, copy the **Node.js/ioredis TLS connection URL** (it starts with `rediss://`) and add it to Vercel as the server-only environment variable `REDIS_URL`. Add it to Production and Preview if those environments should create rooms. Do not expose it with a `VITE_` prefix. The Redis adapter needs Redis Pub/Sub; REST URL/token variables alone are not a substitute for this connection URL.
4. If you use a custom Vercel domain not covered by Vercel's deployment host variables, set optional `ALLOWED_ORIGINS` to the exact allowed origin(s), comma-separated and without trailing slashes, for example `https://uno.example.com`.
5. Remove any old `VITE_SOCKET_URL` setting and redeploy. Online connects to the same Vercel origin at `/api/socket-io/socket.io`; the frontend does not need a public Redis or backend URL.
6. Verify `https://<your-vercel-domain>/api/health` returns `{"status":"ok","redis":"ok"}`. Open the site in two separate browsers/devices, choose **Online**, create a room in one, and join with its code in the other.

Vercel automatically sets deployment host environment variables used for origin checks. Keep Redis credentials server-side. `.env.example` lists the only production configuration required by this code.

### Local testing of the Vercel function

`npm run dev` tests the local/LAN server. To test the Vercel function path, link the project and install/use the Vercel CLI:

```powershell
npx vercel link
npx vercel env pull .env.local
npx vercel dev
```

The pulled `.env.local` is ignored by Git. It must contain `REDIS_URL` for the serverless Online path.

## Checks and production server

```powershell
npm test
npm run build
```

The tests cover the rules engine and a multiplayer room lifecycle: LAN room creation, joining, hidden hands, synchronized actions, invalid turns/codes, reconnection, host transfer, concurrent room mutations, and local rate limits.

For a single Node.js process outside Vercel, build and run:

```powershell
npm run build
$env:NODE_ENV = "production"
npm start
```

That standalone server uses in-memory room storage and is for local/single-process use, not the Vercel production multiplayer architecture.

## Environment variables

| Variable | Required | Use |
| --- | --- | --- |
| `REDIS_URL` | Vercel Online | Server-only Redis TLS URL used for room storage, locking, rate limits, and Socket.IO Pub/Sub. |
| `ALLOWED_ORIGINS` | Optional | Additional exact origins for custom domains. |
| `PORT` | Local server only | Local Node.js server port; defaults to `3001`. |
| `APP_PORT` | Local LAN only | Port included in the local LAN invitation; defaults to `5173`. |

Do not set `VITE_SOCKET_URL` for Vercel Online; the client uses the same Vercel origin. The production backend validates `REDIS_URL` when the Socket.IO function starts.

## Known limitations

- Vercel terminates long-lived WebSockets at the function's maximum duration. Clients automatically reconnect; active room/game state and rejoin credentials are stored in Redis.
- Active connections consume provisioned memory while idle, and Redis/Vercel usage may incur charges. Review the current Vercel and Upstash plan limits before scaling.
- Redis is an external managed data store connected through Vercel; the game backend and frontend run on Vercel.
- Four-digit room codes are convenient invitations, not account identity. Reconnection relies on an unguessable token kept in local storage on that device.
- Rooms are ephemeral and expire after inactivity; this is not a permanent match-history service.
- Voice chat, WebRTC signaling, TURN, and APK builds are not configured.
