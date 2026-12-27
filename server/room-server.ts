import { randomBytes, randomInt, randomUUID } from "node:crypto";
import os from "node:os";
import { Server, type Socket } from "socket.io";
import {
  catchUno,
  createGame,
  drawOne,
  passTurn,
  playCard,
  recordTimeout,
} from "../src/game/engine";
import { DEFAULT_RULES, type Color, type GameRules, type GameState, type PlayOptions, type Variant } from "../src/game/types";
import type {
  ClientToServerEvents,
  GameAction,
  PublicGameState,
  RoomAck,
  RoomCredentials,
  RoomMode,
  RoomSnapshot,
  ServerToClientEvents,
} from "../src/net/protocol";
import { RoomStoreError, type RoomRecord, type RoomSeat, type RoomStore } from "./room-store";

type RoomIo = Server<ClientToServerEvents, ServerToClientEvents>;
type RoomSocket = Socket<ClientToServerEvents, ServerToClientEvents>;

const TURN_TIMEOUT_MS = 30_000;
const ROOM_CODE_PATTERN = /^\d{4}$/;
const VALID_VARIANTS: Variant[] = ["classic", "flip", "mercy"];

export interface RoomServerOptions {
  target: "local" | "vercel";
  appPort?: string;
  lanAddress?: string;
}

interface CreateRoomInput {
  mode: RoomMode;
  playerId: string;
  name: string;
  variant: Variant;
  rules: GameRules;
}

class RequestError extends Error {}

function fail(message: string): never {
  throw new RequestError(message);
}

function validateRules(value: unknown): GameRules {
  if (!value || typeof value !== "object") return fail("The selected game settings are invalid.");
  const rules = value as Record<string, unknown>;
  const normalized = {} as GameRules;
  for (const key of Object.keys(DEFAULT_RULES) as Array<keyof GameRules>) {
    if (typeof rules[key] !== "boolean") return fail("The selected game settings are invalid.");
    normalized[key] = rules[key];
  }
  return normalized;
}

function validateCreateInput(value: unknown): CreateRoomInput {
  if (!value || typeof value !== "object") return fail("The room settings are invalid.");
  const input = value as Record<string, unknown>;
  if (input.mode !== "lan" && input.mode !== "online") return fail("Choose LAN or online play.");
  if (typeof input.playerId !== "string" || !input.playerId || input.playerId.length > 100) {
    return fail("A valid guest profile is required.");
  }
  if (typeof input.name !== "string" || !input.name.trim()) {
    return fail("Enter a display name before creating a room.");
  }
  if (typeof input.variant !== "string" || !VALID_VARIANTS.includes(input.variant as Variant)) {
    return fail("Choose a supported game variant.");
  }
  return {
    mode: input.mode,
    playerId: input.playerId,
    name: input.name.trim().slice(0, 18),
    variant: input.variant as Variant,
    rules: validateRules(input.rules),
  };
}

function validateJoinInput(value: unknown): { mode: RoomMode; code: string; playerId: string; name: string } {
  if (!value || typeof value !== "object") return fail("The room invitation is invalid.");
  const input = value as Record<string, unknown>;
  if (input.mode !== "lan" && input.mode !== "online") return fail("Choose LAN or online play.");
  if (typeof input.code !== "string" || !ROOM_CODE_PATTERN.test(input.code)) {
    return fail("Room codes have four digits.");
  }
  if (typeof input.playerId !== "string" || !input.playerId || input.playerId.length > 100) {
    return fail("A valid guest profile is required.");
  }
  if (typeof input.name !== "string" || !input.name.trim()) return fail("Enter a display name before joining.");
  return { mode: input.mode, code: input.code, playerId: input.playerId, name: input.name.trim().slice(0, 18) };
}

function validateCredentials(value: unknown): RoomCredentials {
  if (!value || typeof value !== "object") return fail("The saved room session is invalid.");
  const input = value as Record<string, unknown>;
  if (
    typeof input.code !== "string" ||
    !ROOM_CODE_PATTERN.test(input.code) ||
    typeof input.token !== "string" ||
    !/^[a-f0-9]{64}$/i.test(input.token) ||
    (input.mode !== "lan" && input.mode !== "online")
  ) {
    return fail("The saved room session is invalid.");
  }
  return { code: input.code, token: input.token, mode: input.mode };
}

function validateGameAction(value: unknown): GameAction {
  if (!value || typeof value !== "object") return fail("That move is invalid.");
  const action = value as Record<string, unknown>;
  if (action.type === "draw" || action.type === "pass" || action.type === "catch") return { type: action.type };
  if (action.type !== "play") return fail("That move is invalid.");
  if (typeof action.cardId !== "string" || action.cardId.length > 100) return fail("Choose a valid card.");
  if (!action.options || typeof action.options !== "object") return fail("The card options are invalid.");

  const options = action.options as Record<string, unknown>;
  if (options.chosenColor !== undefined && !["red", "yellow", "green", "blue", "pink", "teal", "orange", "purple"].includes(String(options.chosenColor))) {
    return fail("Choose a valid color.");
  }
  if (options.targetPlayerId !== undefined && (typeof options.targetPlayerId !== "string" || options.targetPlayerId.length > 100)) {
    return fail("Choose a valid target player.");
  }
  if (options.callUno !== undefined && typeof options.callUno !== "boolean") return fail("The UNO call option is invalid.");
  if (
    options.additionalCardIds !== undefined &&
    (!Array.isArray(options.additionalCardIds) ||
      options.additionalCardIds.length > 10 ||
      options.additionalCardIds.some((id) => typeof id !== "string" || id.length > 100))
  ) {
    return fail("Choose valid matching cards to play together.");
  }

  return {
    type: "play",
    cardId: action.cardId,
    options: {
      ...(options.chosenColor ? { chosenColor: options.chosenColor as Color } : {}),
      ...(typeof options.targetPlayerId === "string" ? { targetPlayerId: options.targetPlayerId } : {}),
      ...(Array.isArray(options.additionalCardIds) ? { additionalCardIds: options.additionalCardIds as string[] } : {}),
      ...(typeof options.callUno === "boolean" ? { callUno: options.callUno } : {}),
    } satisfies PlayOptions,
  };
}

function makeRoomCode(): string {
  return String(randomInt(0, 10_000)).padStart(4, "0");
}

function createSeat(playerId: string, name: string, socketId: string): RoomSeat {
  return {
    id: playerId,
    name: name.trim().slice(0, 18),
    token: randomBytes(32).toString("hex"),
    socketId,
    joinedAt: Date.now(),
  };
}

function roomSnapshot(room: RoomRecord, options: RoomServerOptions): RoomSnapshot {
  const localAddress = options.lanAddress ??
    Object.values(os.networkInterfaces()).flatMap((items) => items ?? [])
      .find((item) => item.family === "IPv4" && !item.internal)?.address;
  const appPort = options.appPort ?? "5173";
  return {
    code: room.code,
    mode: room.mode,
    serverAddress: options.target === "local" && room.mode === "lan" && localAddress
      ? `http://${localAddress}:${appPort}`
      : "",
    hostId: room.hostId,
    variant: room.variant,
    rules: { ...room.rules },
    players: room.seats.map(({ id, name, socketId }) => ({ id, name, connected: socketId !== null })),
    status: room.status,
  };
}

function publicGameState(room: RoomRecord, viewerId: string): PublicGameState {
  if (!room.game) throw new RequestError("The game has not started yet.");
  const state = room.game;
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
    matchId: room.matchId,
  };
}

function emitRoom(io: RoomIo, room: RoomRecord, options: RoomServerOptions): void {
  io.to(room.code).emit("room:snapshot", roomSnapshot(room, options));
}

function emitGame(io: RoomIo, room: RoomRecord): void {
  for (const seat of room.seats) {
    if (seat.socketId) io.to(seat.socketId).emit("game:snapshot", publicGameState(room, seat.id));
  }
}

function ensureHost(room: RoomRecord): void {
  if (room.seats.some((seat) => seat.id === room.hostId && seat.socketId)) return;
  room.hostId = room.seats
    .filter((seat) => seat.socketId !== null)
    .sort((left, right) => left.joinedAt - right.joinedAt)[0]?.id ?? room.hostId;
}

function clientKey(socket: RoomSocket): string {
  const forwardedFor = socket.handshake.headers["x-forwarded-for"];
  if (typeof forwardedFor === "string" && forwardedFor.trim()) return forwardedFor.split(",")[0].trim();
  return socket.handshake.address || "unknown";
}

function getSeat(room: RoomRecord, socket: RoomSocket): RoomSeat {
  const playerId = socket.data.playerId;
  if (!socket.data.roomCode || socket.data.roomCode !== room.code || !playerId) {
    return fail("Join a room before taking this action.");
  }
  const seat = room.seats.find((candidate) => candidate.id === playerId && candidate.socketId === socket.id);
  if (!seat) return fail("Your room session is no longer active. Rejoin the room.");
  return seat;
}

function engineAction(operation: () => GameState): GameState {
  try {
    return operation();
  } catch (error) {
    if (error instanceof Error) throw new RequestError(error.message);
    throw error;
  }
}

function setGame(room: RoomRecord, game: GameState): void {
  room.game = game;
  if (game.status === "finished") room.status = "finished";
}

function advanceTimedOutTurn(room: RoomRecord): boolean {
  if (
    !room.game ||
    room.status !== "playing" ||
    !room.game.rules.timerEnabled ||
    Date.now() - room.game.turnStartedAt < TURN_TIMEOUT_MS
  ) return false;

  setGame(room, recordTimeout(room.game));
  return true;
}

function respond<T>(ack: (result: RoomAck<T>) => void, operation: () => Promise<T>): void {
  void (async () => {
    let result: RoomAck<T>;
    try {
      result = { ok: true, data: await operation() };
    } catch (error) {
      if (error instanceof RequestError || error instanceof RoomStoreError) {
        result = { ok: false, error: error.message };
      } else {
        console.error("Unexpected multiplayer request failure.", error);
        result = { ok: false, error: "The request could not be completed. Please try again." };
      }
    }
    if (typeof ack === "function") ack(result);
  })().catch((error: unknown) => console.error("Could not send multiplayer acknowledgement.", error));
}

export function registerRoomHandlers(io: RoomIo, store: RoomStore, options: RoomServerOptions): void {
  io.on("connection", (socket) => {
    socket.on("room:create", (rawInput, ack) => respond(ack, async () => {
      if (socket.data.roomCode) return fail("Leave your current room before creating another.");
      const input = validateCreateInput(rawInput);
      if (options.target === "vercel" && input.mode !== "online") {
        return fail("LAN rooms are only available when running the game server on your local network.");
      }
      const allowed = await store.rateLimit(`create:${clientKey(socket)}`, 5, 60_000);
      if (!allowed) return fail("Too many room creation attempts. Wait a minute and try again.");

      for (let attempt = 0; attempt < 100; attempt += 1) {
        const code = makeRoomCode();
        const room: RoomRecord = {
          code,
          mode: input.mode,
          hostId: input.playerId,
          variant: input.variant,
          rules: input.rules,
          seats: [createSeat(input.playerId, input.name, socket.id)],
          status: "waiting",
          game: null,
          matchId: randomUUID(),
        };
        if (!await store.create(room)) continue;

        await socket.join(code);
        socket.data.roomCode = code;
        socket.data.playerId = input.playerId;
        emitRoom(io, room, options);
        const seat = room.seats[0];
        return { room: roomSnapshot(room, options), credentials: { code, token: seat.token, mode: room.mode } };
      }
      return fail("All four-digit room codes are in use. Try again later.");
    }));

    socket.on("room:join", (rawInput, ack) => respond(ack, async () => {
      const input = validateJoinInput(rawInput);
      if (options.target === "vercel" && input.mode !== "online") {
        return fail("LAN rooms are only available when running the game server on your local network.");
      }
      const allowed = await store.rateLimit(`join:${clientKey(socket)}`, 20, 60_000);
      if (!allowed) return fail("Too many room join attempts. Wait a minute and try again.");

      let joined = false;
      try {
        return await store.transact(input.code, async (room) => {
          if (room.mode !== input.mode) return fail("Choose the same play mode as the host.");
          if (room.status !== "waiting") return fail("This match has already started.");
          if (room.seats.some((seat) => seat.id === input.playerId)) {
            return fail("This profile is already in the room. Reconnect from the original device instead.");
          }
          const limit = room.variant === "classic" ? 10 : 6;
          if (room.seats.length >= limit) return fail("This room is full.");

          const seat = createSeat(input.playerId, input.name, socket.id);
          room.seats.push(seat);
          await socket.join(room.code);
          joined = true;
          socket.data.roomCode = room.code;
          socket.data.playerId = seat.id;
          return {
            value: { room: roomSnapshot(room, options), credentials: { code: room.code, token: seat.token, mode: room.mode } },
            afterCommit: () => emitRoom(io, room, options),
          };
        });
      } catch (error) {
        if (joined) {
          await socket.leave(input.code);
          delete socket.data.roomCode;
          delete socket.data.playerId;
        }
        throw error;
      }
    }));

    socket.on("room:rejoin", (rawInput, ack) => respond(ack, async () => {
      const credentials = validateCredentials(rawInput);
      if (options.target === "vercel" && credentials.mode !== "online") {
        return fail("LAN rooms are only available when running the game server on your local network.");
      }

      let joined = false;
      try {
        return await store.transact(credentials.code, async (room) => {
          if (room.mode !== credentials.mode) return fail("This saved room session uses a different play mode.");
          const seat = room.seats.find((candidate) => candidate.token === credentials.token);
          if (!seat) return fail("Your seat could not be restored. Ask the host for a new room invitation.");
          const previousSocketId = seat.socketId;
          seat.socketId = socket.id;
          ensureHost(room);
          await socket.join(room.code);
          joined = true;
          socket.data.roomCode = room.code;
          socket.data.playerId = seat.id;

          const timedOut = advanceTimedOutTurn(room);
          return {
            value: { room: roomSnapshot(room, options) },
            afterCommit: () => {
              if (previousSocketId && previousSocketId !== socket.id) {
                io.in(previousSocketId).disconnectSockets(true);
              }
              emitRoom(io, room, options);
              if (room.game) {
                io.to(socket.id).emit("game:snapshot", publicGameState(room, seat.id));
              }
              if (timedOut) emitGame(io, room);
            },
          };
        });
      } catch (error) {
        if (joined) {
          await socket.leave(credentials.code);
          delete socket.data.roomCode;
          delete socket.data.playerId;
        }
        throw error;
      }
    }));

    socket.on("room:heartbeat", () => {
      const code = socket.data.roomCode;
      if (!code) return;
      void store.transact(code, async (room) => {
        getSeat(room, socket);
        const timedOut = advanceTimedOutTurn(room);
        return {
          value: undefined,
          afterCommit: () => {
            if (timedOut) {
              emitGame(io, room);
              if (room.status === "finished") emitRoom(io, room, options);
            }
          },
        };
      }).catch((error: unknown) => console.error("Room heartbeat failed.", error));
    });

    socket.on("room:update", (input, ack) => respond(ack, async () => {
      const code = socket.data.roomCode;
      if (!code) return fail("Join a room before changing settings.");
      return store.transact(code, async (room) => {
        const seat = getSeat(room, socket);
        if (room.hostId !== seat.id) return fail("Only the host can change room settings.");
        if (!input || typeof input !== "object") return fail("The selected game settings are invalid.");
        const update = input as { variant?: unknown; rules?: unknown };
        if (typeof update?.variant !== "string" || !VALID_VARIANTS.includes(update.variant as Variant)) {
          return fail("Choose a supported game variant.");
        }
        const rules = validateRules(update.rules);
        const limit = update.variant === "classic" ? 10 : 6;
        if (room.seats.length > limit) return fail(`This variant supports up to ${limit} players.`);
        if (room.status !== "waiting") return fail("Game settings are locked after the match starts.");
        room.variant = update.variant as Variant;
        room.rules = rules;
        return {
          value: roomSnapshot(room, options),
          afterCommit: () => emitRoom(io, room, options),
        };
      });
    }));

    socket.on("room:start", (ack) => respond(ack, async () => {
      const code = socket.data.roomCode;
      if (!code) return fail("Join a room before starting the match.");
      return store.transact(code, async (room) => {
        const seat = getSeat(room, socket);
        if (room.hostId !== seat.id) return fail("Only the host can start the match.");
        if (room.status !== "waiting") return fail("This match has already started.");
        room.seats = room.seats.filter((candidate) => candidate.socketId !== null);
        if (room.seats.length < 2) return fail("At least two connected players are required.");
        room.game = createGame(room.seats.map(({ id, name }) => ({ id, name })), room.variant, room.rules);
        room.status = "playing";
        room.matchId = randomUUID();
        return {
          value: publicGameState(room, seat.id),
          afterCommit: () => {
            emitRoom(io, room, options);
            emitGame(io, room);
          },
        };
      });
    }));

    socket.on("room:restart", (ack) => respond(ack, async () => {
      const code = socket.data.roomCode;
      if (!code) return fail("Join a room before starting a rematch.");
      return store.transact(code, async (room) => {
        const seat = getSeat(room, socket);
        if (room.hostId !== seat.id) return fail("Only the host can start a rematch.");
        if (room.status !== "finished") return fail("Finish the current match before starting a rematch.");
        room.seats = room.seats.filter((candidate) => candidate.socketId !== null);
        if (room.seats.length < 2) return fail("At least two connected players are required for a rematch.");
        room.game = createGame(room.seats.map(({ id, name }) => ({ id, name })), room.variant, room.rules);
        room.status = "playing";
        room.matchId = randomUUID();
        return {
          value: publicGameState(room, seat.id),
          afterCommit: () => {
            emitRoom(io, room, options);
            emitGame(io, room);
          },
        };
      });
    }));

    socket.on("room:remove", (input, ack) => respond(ack, async () => {
      const code = socket.data.roomCode;
      if (!code) return fail("Join a room before removing a player.");
      return store.transact(code, async (room) => {
        const seat = getSeat(room, socket);
        if (room.hostId !== seat.id) return fail("Only the host can remove a player.");
        if (room.status !== "waiting") return fail("Players cannot be removed after the match starts.");
        if (typeof input?.playerId !== "string") return fail("Choose a valid player.");
        if (input.playerId === seat.id) return fail("The host cannot remove themselves.");
        const index = room.seats.findIndex((candidate) => candidate.id === input.playerId);
        if (index < 0) return fail("That player is no longer in the room.");
        const [removed] = room.seats.splice(index, 1);
        return {
          value: roomSnapshot(room, options),
          afterCommit: () => {
            if (removed.socketId) {
              io.to(removed.socketId).emit("room:closed", "The host removed you from the room.");
              io.in(removed.socketId).disconnectSockets(true);
            }
            emitRoom(io, room, options);
          },
        };
      });
    }));

    socket.on("room:leave", (ack) => respond(ack, async () => {
      const code = socket.data.roomCode;
      if (!code) return fail("Join a room before leaving.");
      return store.transact(code, async (room) => {
        const seat = getSeat(room, socket);
        seat.socketId = null;
        if (room.status === "waiting") room.seats = room.seats.filter((candidate) => candidate.id !== seat.id);
        if (!room.seats.length) {
          return {
            value: null,
            delete: true,
            afterCommit: () => {
              io.to(room.code).emit("room:closed", "The host closed this empty room.");
            },
          };
        }
        ensureHost(room);
        return {
          value: null,
          afterCommit: async () => {
            emitRoom(io, room, options);
            await socket.leave(room.code);
            delete socket.data.roomCode;
            delete socket.data.playerId;
          },
        };
      });
    }));

    socket.on("game:action", (rawAction, ack) => respond(ack, async () => {
      const code = socket.data.roomCode;
      if (!code) return fail("Join a room before taking this action.");
      const action = validateGameAction(rawAction);
      return store.transact(code, async (room) => {
        const seat = getSeat(room, socket);
        if (!room.game || room.status !== "playing") return fail("This match is not active.");
        const state = room.game;
        if (action.type !== "catch" && state.players[state.currentPlayer]?.id !== seat.id) {
          return fail("Wait for your turn before playing.");
        }

        let next: GameState;
        switch (action.type) {
          case "play":
            next = engineAction(() => playCard(state, seat.id, action.cardId, action.options));
            break;
          case "draw":
            next = engineAction(() => drawOne(state, seat.id));
            break;
          case "pass":
            next = engineAction(() => passTurn(state, seat.id));
            break;
          case "catch":
            next = engineAction(() => catchUno(state, seat.id));
            break;
        }
        setGame(room, next);
        return {
          value: null,
          afterCommit: () => {
            emitGame(io, room);
            if (room.status === "finished") emitRoom(io, room, options);
          },
        };
      });
    }));

    socket.on("disconnect", () => {
      const code = socket.data.roomCode;
      const playerId = socket.data.playerId;
      if (!code || !playerId) return;
      void store.transact(code, async (room) => {
        const seat = room.seats.find((candidate) => candidate.id === playerId && candidate.socketId === socket.id);
        if (!seat) return { value: undefined };
        seat.socketId = null;
        ensureHost(room);
        return { value: undefined, afterCommit: () => emitRoom(io, room, options) };
      }).catch((error: unknown) => console.error("Room disconnect cleanup failed.", error));
    });
  });
}

export function findLanAddress(): string | undefined {
  return Object.values(os.networkInterfaces()).flatMap((items) => items ?? [])
    .find((item) => item.family === "IPv4" && !item.internal)?.address;
}

export function originIsAllowed(origin: string | undefined, allowedOrigins: string[], local: boolean): boolean {
  if (!origin) return local;
  if (allowedOrigins.includes(origin)) return true;
  if (!local) return false;

  try {
    const { hostname } = new URL(origin);
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname.endsWith(".local");
  } catch {
    return false;
  }
}
