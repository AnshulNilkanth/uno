import { randomBytes, randomInt, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { Server, type Socket } from "socket.io";
import { catchUno, createGame, drawOne, passTurn, playCard, recordTimeout } from "../src/game/engine";
import { DEFAULT_RULES, type GameRules, type GameState, type Variant } from "../src/game/types";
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

interface Seat {
  id: string;
  name: string;
  token: string;
  socketId: string | null;
  joinedAt: number;
}

interface Room {
  code: string;
  mode: RoomMode;
  hostId: string;
  variant: Variant;
  rules: GameRules;
  seats: Seat[];
  status: "waiting" | "playing" | "finished";
  game: GameState | null;
  matchId: string;
  turnTimer: ReturnType<typeof setTimeout> | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
}

const app = express();
const httpServer = createServer(app);
const allowedOrigins = process.env.CORS_ORIGIN?.split(",").map((origin) => origin.trim());
const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
  ...(allowedOrigins?.length ? { cors: { origin: allowedOrigins } } : {}),
});
const rooms = new Map<string, Room>();
const port = Number(process.env.PORT ?? 3001);
const isProduction = process.env.NODE_ENV === "production";
const root = path.dirname(fileURLToPath(import.meta.url));

app.get("/health", (_request, response) => response.json({ status: "ok", rooms: rooms.size }));

if (isProduction) {
  const distPath = path.resolve(root, "..", "dist");
  app.use(express.static(distPath));
  app.get("*", (_request, response) => response.sendFile(path.join(distPath, "index.html")));
}

function response<T>(ack: (result: RoomAck<T>) => void, operation: () => T): void {
  try {
    ack({ ok: true, data: operation() });
  } catch (error) {
    ack({ ok: false, error: error instanceof Error ? error.message : "The request could not be completed." });
  }
}

function findRoom(code: string): Room {
  const room = rooms.get(code);
  if (!room) throw new Error("That room code was not found. Check the code and try again.");
  return room;
}

function makeRoomCode(): string {
  for (let attempt = 0; attempt < 10000; attempt += 1) {
    const code = String(randomInt(0, 10000)).padStart(4, "0");
    if (!rooms.has(code)) return code;
  }
  throw new Error("All four-digit room codes are in use. Try again later.");
}

function roomSnapshot(room: Room): RoomSnapshot {
  const interfaces = Object.values(os.networkInterfaces()).flatMap((items) => items ?? []);
  const lanAddress = interfaces.find((item) => item.family === "IPv4" && !item.internal)?.address;
  const appPort = process.env.APP_PORT ?? (isProduction ? String(port) : "5173");
  return {
    code: room.code,
    mode: room.mode,
    serverAddress: room.mode === "lan" && lanAddress ? `http://${lanAddress}:${appPort}` : "",
    hostId: room.hostId,
    variant: room.variant,
    rules: { ...room.rules },
    players: room.seats.map(({ id, name, socketId }) => ({ id, name, connected: socketId !== null })),
    status: room.status,
  };
}

function publicGameState(room: Room, viewerId: string): PublicGameState {
  if (!room.game) throw new Error("The game has not started yet.");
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

function emitRoom(room: Room): void {
  const snapshot = roomSnapshot(room);
  for (const seat of room.seats) {
    if (seat.socketId) io.to(seat.socketId).emit("room:snapshot", snapshot);
  }
}

function emitGame(room: Room): void {
  for (const seat of room.seats) {
    if (seat.socketId) io.to(seat.socketId).emit("game:snapshot", publicGameState(room, seat.id));
  }
}

function seatForSocket(socket: Socket<ClientToServerEvents, ServerToClientEvents>): { room: Room; seat: Seat } {
  for (const room of rooms.values()) {
    const seat = room.seats.find((candidate) => candidate.socketId === socket.id);
    if (seat) return { room, seat };
  }
  throw new Error("Join a room before taking this action.");
}

function cancelRoomTimer(room: Room): void {
  if (room.turnTimer) clearTimeout(room.turnTimer);
  room.turnTimer = null;
}

function scheduleTurnTimeout(room: Room): void {
  cancelRoomTimer(room);
  if (!room.game || room.game.status !== "playing" || !room.game.rules.timerEnabled) return;
  const expiresAt = room.game.turnStartedAt + 30_000;
  room.turnTimer = setTimeout(() => {
    if (!room.game || room.game.status !== "playing") return;
    room.game = recordTimeout(room.game);
    if (room.game.status === "finished") room.status = "finished";
    emitGame(room);
    scheduleTurnTimeout(room);
  }, Math.max(0, expiresAt - Date.now()));
}

function establishSeat(room: Room, playerId: string, name: string, socket: Socket<ClientToServerEvents, ServerToClientEvents>): Seat {
  if (!playerId || playerId.length > 100) throw new Error("A valid player profile is required.");
  const cleanName = name.trim().slice(0, 18);
  if (!cleanName) throw new Error("Enter a display name before joining.");
  const duplicate = room.seats.find((seat) => seat.id === playerId);
  if (duplicate) throw new Error("This profile is already in the room. Reconnect from the original device instead.");
  const seat: Seat = {
    id: playerId,
    name: cleanName,
    token: randomBytes(32).toString("hex"),
    socketId: socket.id,
    joinedAt: Date.now(),
  };
  room.seats.push(seat);
  socket.join(room.code);
  return seat;
}

function credentials(room: Room, seat: Seat): RoomCredentials {
  return { code: room.code, token: seat.token, mode: room.mode };
}

function getSeatCountLimit(variant: Variant): number {
  return variant === "classic" ? 10 : 6;
}

function validateRoomUpdate(room: Room, variant: Variant, rules: GameRules): void {
  if (room.status !== "waiting") throw new Error("Game settings are locked after the match starts.");
  if (!["classic", "flip", "mercy"].includes(variant)) throw new Error("Choose a supported game variant.");
  if (room.seats.length > getSeatCountLimit(variant)) throw new Error(`This variant supports up to ${getSeatCountLimit(variant)} players.`);
  if (!rules || typeof rules !== "object") throw new Error("The selected game settings are invalid.");
  for (const key of Object.keys(DEFAULT_RULES) as Array<keyof GameRules>) {
    if (typeof rules[key] !== "boolean") throw new Error("The selected game settings are invalid.");
  }
  room.variant = variant;
  room.rules = { ...rules };
}

function validateCreateInput(input: { mode: RoomMode; playerId: string; name: string; variant: Variant; rules: GameRules }): void {
  if (input.mode !== "lan" && input.mode !== "online") throw new Error("Choose LAN or online play.");
  if (!["classic", "flip", "mercy"].includes(input.variant)) throw new Error("Choose a supported game variant.");
  if (!input.playerId || input.playerId.length > 100) throw new Error("A valid guest profile is required.");
  if (!input.name.trim()) throw new Error("Enter a display name before creating a room.");
  if (!input.rules || typeof input.rules !== "object") throw new Error("The selected game settings are invalid.");
  for (const key of Object.keys(DEFAULT_RULES) as Array<keyof GameRules>) {
    if (typeof input.rules[key] !== "boolean") throw new Error("The selected game settings are invalid.");
  }
}

function ensureHost(room: Room): void {
  if (room.seats.some((seat) => seat.id === room.hostId && seat.socketId)) return;
  room.hostId = room.seats
    .filter((seat) => seat.socketId !== null)
    .sort((left, right) => left.joinedAt - right.joinedAt)[0]?.id ?? room.hostId;
}

function findSeatByToken(room: Room, token: string): Seat | undefined {
  return room.seats.find((seat) => seat.token === token);
}

function handleAction(room: Room, seat: Seat, action: GameAction): void {
  if (!room.game || room.status !== "playing") throw new Error("This match is not active.");
  const state = room.game;
  if (action.type !== "catch" && state.players[state.currentPlayer]?.id !== seat.id) {
    throw new Error("Wait for your turn before playing.");
  }
  switch (action.type) {
    case "play":
      room.game = playCard(state, seat.id, action.cardId, action.options);
      break;
    case "draw":
      room.game = drawOne(state, seat.id);
      break;
    case "pass":
      room.game = passTurn(state, seat.id);
      break;
    case "catch":
      room.game = catchUno(state, seat.id);
      break;
  }
  if (room.game.status === "finished") {
    room.status = "finished";
    cancelRoomTimer(room);
  } else {
    scheduleTurnTimeout(room);
  }
  emitGame(room);
}

function closeRoom(room: Room, reason: string): void {
  cancelRoomTimer(room);
  if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
  for (const seat of room.seats) {
    if (seat.socketId) {
      io.to(seat.socketId).emit("room:closed", reason);
      io.sockets.sockets.get(seat.socketId)?.leave(room.code);
    }
  }
  rooms.delete(room.code);
}

io.on("connection", (socket) => {
  socket.on("room:create", (input, ack) => response(ack, () => {
    validateCreateInput(input);
    const code = makeRoomCode();
    const room: Room = {
      code,
      mode: input.mode,
      hostId: input.playerId,
      variant: input.variant,
      rules: { ...input.rules },
      seats: [],
      status: "waiting",
      game: null,
      matchId: randomUUID(),
      turnTimer: null,
      cleanupTimer: null,
    };
    const seat = establishSeat(room, input.playerId, input.name, socket);
    rooms.set(code, room);
    emitRoom(room);
    return { room: roomSnapshot(room), credentials: credentials(room, seat) };
  }));

  socket.on("room:join", (input, ack) => response(ack, () => {
    if (!/^\d{4}$/.test(input.code)) throw new Error("Room codes have four digits.");
    if (input.mode !== "lan" && input.mode !== "online") throw new Error("Choose LAN or online play.");
    const room = findRoom(input.code);
    if (room.mode !== input.mode) throw new Error("Choose the same play mode as the host.");
    if (room.status !== "waiting") throw new Error("This match has already started.");
    if (room.seats.length >= getSeatCountLimit(room.variant)) throw new Error("This room is full.");
    const seat = establishSeat(room, input.playerId, input.name, socket);
    emitRoom(room);
    return { room: roomSnapshot(room), credentials: credentials(room, seat) };
  }));

  socket.on("room:rejoin", (input, ack) => response(ack, () => {
    const room = findRoom(input.code);
    if (room.mode !== input.mode) throw new Error("This saved room session uses a different play mode.");
    const seat = findSeatByToken(room, input.token);
    if (!seat) throw new Error("Your seat could not be restored. Ask the host for a new room invitation.");
    if (room.cleanupTimer) clearTimeout(room.cleanupTimer);
    room.cleanupTimer = null;
    if (seat.socketId && seat.socketId !== socket.id) {
      io.sockets.sockets.get(seat.socketId)?.disconnect(true);
    }
    seat.socketId = socket.id;
    ensureHost(room);
    socket.join(room.code);
    emitRoom(room);
    if (room.game) socket.emit("game:snapshot", publicGameState(room, seat.id));
    return { room: roomSnapshot(room) };
  }));

  socket.on("room:update", (input, ack) => response(ack, () => {
    const { room, seat } = seatForSocket(socket);
    if (room.hostId !== seat.id) throw new Error("Only the host can change room settings.");
    validateRoomUpdate(room, input.variant, input.rules);
    emitRoom(room);
    return roomSnapshot(room);
  }));

  socket.on("room:start", (ack) => response(ack, () => {
    const { room, seat } = seatForSocket(socket);
    if (room.hostId !== seat.id) throw new Error("Only the host can start the match.");
    if (room.status !== "waiting") throw new Error("This match has already started.");
    room.seats = room.seats.filter((candidate) => candidate.socketId !== null);
    if (room.seats.length < 2) throw new Error("At least two connected players are required.");
    room.game = createGame(room.seats.map(({ id, name }) => ({ id, name })), room.variant, room.rules);
    room.status = "playing";
    room.matchId = randomUUID();
    emitRoom(room);
    scheduleTurnTimeout(room);
    emitGame(room);
    return publicGameState(room, seat.id);
  }));

  socket.on("room:restart", (ack) => response(ack, () => {
    const { room, seat } = seatForSocket(socket);
    if (room.hostId !== seat.id) throw new Error("Only the host can start a rematch.");
    if (room.status !== "finished") throw new Error("Finish the current match before starting a rematch.");
    room.seats = room.seats.filter((candidate) => candidate.socketId !== null);
    if (room.seats.length < 2) throw new Error("At least two connected players are required for a rematch.");
    room.game = createGame(room.seats.map(({ id, name }) => ({ id, name })), room.variant, room.rules);
    room.status = "playing";
    room.matchId = randomUUID();
    emitRoom(room);
    scheduleTurnTimeout(room);
    emitGame(room);
    return publicGameState(room, seat.id);
  }));

  socket.on("room:remove", (input, ack) => response(ack, () => {
    const { room, seat } = seatForSocket(socket);
    if (room.hostId !== seat.id) throw new Error("Only the host can remove a player.");
    if (room.status !== "waiting") throw new Error("Players cannot be removed after the match starts.");
    if (input.playerId === seat.id) throw new Error("The host cannot remove themselves.");
    const index = room.seats.findIndex((candidate) => candidate.id === input.playerId);
    if (index < 0) throw new Error("That player is no longer in the room.");
    const [removed] = room.seats.splice(index, 1);
    if (removed.socketId) {
      io.to(removed.socketId).emit("room:closed", "The host removed you from the room.");
      io.sockets.sockets.get(removed.socketId)?.leave(room.code);
    }
    emitRoom(room);
    return roomSnapshot(room);
  }));

  socket.on("room:leave", (ack) => response(ack, () => {
    const { room, seat } = seatForSocket(socket);
    seat.socketId = null;
    if (room.status === "waiting") {
      room.seats = room.seats.filter((candidate) => candidate.id !== seat.id);
      if (!room.seats.length) closeRoom(room, "The host closed this empty room.");
      else {
        ensureHost(room);
        emitRoom(room);
      }
    } else {
      ensureHost(room);
      emitRoom(room);
    }
    socket.leave(room.code);
    return null;
  }));

  socket.on("game:action", (action, ack) => response(ack, () => {
    const { room, seat } = seatForSocket(socket);
    handleAction(room, seat, action);
    if (room.status === "finished") emitRoom(room);
    return null;
  }));

  socket.on("disconnect", () => {
    for (const room of rooms.values()) {
      const seat = room.seats.find((candidate) => candidate.socketId === socket.id);
      if (!seat) continue;
      seat.socketId = null;
      ensureHost(room);
      emitRoom(room);
      if (!room.seats.some((candidate) => candidate.socketId !== null)) {
        room.cleanupTimer = setTimeout(() => closeRoom(room, "The room expired after all players disconnected."), 120_000);
      }
      break;
    }
  });
});

httpServer.listen(port, "0.0.0.0", () => {
  console.log(`UNO Table server listening on 0.0.0.0:${port}`);
});
