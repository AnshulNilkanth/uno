import test from "node:test";
import assert from "node:assert/strict";
import { createGame, drawOne, isPlayable, playCard } from "./engine";
import { type Card, type GameRules, type GameState } from "./types";

const players = [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }];
const noRules: Partial<GameRules> = { numberOnlyWin: false, catchPenalty: false, zeroRule: false, sevenRule: false };
const makeCard = (id: string, color: Card["light"]["color"], kind: Card["light"]["kind"], value?: number): Card => ({
  id,
  light: value === undefined ? { color, kind } : { color, kind, value },
});
const number = (id: string, color: NonNullable<Card["light"]["color"]>, value: number) => makeCard(id, color, "number", value);

function fixture(variant: "classic" | "flip" | "mercy" = "classic", rules: Partial<GameRules> = {}): GameState {
  const state = createGame(players, variant, { ...noRules, ...rules }, () => 0.5, 10);
  state.currentPlayer = 0;
  state.discardPile = [number("top", "red", 5)];
  state.activeColor = "red";
  state.players[0].hand = [number("match", "red", 2)];
  state.players[1].hand = [number("other", "blue", 1)];
  state.players[2].hand = [number("other2", "green", 1)];
  return state;
}

test("plays a legal card and advances to the next active player", () => {
  const state = fixture();
  const next = playCard(state, "a", "match", { now: 20 });
  assert.equal(next.discardPile.at(-1)?.id, "match");
  assert.equal(next.currentPlayer, 1);
  assert.equal(next.status, "finished");
  assert.equal(next.winnerId, "a");
});

test("rejects a card that does not match color, number, or action", () => {
  const state = fixture();
  state.players[0].hand = [number("bad", "blue", 3)];
  assert.throws(() => playCard(state, "a", "bad"), /cannot be played/);
});

test("number-only winning prevents a special-card finish and draws one card", () => {
  const state = fixture("classic", { numberOnlyWin: true });
  state.players[0].hand = [makeCard("wild", null, "wild")];
  const next = playCard(state, "a", "wild", { chosenColor: "blue", now: 20 }, () => 0);
  assert.equal(next.status, "playing");
  assert.equal(next.winnerId, null);
  assert.equal(next.players[0].hand.length, 1);
});

test("recycles discard cards while preserving the active top card", () => {
  const state = fixture();
  state.players[0].hand = [number("draw", "yellow", 3)];
  state.drawPile = [];
  state.discardPile = [number("old", "green", 2), number("top", "red", 5)];
  const next = drawOne(state, "a", () => 0, 20);
  assert.equal(next.discardPile.length, 1);
  assert.equal(next.discardPile[0].id, "top");
  assert.equal(next.players[0].hand.length, 2);
});

test("seven swaps hands with another player when the house rule is enabled", () => {
  const state = fixture("classic", { sevenRule: true });
  state.players[0].hand = [number("seven", "red", 7), number("spare", "yellow", 1)];
  state.players[1].hand = [number("target", "blue", 1), number("target2", "green", 1)];
  const next = playCard(state, "a", "seven", { targetPlayerId: "b", now: 20 });
  assert.deepEqual(next.players[0].hand.map((card) => card.id), ["target", "target2"]);
  assert.deepEqual(next.players[1].hand.map((card) => card.id), ["spare"]);
});

test("UNO catch window is only opened when the player fails to announce UNO", () => {
  const state = fixture("classic", { catchPenalty: true });
  state.players[0].hand = [number("one", "red", 1), number("two", "yellow", 2)];
  const next = playCard(state, "a", "one", { now: 20 });
  assert.deepEqual(next.catchWindow, { playerId: "a", expiresAt: 4020 });
});

test("draw stacking only permits an equal or larger penalty", () => {
  const state = fixture("mercy", { drawStacking: true });
  state.pendingDraw = 6;
  state.players[0].hand = [makeCard("small", "red", "draw4"), makeCard("large", "blue", "draw10")];
  assert.equal(isPlayable(state, state.players[0].hand[0]), false);
  assert.equal(isPlayable(state, state.players[0].hand[1]), true);
});

test("draw stacking is disabled by default outside No Mercy", () => {
  const classic = createGame(players, "classic", {}, () => 0.5, 10);
  const mercy = createGame(players, "mercy", {}, () => 0.5, 10);
  assert.equal(classic.rules.drawStacking, false);
  assert.equal(mercy.rules.drawStacking, true);
});

test("Wild Draw Color makes the next player draw through the chosen color", () => {
  const state = fixture("mercy", { drawStacking: true });
  state.players[0].hand = [makeCard("wild-color", null, "wildDrawColor"), number("spare", "yellow", 1)];
  state.drawPile = [number("match-color", "blue", 1), number("miss-color", "red", 2)];
  const chosen = playCard(state, "a", "wild-color", { chosenColor: "blue", now: 20 });
  assert.equal(chosen.pendingDrawColor, "blue");
  const resolved = drawOne(chosen, "b", () => 0, 30);
  assert.equal(resolved.pendingDrawColor, null);
  assert.equal(resolved.players[1].hand.length, 3);
  assert.equal(resolved.currentPlayer, 2);
});

test("Wild Draw Four is illegal when the player still holds the active color", () => {
  const state = fixture();
  state.players[0].hand = [makeCard("wild-four", null, "wildDraw4"), number("same-color", "red", 8)];
  assert.equal(isPlayable(state, state.players[0].hand[0]), false);
});
