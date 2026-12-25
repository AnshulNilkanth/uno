import test from "node:test";
import assert from "node:assert/strict";
import { catchUno, createGame, drawOne, isPlayable, passTurn, playCard } from "./engine";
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

test("No Mercy can draw with a playable hand, then play or pass the drawn card", () => {
  const state = fixture("mercy");
  state.players[0].hand = [number("held", "red", 2)];
  state.drawPile = [number("playable", "red", 2), number("not-playable", "green", 3)];
  const next = drawOne(state, "a", () => 0, 20);
  assert.equal(next.players[0].hand.length, 3);
  assert.equal(next.drawPile.length, 0);
  assert.equal(next.drawnCardId, "playable");
  assert.equal(next.currentPlayer, 0);
  assert.equal(isPlayable(next, next.players[0].hand.at(-1)!), true);
  assert.equal(isPlayable(next, next.players[0].hand[0]), true);
  const playedHeldCard = playCard(next, "a", "held", { now: 25 });
  assert.equal(playedHeldCard.discardPile.at(-1)?.id, "held");
  assert.equal(playedHeldCard.players[0].hand.some((card) => card.id === "playable"), true);
  const passed = passTurn(next, "a", 30);
  assert.equal(passed.currentPlayer, 1);
  assert.equal(passed.drawnCardId, null);
});

test("after a Classic draw, any legal card in hand can be played", () => {
  const state = fixture();
  state.discardPile = [number("top", "blue", 5)];
  state.activeColor = "blue";
  state.players[0].hand = [number("held-blue", "blue", 2), number("not-playable", "red", 1)];
  state.drawPile = [number("drawn-card", "green", 3)];
  const drawn = drawOne(state, "a", () => 0, 20);
  assert.equal(drawn.drawnCardId, "drawn-card");
  assert.equal(isPlayable(drawn, drawn.players[0].hand[0]), true);
  assert.equal(isPlayable(drawn, drawn.players[0].hand[1]), false);
  assert.equal(isPlayable(drawn, drawn.players[0].hand[2]), false);
  const played = playCard(drawn, "a", "held-blue", { now: 25 });
  assert.equal(played.discardPile.at(-1)?.id, "held-blue");
  assert.equal(played.players[0].hand.some((card) => card.id === "drawn-card"), true);
});

test("other variants still draw only one card", () => {
  const state = fixture();
  state.players[0].hand = [number("held", "blue", 1)];
  state.drawPile = [number("next", "green", 3), number("first", "yellow", 2)];
  const next = drawOne(state, "a", () => 0, 20);
  assert.equal(next.players[0].hand.length, 2);
  assert.equal(next.drawPile.length, 1);
  assert.equal(next.drawnCardId, "first");
});

test("same-color, same-number cards can be played together", () => {
  const state = fixture();
  state.players[0].hand = [number("pair-one", "red", 5), number("pair-two", "red", 5), number("spare", "blue", 1)];
  const next = playCard(state, "a", "pair-one", { additionalCardIds: ["pair-two"] });
  assert.deepEqual(next.discardPile.slice(-2).map((card) => card.id), ["pair-one", "pair-two"]);
  assert.deepEqual(next.players[0].hand.map((card) => card.id), ["spare"]);
  assert.equal(next.currentPlayer, 1);
  const invalidGroup = fixture();
  invalidGroup.players[0].hand = [number("pair-one", "red", 5), number("wrong-color", "blue", 5)];
  assert.throws(() => playCard(invalidGroup, "a", "pair-one", { additionalCardIds: ["wrong-color"] }), /same color and number/);
});

test("Classic stacks +4 on +2, then the next player draws the total and is skipped", () => {
  const state = createGame([{ id: "a", name: "A" }, { id: "b", name: "B" }], "classic", noRules, () => 0.5, 10);
  state.discardPile = [number("top", "red", 5)];
  state.activeColor = "red";
  state.pendingDraw = 2;
  state.pendingDrawStackValue = 2;
  state.players[0].hand = [makeCard("wild-four", null, "wildDraw4"), number("spare", "yellow", 1)];
  state.players[1].hand = [number("other", "blue", 1)];
  const stacked = playCard(state, "a", "wild-four", { chosenColor: "blue" });
  assert.equal(stacked.pendingDraw, 6);
  assert.equal(stacked.currentPlayer, 1);
  const resolved = drawOne(stacked, "b", () => 0, 30);
  assert.equal(resolved.players[1].hand.length, 7);
  assert.equal(resolved.pendingDraw, 0);
  assert.equal(resolved.currentPlayer, 0);
});

test("No Mercy allows escalating +2, +2, +4, +6, +10 stacks", () => {
  const stackers = Array.from({ length: 5 }, (_, index) => ({ id: `p${index}`, name: `P${index}` }));
  const state = createGame(stackers, "mercy", noRules, () => 0.5, 10);
  state.currentPlayer = 0;
  state.discardPile = [number("top", "red", 5)];
  state.activeColor = "red";
  state.players[0].hand = [makeCard("two-one", "red", "draw2"), number("spare-one", "blue", 1)];
  state.players[1].hand = [makeCard("two-two", "blue", "draw2"), number("spare-two", "green", 1)];
  state.players[2].hand = [makeCard("four", "green", "draw4"), number("spare-three", "yellow", 1)];
  state.players[3].hand = [makeCard("six", "yellow", "draw6"), number("spare-four", "red", 1)];
  state.players[4].hand = [makeCard("ten", "blue", "draw10"), number("spare-five", "red", 1)];
  let stacked = playCard(state, "p0", "two-one");
  assert.equal(stacked.pendingDraw, 2);
  stacked = playCard(stacked, "p1", "two-two");
  assert.equal(stacked.pendingDraw, 4);
  stacked = playCard(stacked, "p2", "four");
  assert.equal(stacked.pendingDraw, 8);
  stacked = playCard(stacked, "p3", "six");
  assert.equal(stacked.pendingDraw, 14);
  stacked = playCard(stacked, "p4", "ten");
  assert.equal(stacked.pendingDraw, 24);
  assert.equal(stacked.currentPlayer, 0);
});

test("two-player Skip and Reverse keep the turn; Draw Four returns it after the penalty", () => {
  const makeTwoPlayerGame = (hand: Card[]) => {
    const state = createGame([{ id: "a", name: "A" }, { id: "b", name: "B" }], "classic", noRules, () => 0.5, 10);
    state.discardPile = [number("top", "red", 5)];
    state.activeColor = "red";
    state.players[0].hand = hand;
    state.players[1].hand = [number("other", "blue", 3), number("other-spare", "yellow", 4)];
    return state;
  };
  const skipped = playCard(makeTwoPlayerGame([makeCard("skip", "red", "skip"), number("spare", "blue", 1)]), "a", "skip");
  assert.equal(skipped.currentPlayer, 0);

  const reversed = playCard(makeTwoPlayerGame([makeCard("reverse", "red", "reverse"), number("spare", "blue", 1)]), "a", "reverse");
  assert.equal(reversed.direction, -1);
  assert.equal(reversed.currentPlayer, 0);

  const drawFour = playCard(
    makeTwoPlayerGame([makeCard("draw-four", null, "wildDraw4"), number("spare", "yellow", 1)]),
    "a",
    "draw-four",
    { chosenColor: "blue", now: 20 },
  );
  assert.equal(drawFour.currentPlayer, 1);
  assert.equal(drawFour.pendingDraw, 4);
  const resolved = drawOne(drawFour, "b", () => 0, 30);
  assert.equal(resolved.players[1].hand.length, 6);
  assert.equal(resolved.currentPlayer, 0);
  assert.equal(resolved.pendingDraw, 0);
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

test("any other active player can catch UNO and make the player draw seven", () => {
  const state = fixture("classic", { catchPenalty: true });
  state.players[0].hand = [number("last-card", "red", 1)];
  state.catchWindow = { playerId: "a", expiresAt: 100 };
  const caught = catchUno(state, "c", () => 0, 50);
  assert.equal(caught.players[0].hand.length, 8);
  assert.equal(caught.catchWindow, null);
});

test("draw stacking only permits an equal or larger penalty", () => {
  const state = fixture("mercy", { drawStacking: true });
  state.pendingDraw = 6;
  state.players[0].hand = [makeCard("small", "red", "draw4"), makeCard("large", "blue", "draw10")];
  assert.equal(isPlayable(state, state.players[0].hand[0]), false);
  assert.equal(isPlayable(state, state.players[0].hand[1]), true);
});

test("draw stacking is enabled by default for Classic and No Mercy, but not Flip", () => {
  const classic = createGame(players, "classic", {}, () => 0.5, 10);
  const flip = createGame(players, "flip", {}, () => 0.5, 10);
  const mercy = createGame(players, "mercy", {}, () => 0.5, 10);
  assert.equal(classic.rules.drawStacking, true);
  assert.equal(flip.rules.drawStacking, false);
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
