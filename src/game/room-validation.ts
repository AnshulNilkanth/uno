import { DEFAULT_RULES, type GameRules, type GameState, type PlayOptions, type Variant } from "./types";
import type { GameAction, PublicGameState } from "../net/protocol";

const VALID_VARIANTS: Variant[] = ["classic", "flip", "mercy"];
const VALID_COLORS = ["red", "yellow", "green", "blue", "pink", "teal", "orange", "purple"];

export function parseVariant(value: unknown): Variant | null {
  return typeof value === "string" && VALID_VARIANTS.includes(value as Variant)
    ? value as Variant
    : null;
}

export function parseGameRules(value: unknown): GameRules | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const rules = {} as GameRules;
  for (const key of Object.keys(DEFAULT_RULES) as Array<keyof GameRules>) {
    if (typeof input[key] !== "boolean") return null;
    rules[key] = input[key];
  }
  return rules;
}

export function parseGameAction(value: unknown): GameAction | null {
  if (!value || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  if (input.type === "draw" || input.type === "pass" || input.type === "catch" || input.type === "timeout") {
    return { type: input.type };
  }
  if (input.type !== "play" || typeof input.cardId !== "string" || input.cardId.length > 100) return null;
  if (!input.options || typeof input.options !== "object") return null;

  const options = input.options as Record<string, unknown>;
  if (options.chosenColor !== undefined && !VALID_COLORS.includes(String(options.chosenColor))) return null;
  if (
    options.targetPlayerId !== undefined &&
    (typeof options.targetPlayerId !== "string" || options.targetPlayerId.length > 100)
  ) return null;
  if (options.callUno !== undefined && typeof options.callUno !== "boolean") return null;
  if (
    options.additionalCardIds !== undefined &&
    (!Array.isArray(options.additionalCardIds) ||
      options.additionalCardIds.length > 10 ||
      options.additionalCardIds.some((id) => typeof id !== "string" || id.length > 100))
  ) return null;

  const playOptions: PlayOptions = {
    ...(options.chosenColor ? { chosenColor: options.chosenColor as PlayOptions["chosenColor"] } : {}),
    ...(typeof options.targetPlayerId === "string" ? { targetPlayerId: options.targetPlayerId } : {}),
    ...(Array.isArray(options.additionalCardIds) ? { additionalCardIds: options.additionalCardIds as string[] } : {}),
    ...(typeof options.callUno === "boolean" ? { callUno: options.callUno } : {}),
  };
  return { type: "play", cardId: input.cardId, options: playOptions };
}

export function createPublicGameState(state: GameState, viewerId: string, matchId: string): PublicGameState {
  return {
    ...state,
    players: state.players.map((player) => ({
      ...player,
      handCount: player.hand.length,
      hand: player.id === viewerId ? player.hand : [],
    })),
    drawPile: [],
    drawPileCount: state.drawPile.length,
    drawnCardId: state.players[state.currentPlayer]?.id === viewerId ? state.drawnCardId : null,
    matchId,
  };
}
