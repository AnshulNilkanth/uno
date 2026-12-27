import type { IncomingMessage, ServerResponse } from "node:http";

export default function handler(request: IncomingMessage, response: ServerResponse): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "application/json");
  if (request.method !== "GET") {
    response.statusCode = 405;
    response.setHeader("Allow", "GET");
    response.end(JSON.stringify({ error: "Method not allowed." }));
    return;
  }

  const key = process.env.PUSHER_KEY;
  const cluster = process.env.PUSHER_CLUSTER;
  if (!key || !cluster) {
    response.statusCode = 503;
    response.end(JSON.stringify({ error: "Multiplayer signaling is not configured." }));
    return;
  }

  response.statusCode = 200;
  response.end(JSON.stringify({ key, cluster }));
}
