import type { IncomingMessage, ServerResponse } from "node:http";
import Pusher from "pusher";
import { originIsAllowed } from "../server/room-server";
import { createRoomTicket, verifyRoomTicket, type RoomTicketClaims } from "../server/room-ticket";

const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{8}$/;
const MEMBER_ID_PATTERN = /^[\w-]{1,128}$/;
const PLAYER_ID_PATTERN = /^[\w-]{1,100}$/;
const TICKET_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

class InvalidRequestError extends Error {}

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

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let body = "";
  for await (const chunk of request) {
    body += chunk.toString();
    if (body.length > 8_192) throw new InvalidRequestError("The room ticket request is too large.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new InvalidRequestError("The room ticket request is invalid.");
  }
  if (!parsed || typeof parsed !== "object") throw new InvalidRequestError("The room ticket request is invalid.");
  return parsed as Record<string, unknown>;
}

function send(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  response.statusCode = status;
  response.end(JSON.stringify(body));
}

export default async function handler(request: IncomingMessage, response: ServerResponse): Promise<void> {
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Content-Type", "application/json");
  if (request.method !== "POST") {
    response.setHeader("Allow", "POST");
    send(response, 405, { error: "Method not allowed." });
    return;
  }
  if (!originIsAllowed(request.headers.origin, allowedOrigins(), process.env.NODE_ENV !== "production")) {
    send(response, 403, { error: "This origin is not allowed to access multiplayer rooms." });
    return;
  }

  const appId = process.env.PUSHER_APP_ID;
  const key = process.env.PUSHER_KEY;
  const secret = process.env.PUSHER_SECRET;
  const cluster = process.env.PUSHER_CLUSTER;
  if (!appId || !key || !secret || !cluster) {
    send(response, 503, { error: "Multiplayer signaling is not configured." });
    return;
  }

  try {
    const input = await readJson(request);
    const code = typeof input.code === "string" ? input.code.toUpperCase() : "";
    const memberId = typeof input.memberId === "string" ? input.memberId : "";
    const playerId = typeof input.playerId === "string" ? input.playerId : "";
    const playerName = typeof input.playerName === "string" ? input.playerName.trim().slice(0, 18) : "";
    const role = input.role;
    const existingTicket = typeof input.ticket === "string" ? input.ticket : "";

    if (
      !ROOM_CODE_PATTERN.test(code) ||
      !MEMBER_ID_PATTERN.test(memberId) ||
      !PLAYER_ID_PATTERN.test(playerId) ||
      !playerName ||
      (role !== "host" && role !== "guest")
    ) {
      send(response, 400, { error: "The room ticket request is invalid." });
      return;
    }

    if (existingTicket) {
      const claims = verifyRoomTicket(existingTicket, secret);
      if (
        !claims ||
        claims.code !== code ||
        claims.memberId !== memberId ||
        claims.playerId !== playerId ||
        claims.playerName !== playerName ||
        claims.role !== role
      ) {
        send(response, 403, { error: "The saved room credentials are invalid or expired." });
        return;
      }
      const renewed: RoomTicketClaims = { ...claims, expiresAt: Date.now() + TICKET_LIFETIME_MS };
      send(response, 200, { ticket: createRoomTicket(renewed, secret) });
      return;
    }

    const pusher = new Pusher({ appId, key, secret, cluster, useTLS: true });
    const channelName = `presence-uno-${code}`;
    const usersResponse = await pusher.get({ path: `/channels/${encodeURIComponent(channelName)}/users` });
    if (!usersResponse.ok && usersResponse.status === 404 && role === "guest") {
      send(response, 404, { error: "No active room exists with that code." });
      return;
    }
    if (!usersResponse.ok && !(role === "host" && usersResponse.status === 404)) {
      console.error("Could not inspect multiplayer room presence.", usersResponse.status);
      send(response, 502, { error: "Could not check whether that room is available." });
      return;
    }
    const presence: unknown = usersResponse.ok ? await usersResponse.json() : { users: [] };
    const users = presence && typeof presence === "object" && "users" in presence
      ? (presence as { users?: unknown }).users
      : null;
    if (!Array.isArray(users)) throw new Error("Pusher returned an invalid room presence response.");

    if (role === "host" && users.length > 0) {
      send(response, 409, { error: "That room code is already in use. Please try again." });
      return;
    }
    if (role === "guest" && users.length === 0) {
      send(response, 404, { error: "No active room exists with that code." });
      return;
    }
    if (role === "guest" && users.some((user) =>
      user && typeof user === "object" && "id" in user && (user as { id?: unknown }).id === playerId
    )) {
      send(response, 409, { error: "This player profile is already in the room." });
      return;
    }
    if (role === "guest" && users.length >= 10) {
      send(response, 409, { error: "This room is full." });
      return;
    }

    const claims: RoomTicketClaims = {
      code,
      memberId,
      playerId,
      playerName,
      role,
      expiresAt: Date.now() + TICKET_LIFETIME_MS,
    };
    send(response, 200, { ticket: createRoomTicket(claims, secret) });
  } catch (error) {
    if (error instanceof InvalidRequestError) {
      send(response, 400, { error: error.message });
      return;
    }
    console.error("Could not issue multiplayer room credentials.", error);
    send(response, 502, { error: "Could not reach the multiplayer signaling service." });
  }
}
