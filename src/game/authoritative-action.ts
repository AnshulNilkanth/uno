import { catchUno, drawOne, passTurn, playCard, recordTimeout } from "./engine";
import { parseGameAction } from "./room-validation";
import type { GameState } from "./types";

const TURN_TIMEOUT_MS = 30_000;

export function applyHostAction(
  state: GameState,
  actorId: string,
  input: unknown,
  hostId: string,
  now = Date.now(),
): GameState {
  const action = parseGameAction(input);
  if (!action || state.status !== "playing") throw new Error("That move is invalid or the game has ended.");

  if (action.type === "timeout") {
    if (actorId !== hostId || !state.rules.timerEnabled || now < state.turnStartedAt + TURN_TIMEOUT_MS) {
      throw new Error("That timeout is not valid.");
    }
    return recordTimeout(state, now);
  }

  if (action.type !== "catch" && state.players[state.currentPlayer]?.id !== actorId) {
    throw new Error("It is not your turn.");
  }

  switch (action.type) {
    case "play":
      return playCard(state, actorId, action.cardId, action.options);
    case "draw":
      return drawOne(state, actorId);
    case "pass":
      return passTurn(state, actorId);
    case "catch":
      return catchUno(state, actorId, Math.random, now);
  }
}
