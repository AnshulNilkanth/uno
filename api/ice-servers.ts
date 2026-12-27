import type { IncomingMessage, ServerResponse } from "node:http";
import { originIsAllowed } from "../server/room-server";

type TwilioIceServer = {
  url?: string;
  urls?: string | string[];
  username?: string;
  credential?: string;
};

function normalizeOrigin(value: string): string {
  const normalized = value.trim();
  return new URL(normalized.includes("://") ? normalized : `https://${normalized}`).origin;
}

function allowedOrigins(): string[] {
  return [
    process.env.VERCEL_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
    ...(process.env.ALLOWED_ORIGINS?.split(",") ?? []),
  ]
    .filter((value): value is string => Boolean(value?.trim()))
    .map(normalizeOrigin);
}

export default async function handler(request: IncomingMessage, response: ServerResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "application/json");
  if (request.method !== "GET") {
    response.statusCode = 405;
    response.setHeader("Allow", "GET");
    response.end(JSON.stringify({ error: "Method not allowed." }));
    return;
  }
  if (!originIsAllowed(request.headers.origin, allowedOrigins(), process.env.NODE_ENV !== "production")) {
    response.statusCode = 403;
    response.end(JSON.stringify({ error: "This origin is not allowed to request ICE credentials." }));
    return;
  }

  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const apiKey = process.env.TWILIO_API_KEY;
  const apiSecret = process.env.TWILIO_API_SECRET;
  if (!accountSid || !apiKey || !apiSecret) {
    response.statusCode = 503;
    response.end(JSON.stringify({ error: "WebRTC relay credentials are not configured." }));
    return;
  }

  try {
    const credentials = Buffer.from(`${apiKey}:${apiSecret}`).toString("base64");
    const tokenResponse = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Tokens.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${credentials}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ Ttl: "3600" }),
      },
    );
    if (!tokenResponse.ok) {
      console.error("Twilio ICE credential request failed.", tokenResponse.status);
      response.statusCode = 502;
      response.end(JSON.stringify({ error: "Could not obtain temporary WebRTC relay credentials." }));
      return;
    }

    const payload = await tokenResponse.json() as { ice_servers?: TwilioIceServer[] };
    if (!Array.isArray(payload.ice_servers) || payload.ice_servers.length === 0) {
      throw new Error("Twilio returned no ICE servers.");
    }
    const iceServers = payload.ice_servers.flatMap((server) => {
      const urls = server.urls ?? server.url;
      if (!urls) return [];
      return [{
        urls,
        ...(server.username ? { username: server.username } : {}),
        ...(server.credential ? { credential: server.credential } : {}),
      }];
    });
    if (!iceServers.length) throw new Error("Twilio returned invalid ICE server entries.");

    response.statusCode = 200;
    response.end(JSON.stringify({ iceServers }));
  } catch (error) {
    console.error("Could not create temporary ICE credentials.", error);
    response.statusCode = 502;
    response.end(JSON.stringify({ error: "Could not configure WebRTC networking." }));
  }
}
