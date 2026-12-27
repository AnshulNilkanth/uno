import assert from "node:assert/strict";
import test from "node:test";
import { createGame } from "./engine";
import { applyHostAction } from "./authoritative-action";
import { createPublicGameState, parseGameAction, parseGameRules } from "./room-validation";
import { DEFAULT_RULES } from "./types";

test("public game snapshots expose only the recipient's hand", () => {
  const state = createGame([
    { id: "host", name: "Host" },
    { id: "guest", name: "Guest" },
  ], "classic", DEFAULT_RULES, Math.random, 1_000);

  const snapshot = createPublicGameState(state, "guest", "match-1");

  assert.equal(snapshot.players[0].hand.length, 0);
  assert.equal(snapshot.players[1].hand.length, 7);
  assert.equal(snapshot.players[0].handCount, 7);
  assert.equal(snapshot.drawPile.length, 0);
  assert.equal(snapshot.drawPileCount, state.drawPile.length);
  assert.equal(snapshot.matchId, "match-1");
});

test("host action validation rejects out-of-turn and guest timeout actions", () => {
  const state = createGame([
    { id: "host", name: "Host" },
    { id: "guest", name: "Guest" },
  ], "classic", DEFAULT_RULES, Math.random, 1_000);
  const before = JSON.stringify(state);

  assert.throws(() => applyHostAction(state, "guest", { type: "draw" }, "host", 1_001), /not your turn/i);
  assert.throws(() => applyHostAction(state, "guest", { type: "timeout" }, "host", 31_001), /timeout is not valid/i);
  assert.equal(JSON.stringify(state), before);
});

test("host timeout applies only after the configured turn duration", () => {
  const state = createGame([
    { id: "host", name: "Host" },
    { id: "guest", name: "Guest" },
  ], "classic", DEFAULT_RULES, Math.random, 1_000);

  assert.throws(() => applyHostAction(state, "host", { type: "timeout" }, "host", 30_999), /timeout is not valid/i);
  const next = applyHostAction(state, "host", { type: "timeout" }, "host", 31_000);

  assert.equal(next.currentPlayer, 1);
  assert.equal(next.players[0].timeouts, 1);
});

test("room inputs reject malformed rules and unsupported card options", () => {
  assert.equal(parseGameRules({ ...DEFAULT_RULES, timerEnabled: "yes" }), null);
  assert.equal(parseGameAction({
    type: "play",
    cardId: "card-1",
    options: { chosenColor: "not-a-color" },
  }), null);
});
