import type { IncomingMessage, ServerResponse } from "node:http";
import Redis from "ioredis";

let redis: Redis | null = null;

function getRedis(): Redis {
  const url = process.env.REDIS_URL;
  if (!url) throw new Error("REDIS_URL is not configured.");
  if (!redis) {
    redis = new Redis(url, { maxRetriesPerRequest: 1, retryStrategy: () => null });
    redis.on("error", (error: Error) => console.error("Health check Redis error.", error.message));
  }
  return redis;
}

export default async function handler(_request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    await getRedis().ping();
    response.statusCode = 200;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ status: "ok", redis: "ok" }));
  } catch (error) {
    console.error("Production health check failed.", error);
    response.statusCode = 503;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ status: "error", redis: "unavailable" }));
  }
}
