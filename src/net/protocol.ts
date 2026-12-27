import type { Socket } from "socket.io-client";
import type { GameRules, GameState, PlayOptions, Variant } from "../game/types";

export type RoomMode = "lan" | "online";
export type RoomStatus = "waiting" | "playing" | "finished";

export interface RoomMember {
  id: string;
  name: string;
  connected: boolean;
}

export interface RoomSnapshot {
  code: string;
  mode: RoomMode;
  serverAddress: string;
  hostId: string;
  variant: Variant;
  rules: GameRules;
  players: RoomMember[];
  status: RoomStatus;
}

export interface PublicGameState extends Omit<GameState, "players" | "drawPile"> {
  players: Array<GameState["players"][number] & { handCount: number }>;
  drawPile: [];
  drawPileCount: number;
  matchId: string;
}

export interface RoomCredentials {
  code: string;
  token: string;
  mode: RoomMode;
  role?: "host" | "guest";
}

export type RoomAck<T> = { ok: true; data: T } | { ok: false; error: string };
export type GameAction =
  | { type: "play"; cardId: string; options: PlayOptions }
  | { type: "draw" }
  | { type: "pass" }
  | { type: "catch" }
  | { type: "timeout" };

export interface ClientToServerEvents {
  "room:create": (input: { mode: RoomMode; playerId: string; name: string; variant: Variant; rules: GameRules }, ack: (result: RoomAck<{ room: RoomSnapshot; credentials: RoomCredentials }>) => void) => void;
  "room:join": (input: { mode: RoomMode; code: string; playerId: string; name: string }, ack: (result: RoomAck<{ room: RoomSnapshot; credentials: RoomCredentials }>) => void) => void;
  "room:rejoin": (input: RoomCredentials, ack: (result: RoomAck<{ room: RoomSnapshot }>) => void) => void;
  "room:heartbeat": () => void;
  "room:update": (input: { variant: Variant; rules: GameRules }, ack: (result: RoomAck<RoomSnapshot>) => void) => void;
  "room:start": (ack: (result: RoomAck<PublicGameState>) => void) => void;
  "room:restart": (ack: (result: RoomAck<PublicGameState>) => void) => void;
  "room:remove": (input: { playerId: string }, ack: (result: RoomAck<RoomSnapshot>) => void) => void;
  "room:leave": (ack: (result: RoomAck<null>) => void) => void;
  "game:action": (input: GameAction, ack: (result: RoomAck<null>) => void) => void;
}

export interface ServerToClientEvents {
  "room:snapshot": (room: RoomSnapshot) => void;
  "game:snapshot": (game: PublicGameState) => void;
  "room:closed": (reason: string) => void;
  "room:error": (reason: string) => void;
}

export interface GameClient {
  readonly connected: boolean;
  on(event: "connect", listener: () => void): this;
  on(event: "connect_error", listener: (error: Error) => void): this;
  on(event: "disconnect", listener: (reason: string) => void): this;
  on<E extends keyof ServerToClientEvents>(event: E, listener: ServerToClientEvents[E]): this;
  emit<E extends keyof ClientToServerEvents>(event: E, ...args: Parameters<ClientToServerEvents[E]>): this;
  connect(): this;
  disconnect(): this;
}

export type GameSocket = Socket<ServerToClientEvents, ClientToServerEvents>;
