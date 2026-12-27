import { createServer } from "node:http";
import { createAdapter } from "@socket.io/redis-adapter";
import Redis from "ioredis";
import { Server } from "socket.io";
import type { ClientToServerEvents, ServerToClientEvents } from "../../src/net/protocol";
import { VERCEL_SOCKET_PATH } from "../../src/net/socket-config";
import { originIsAllowed, registerRoomHandlers } from "../../server/room-server";
import { RedisRoomStore } from "../../server/room-store";

const redisUrl = process.env.REDIS_URL;
if (!redisUrl) throw new Error("REDIS_URL is required for the production multiplayer server.");

function normalizeOrigin(value: string): string {
  const normalized = value.trim();
  try {
    return new URL(normalized.includes("://") ? normalized : `https://${normalized}`).origin;
  } catch {
    throw new Error("ALLOWED_ORIGINS must contain valid origins or hostnames.");
  }
}

const allowedOrigins = [
  process.env.VERCEL_URL,
  process.env.VERCEL_PROJECT_PRODUCTION_URL,
  ...(process.env.ALLOWED_ORIGINS?.split(",") ?? []),
].filter((value): value is string => Boolean(value?.trim())).map(normalizeOrigin);

const redisOptions = {
  maxRetriesPerRequest: 3,
  retryStrategy: (attempt: number) => Math.min(attempt * 100, 3_000),
};
const commandClient = new Redis(redisUrl, redisOptions);
const publishClient = new Redis(redisUrl, redisOptions);
const subscribeClient = new Redis(redisUrl, redisOptions);

for (const client of [commandClient, publishClient, subscribeClient]) {
  client.on("error", (error: Error) => console.error("Redis connection error.", error.message));
}

function waitForReady(client: Redis): Promise<void> {
  if (client.status === "ready") return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      client.off("ready", onReady);
      reject(new Error("Timed out connecting to Redis."));
    }, 8_000);
    const onReady = () => {
      clearTimeout(timeout);
      resolve();
    };
    client.once("ready", onReady);
  });
}

const redisStartup = Promise.all([commandClient, publishClient, subscribeClient].map(waitForReady))
  .catch((error: unknown) => {
    console.error("Production multiplayer storage is unavailable.", error);
  });

const httpServer = createServer();
const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
  path: VERCEL_SOCKET_PATH,
  transports: ["websocket"],
  cors: { origin: allowedOrigins },
  allowRequest: (request, callback) => {
    callback(null, originIsAllowed(request.headers.origin, allowedOrigins, false));
  },
  pingInterval: 20_000,
  pingTimeout: 20_000,
  connectTimeout: 10_000,
  maxHttpBufferSize: 1_000_000,
});

io.adapter(createAdapter(publishClient, subscribeClient));
io.use((_socket, next) => {
  void redisStartup.then(() => {
    if ([commandClient, publishClient, subscribeClient].every((client) => client.status === "ready")) {
      next();
    } else {
      next(new Error("Multiplayer storage is temporarily unavailable."));
    }
  });
});

registerRoomHandlers(io, new RedisRoomStore(commandClient), { target: "vercel" });

export default httpServer;
