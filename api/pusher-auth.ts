import type { IncomingMessage, ServerResponse } from "node:http";
import Pusher from "pusher";
import { originIsAllowed } from "../server/room-server";
import { verifyRoomTicket } from "../server/room-ticket";

const ROOM_CHANNEL_PATTERN = /^presence-uno-[A-Z2-9]{8}$/;
const SOCKET_ID_PATTERN = /^\d+\.\d+$/;
const PLAYER_ID_PATTERN = /^[\w-]{1,100}$/;
const MEMBER_ID_PATTERN = /^[\w-]{1,128}$/;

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

async function readForm(request: IncomingMessage): Promise<URLSearchParams> {
  let body = "";
  for await (const chunk of request) {
    body += chunk.toString();
    if (body.length > 8_192) throw new Error("The authorization request is too large.");
  }
  return new URLSearchParams(body);
}

export default async function handler(request: IncomingMessage, response: ServerResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "application/json");
  if (request.method !== "POST") {
    response.statusCode = 405;
    response.setHeader("Allow", "POST");
    response.end(JSON.stringify({ error: "Method not allowed." }));
    return;
  }

  if (!originIsAllowed(request.headers.origin, allowedOrigins(), process.env.NODE_ENV !== "production")) {
    response.statusCode = 403;
    response.end(JSON.stringify({ error: "This origin is not allowed to join multiplayer rooms." }));
    return;
  }

  const appId = process.env.PUSHER_APP_ID;
  const key = process.env.PUSHER_KEY;
  const secret = process.env.PUSHER_SECRET;
  const cluster = process.env.PUSHER_CLUSTER;
  if (!appId || !key || !secret || !cluster) {
    response.statusCode = 503;
    response.end(JSON.stringify({ error: "Multiplayer signaling is not configured." }));
    return;
  }

  try {
    const form = await readForm(request);
    const socketId = form.get("socket_id") ?? "";
    const channelName = form.get("channel_name") ?? "";
    const memberId = form.get("member_id") ?? "";
    const playerId = form.get("player_id") ?? "";
    const playerName = (form.get("player_name") ?? "").trim().slice(0, 18);
    const role = form.get("role") ?? "";
    const ticket = form.get("ticket") ?? "";
    const claims = verifyRoomTicket(ticket, secret);

    if (
      !SOCKET_ID_PATTERN.test(socketId) ||
      !ROOM_CHANNEL_PATTERN.test(channelName) ||
      !MEMBER_ID_PATTERN.test(memberId) ||
      !PLAYER_ID_PATTERN.test(playerId) ||
      !playerName ||
      (role !== "host" && role !== "guest") ||
      !claims ||
      channelName !== `presence-uno-${claims.code}` ||
      memberId !== claims.memberId ||
      playerId !== claims.playerId ||
      playerName !== claims.playerName ||
      role !== claims.role
    ) {
      response.statusCode = 400;
      response.end(JSON.stringify({ error: "The multiplayer channel request is invalid." }));
      return;
    }

    const pusher = new Pusher({ appId, key, secret, cluster, useTLS: true });
    const authorization = pusher.authorizeChannel(socketId, channelName, {
      user_id: playerId,
      user_info: { memberId, playerId, playerName, role },
    });
    response.statusCode = 200;
    response.end(JSON.stringify(authorization));
  } catch (error) {
    console.error("Could not authorize multiplayer channel.", error);
    response.statusCode = 500;
    response.end(JSON.stringify({ error: "Could not authorize the multiplayer channel." }));
  }
}
