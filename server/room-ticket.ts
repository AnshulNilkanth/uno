import { createHmac, timingSafeEqual } from "node:crypto";

export interface RoomTicketClaims {
  code: string;
  memberId: string;
  playerId: string;
  playerName: string;
  role: "host" | "guest";
  expiresAt: number;
}

function isClaims(value: unknown): value is RoomTicketClaims {
  if (!value || typeof value !== "object") return false;
  const claims = value as Record<string, unknown>;
  return typeof claims.code === "string" &&
    typeof claims.memberId === "string" &&
    typeof claims.playerId === "string" &&
    typeof claims.playerName === "string" &&
    (claims.role === "host" || claims.role === "guest") &&
    typeof claims.expiresAt === "number" &&
    Number.isSafeInteger(claims.expiresAt);
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

export function createRoomTicket(claims: RoomTicketClaims, secret: string): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${payload}.${sign(payload, secret)}`;
}

export function verifyRoomTicket(ticket: string, secret: string): RoomTicketClaims | null {
  const [payload, signature, extra] = ticket.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(payload, secret));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!isClaims(claims) || claims.expiresAt <= Date.now()) return null;
    return claims;
  } catch {
    return null;
  }
}
