export type Variant = "classic" | "flip" | "mercy";
export type Color = "red" | "yellow" | "green" | "blue" | "pink" | "teal" | "orange" | "purple";
export type CardKind =
  | "number"
  | "skip"
  | "reverse"
  | "draw2"
  | "draw4"
  | "draw5"
  | "draw6"
  | "draw10"
  | "wild"
  | "wildDraw4"
  | "wildDrawColor"
  | "flip"
  | "skipAll"
  | "discardAll";

export interface CardFace {
  color: Color | null;
  kind: CardKind;
  value?: number;
}

export interface Card {
  id: string;
  light: CardFace;
  dark?: CardFace;
}

export interface Player {
  id: string;
  name: string;
  hand: Card[];
  handCount?: number;
  active: boolean;
  timeouts: number;
}

export interface GameRules {
  numberOnlyWin: boolean;
  zeroRule: boolean;
  sevenRule: boolean;
  catchPenalty: boolean;
  timeoutEnabled: boolean;
  timeoutChances: boolean;
  timerEnabled: boolean;
  noMercyElimination: boolean;
  drawStacking: boolean;
}

export interface CatchWindow {
  playerId: string;
  expiresAt: number;
}

export interface GameState {
  variant: Variant;
  players: Player[];
  drawPile: Card[];
  drawPileCount?: number;
  discardPile: Card[];
  currentPlayer: number;
  direction: 1 | -1;
  activeColor: Color;
  activeSide: "light" | "dark";
  pendingDraw: number;
  pendingDrawStackValue: number;
  pendingDrawColor: Color | null;
  drawnCardId: string | null;
  catchWindow: CatchWindow | null;
  rules: GameRules;
  status: "playing" | "finished";
  winnerId: string | null;
  message: string;
  turnStartedAt: number;
  cardsDrawn: number;
  matchId?: string;
}

export interface PlayOptions {
  chosenColor?: Color;
  targetPlayerId?: string;
  additionalCardIds?: string[];
  callUno?: boolean;
  now?: number;
}

export const DEFAULT_RULES: GameRules = {
  numberOnlyWin: true,
  zeroRule: false,
  sevenRule: false,
  catchPenalty: true,
  timeoutEnabled: true,
  timeoutChances: true,
  timerEnabled: true,
  noMercyElimination: true,
  drawStacking: true,
};
