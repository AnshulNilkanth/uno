import type { IncomingMessage, ServerResponse } from "node:http";

const requiredVariables = [
  "PUSHER_APP_ID",
  "PUSHER_KEY",
  "PUSHER_SECRET",
  "PUSHER_CLUSTER",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_API_KEY",
  "TWILIO_API_SECRET",
] as const;

export default function handler(_request: IncomingMessage, response: ServerResponse): void {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "application/json");
  const missing = requiredVariables.filter((name) => !process.env[name]);
  if (missing.length) {
    response.statusCode = 503;
    response.end(JSON.stringify({ status: "error", configuration: "incomplete", missing }));
    return;
  }

  response.statusCode = 200;
  response.end(JSON.stringify({ status: "ok", signaling: "configured", turn: "configured" }));
}
