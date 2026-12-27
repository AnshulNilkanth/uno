import assert from "node:assert/strict";
import test from "node:test";
import { createRoomTicket, verifyRoomTicket } from "./room-ticket";

test("room tickets are signed and bound to a role and room", () => {
  const secret = "test-only-secret";
  const ticket = createRoomTicket({
    code: "ABCDEFG2",
    memberId: "member-1",
    playerId: "player-1",
    playerName: "Host",
    role: "host",
    expiresAt: Date.now() + 60_000,
  }, secret);

  assert.equal(verifyRoomTicket(ticket, secret)?.role, "host");
  assert.equal(verifyRoomTicket(ticket, "another-secret"), null);
  assert.equal(verifyRoomTicket(`${ticket}x`, secret), null);
});

test("room tickets cannot be used after expiry", () => {
  const ticket = createRoomTicket({
    code: "ABCDEFG2",
    memberId: "member-1",
    playerId: "player-1",
    playerName: "Host",
    role: "host",
    expiresAt: Date.now() - 1,
  }, "test-only-secret");

  assert.equal(verifyRoomTicket(ticket, "test-only-secret"), null);
});
