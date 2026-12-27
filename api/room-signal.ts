import type { IncomingMessage, ServerResponse } from "node:http";
import Pusher from "pusher";
import { originIsAllowed } from "../server/room-server";
import { verifyRoomTicket } from "../server/room-ticket";

const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{8}$/;
const MEMBER_ID_PATTERN = /^[\w-]{1,128}$/;

class InvalidRequestError extends Error {}

type RoomSignal =
  | { type: "offer" | "answer"; sdp: string }
  | { type: "remove" }
  | { type: "ice"; candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null; usernameFragment?: string } };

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
    if (body.length > 16_384) throw new InvalidRequestError("The signaling request is too large.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new InvalidRequestError("The signaling request is invalid.");
  }
  if (!parsed || typeof parsed !== "object") throw new InvalidRequestError("The signaling request is invalid.");
  return parsed as Record<string, unknown>;
}

function parseSignal(value: unknown, role: "host" | "guest"): RoomSignal | null {
  if (!value || typeof value !== "object") return null;
  const signal = value as Record<string, unknown>;
  if (signal.type === "remove" && role === "host") return { type: "remove" };
  if ((signal.type === "offer" && role !== "host") || (signal.type === "answer" && role !== "guest")) return null;
  if (signal.type === "offer" || signal.type === "answer") {
    if (typeof signal.sdp !== "string" || signal.sdp.length > 8_000) return null;
    return { type: signal.type, sdp: signal.sdp };
  }
  if (signal.type !== "ice" || !signal.candidate || typeof signal.candidate !== "object") return null;
  const candidate = signal.candidate as Record<string, unknown>;
  if (
    typeof candidate.candidate !== "string" ||
    candidate.candidate.length > 4_000 ||
    (candidate.sdpMid !== undefined && candidate.sdpMid !== null && typeof candidate.sdpMid !== "string") ||
    (candidate.sdpMLineIndex !== undefined && candidate.sdpMLineIndex !== null && typeof candidate.sdpMLineIndex !== "number") ||
    (candidate.usernameFragment !== undefined && typeof candidate.usernameFragment !== "string")
  ) return null;
  return {
    type: "ice",
    candidate: {
      candidate: candidate.candidate,
      ...(typeof candidate.sdpMid === "string" || candidate.sdpMid === null ? { sdpMid: candidate.sdpMid } : {}),
      ...(typeof candidate.sdpMLineIndex === "number" || candidate.sdpMLineIndex === null ? { sdpMLineIndex: candidate.sdpMLineIndex } : {}),
      ...(typeof candidate.usernameFragment === "string" ? { usernameFragment: candidate.usernameFragment } : {}),
    },
  };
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
    send(response, 403, { error: "This origin is not allowed to signal multiplayer peers." });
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
    const ticket = typeof input.ticket === "string" ? input.ticket : "";
    const claims = verifyRoomTicket(ticket, secret);
    const targetId = typeof input.to === "string" ? input.to : "";
    const signal = claims ? parseSignal(input.signal, claims.role) : null;
    if (!claims || !signal || !ROOM_CODE_PATTERN.test(claims.code) || !MEMBER_ID_PATTERN.test(targetId) || targetId === claims.memberId) {
      send(response, 400, { error: "The peer signaling request is invalid." });
      return;
    }

    const pusher = new Pusher({ appId, key, secret, cluster, useTLS: true });
    await pusher.trigger(`presence-uno-${claims.code}`, "room-signal", {
      from: claims.memberId,
      role: claims.role,
      to: targetId,
      signal,
    });
    send(response, 202, { accepted: true });
  } catch (error) {
    if (error instanceof InvalidRequestError) {
      send(response, 400, { error: error.message });
      return;
    }
    console.error("Could not relay WebRTC signaling.", error);
    send(response, 502, { error: "Could not reach the multiplayer signaling service." });
  }
}
