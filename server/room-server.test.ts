import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { io as connect, type Socket as ClientSocket } from "socket.io-client";
import { Server } from "socket.io";
import { InMemoryRoomStore } from "./room-store";
import { originIsAllowed, registerRoomHandlers } from "./room-server";
import { resolveRoomMode, VERCEL_SOCKET_PATH } from "../src/net/socket-config";
import type {
  ClientToServerEvents,
  PublicGameState,
  RoomAck,
  RoomCredentials,
  RoomSnapshot,
  ServerToClientEvents,
} from "../src/net/protocol";

type Client = ClientSocket<ServerToClientEvents, ClientToServerEvents>;
type CreateRoomData = { room: RoomSnapshot; credentials: RoomCredentials };
type JoinRoomData = CreateRoomData;

function requestAck<T>(send: (ack: (response: RoomAck<T>) => void) => void): Promise<RoomAck<T>> {
  return new Promise((resolve) => send(resolve));
}

function nextRoomSnapshot(socket: Client): Promise<RoomSnapshot> {
  return new Promise((resolve) => socket.once("room:snapshot", resolve));
}

function nextGameSnapshot(socket: Client): Promise<PublicGameState> {
  return new Promise((resolve) => socket.once("game:snapshot", resolve));
}

async function connectClient(url: string): Promise<Client> {
  const socket = connect(url, { autoConnect: false, reconnection: false });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("connect_error", reject);
    socket.connect();
  });
  return socket;
}

test("room lifecycle supports LAN creation, joining, synchronized play, and reconnection", async () => {
  const store = new InMemoryRoomStore();
  const httpServer = createServer();
  const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer);
  registerRoomHandlers(io, store, { target: "local", lanAddress: "192.168.1.10" });

  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}`;
  const clients: Client[] = [];

  try {
    const host = await connectClient(url);
    clients.push(host);
    const hostRoomSnapshot = nextRoomSnapshot(host);
    const created = await requestAck<CreateRoomData>((ack) => host.emit("room:create", {
      mode: "lan",
      playerId: "host-profile",
      name: "Host",
      variant: "classic",
      rules: {
        numberOnlyWin: true,
        zeroRule: false,
        sevenRule: false,
        catchPenalty: true,
        timeoutEnabled: true,
        timeoutChances: true,
        timerEnabled: true,
        noMercyElimination: true,
        drawStacking: true,
      },
    }, ack));
    if (!created.ok) throw new Error(created.error);
    assert.match(created.data.room.code, /^\d{4}$/);
    assert.equal(created.data.room.serverAddress, "http://192.168.1.10:5173");
    assert.equal((await hostRoomSnapshot).players.length, 1);

    const guest = await connectClient(url);
    clients.push(guest);
    const hostJoinSnapshot = nextRoomSnapshot(host);
    const joined = await requestAck<JoinRoomData>((ack) => guest.emit("room:join", {
      mode: "lan",
      code: created.data.room.code,
      playerId: "guest-profile",
      name: "Guest",
    }, ack));
    if (!joined.ok) throw new Error(joined.error);
    assert.equal(joined.data.room.players.length, 2);
    assert.equal((await hostJoinSnapshot).players.length, 2);

    const hostStarted = nextGameSnapshot(host);
    const guestStarted = nextGameSnapshot(guest);
    const startResult = await requestAck<PublicGameState>((ack) => host.emit("room:start", ack));
    if (!startResult.ok) throw new Error(startResult.error);
    const [hostInitialGame, guestInitialGame] = await Promise.all([hostStarted, guestStarted]);
    assert.equal(hostInitialGame.players[0].hand.length, 7);
    assert.equal(hostInitialGame.players[1].hand.length, 0);
    assert.equal(guestInitialGame.players[0].hand.length, 0);
    assert.equal(guestInitialGame.players[1].hand.length, 7);

    const wrongTurn = await requestAck<null>((ack) => guest.emit("game:action", { type: "draw" }, ack));
    assert.equal(wrongTurn.ok, false);
    if (!wrongTurn.ok) assert.match(wrongTurn.error, /Wait for your turn/);

    const hostDrawn = nextGameSnapshot(host);
    const guestDrawn = nextGameSnapshot(guest);
    const drawResult = await requestAck<null>((ack) => host.emit("game:action", { type: "draw" }, ack));
    assert.equal(drawResult.ok, true);
    const [hostAfterDraw, guestAfterDraw] = await Promise.all([hostDrawn, guestDrawn]);
    assert.equal(hostAfterDraw.cardsDrawn, hostInitialGame.cardsDrawn + 1);
    assert.equal(guestAfterDraw.cardsDrawn, hostAfterDraw.cardsDrawn);
    assert.equal(hostAfterDraw.players[0].hand.length, 8);
    assert.equal(guestAfterDraw.players[0].hand.length, 0);

    const duplicateDraw = await requestAck<null>((ack) => host.emit("game:action", { type: "draw" }, ack));
    assert.equal(duplicateDraw.ok, false);

    const reconnectRoomSnapshot = nextRoomSnapshot(host);
    guest.disconnect();
    assert.equal((await reconnectRoomSnapshot).players[1].connected, false);

    const restoredGuest = await connectClient(url);
    clients.push(restoredGuest);
    const restoredRoomSnapshot = nextRoomSnapshot(restoredGuest);
    const restoredGameSnapshot = nextGameSnapshot(restoredGuest);
    const rejoined = await requestAck<{ room: RoomSnapshot }>((ack) =>
      restoredGuest.emit("room:rejoin", joined.data.credentials, ack));
    if (!rejoined.ok) throw new Error(rejoined.error);
    assert.equal((await restoredRoomSnapshot).players[1].connected, true);
    assert.equal((await restoredGameSnapshot).players[1].hand.length, 7);

    const invalidJoiner = await connectClient(url);
    clients.push(invalidJoiner);
    const invalidRoom = await requestAck<JoinRoomData>((ack) => invalidJoiner.emit("room:join", {
      mode: "lan",
      code: "12x4",
      playerId: "invalid-profile",
      name: "Invalid",
    }, ack));
    assert.equal(invalidRoom.ok, false);
    if (!invalidRoom.ok) assert.match(invalidRoom.error, /four digits/);

    const unknownRoom = await requestAck<JoinRoomData>((ack) => invalidJoiner.emit("room:join", {
      mode: "lan",
      code: created.data.room.code === "9999" ? "9998" : "9999",
      playerId: "unknown-room-profile",
      name: "Unknown",
    }, ack));
    assert.equal(unknownRoom.ok, false);
    if (!unknownRoom.ok) assert.match(unknownRoom.error, /room code was not found/i);

    const hostTransferred = nextRoomSnapshot(restoredGuest);
    host.disconnect();
    assert.equal((await hostTransferred).hostId, "guest-profile");
  } finally {
    for (const client of clients) client.disconnect();
    await new Promise<void>((resolve) => io.close(() => resolve()));
  }
});

test("in-memory store serializes concurrent room mutations and enforces rate limits", async () => {
  const store = new InMemoryRoomStore();
  const room = {
    code: "1234",
    mode: "online" as const,
    hostId: "host",
    variant: "classic" as const,
    rules: {
      numberOnlyWin: true,
      zeroRule: false,
      sevenRule: false,
      catchPenalty: true,
      timeoutEnabled: true,
      timeoutChances: true,
      timerEnabled: true,
      noMercyElimination: true,
      drawStacking: true,
    },
    seats: [{ id: "host", name: "Host", token: "token", socketId: "host-socket", joinedAt: 1 }],
    status: "waiting" as const,
    game: null,
    matchId: "match",
  };
  assert.equal(await store.create(room), true);

  await Promise.all(Array.from({ length: 10 }, () => store.transact(room.code, async (state) => {
    state.seats.push({
      id: `player-${state.seats.length}`,
      name: "Player",
      token: "token",
      socketId: null,
      joinedAt: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 1));
    return { value: undefined };
  })));

  const serializedCount = await store.transact(room.code, async (state) => ({
    value: state.seats.length,
  }));
  assert.equal(serializedCount, 11);
  assert.equal(await store.rateLimit("create:test", 2, 60_000), true);
  assert.equal(await store.rateLimit("create:test", 2, 60_000), true);
  assert.equal(await store.rateLimit("create:test", 2, 60_000), false);
});

test("production sockets are restricted to the configured origin and use the Vercel route", () => {
  assert.equal(originIsAllowed("https://uno.example.com", ["https://uno.example.com"], false), true);
  assert.equal(originIsAllowed("https://attacker.example", ["https://uno.example.com"], false), false);
  assert.equal(originIsAllowed(undefined, ["https://uno.example.com"], false), false);
  assert.equal(VERCEL_SOCKET_PATH, "/api/socket-io/socket.io");
});

test("Vercel LAN selections use the online room mode while local LAN stays local", () => {
  assert.equal(resolveRoomMode("lan", false), "lan");
  assert.equal(resolveRoomMode("lan", true), "online");
  assert.equal(resolveRoomMode("online", true), "online");
});

test("Vercel room handlers create and join hosted rooms but reject true LAN requests", async () => {
  const httpServer = createServer();
  const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer);
  registerRoomHandlers(io, new InMemoryRoomStore(), { target: "vercel" });
  await new Promise<void>((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  const address = httpServer.address() as AddressInfo;
  const url = `http://127.0.0.1:${address.port}`;
  const clients: Client[] = [];

  try {
    const host = await connectClient(url);
    clients.push(host);
    const hostSnapshot = nextRoomSnapshot(host);
    const created = await requestAck<CreateRoomData>((ack) => host.emit("room:create", {
      mode: resolveRoomMode("lan", true),
      playerId: "vercel-host",
      name: "Host",
      variant: "classic",
      rules: {
        numberOnlyWin: true,
        zeroRule: false,
        sevenRule: false,
        catchPenalty: true,
        timeoutEnabled: true,
        timeoutChances: true,
        timerEnabled: true,
        noMercyElimination: true,
        drawStacking: true,
      },
    }, ack));
    if (!created.ok) throw new Error(created.error);
    assert.match(created.data.room.code, /^\d{4}$/);
    assert.equal(created.data.room.mode, "online");
    assert.equal(created.data.credentials.mode, "online");
    assert.equal((await hostSnapshot).players.length, 1);

    const guest = await connectClient(url);
    clients.push(guest);
    const hostJoinSnapshot = nextRoomSnapshot(host);
    const joined = await requestAck<JoinRoomData>((ack) => guest.emit("room:join", {
      mode: resolveRoomMode("lan", true),
      code: created.data.room.code,
      playerId: "vercel-guest",
      name: "Guest",
    }, ack));
    if (!joined.ok) throw new Error(joined.error);
    assert.equal(joined.data.room.mode, "online");
    assert.equal(joined.data.room.players.length, 2);
    assert.equal((await hostJoinSnapshot).players.length, 2);

    const hostStarted = nextGameSnapshot(host);
    const guestStarted = nextGameSnapshot(guest);
    const started = await requestAck<PublicGameState>((ack) => host.emit("room:start", ack));
    if (!started.ok) throw new Error(started.error);
    const [hostGame, guestGame] = await Promise.all([hostStarted, guestStarted]);
    assert.equal(hostGame.currentPlayer, guestGame.currentPlayer);
    assert.equal(hostGame.players[0].hand.length, 7);
    assert.equal(guestGame.players[0].hand.length, 0);
    assert.equal(guestGame.players[1].hand.length, 7);

    const hostDisconnectSnapshot = nextRoomSnapshot(host);
    guest.disconnect();
    assert.equal((await hostDisconnectSnapshot).players[1].connected, false);

    const restoredGuest = await connectClient(url);
    clients.push(restoredGuest);
    const restoredRoomSnapshot = nextRoomSnapshot(restoredGuest);
    const restoredGameSnapshot = nextGameSnapshot(restoredGuest);
    const rejoined = await requestAck<{ room: RoomSnapshot }>((ack) =>
      restoredGuest.emit("room:rejoin", joined.data.credentials, ack));
    if (!rejoined.ok) throw new Error(rejoined.error);
    assert.equal((await restoredRoomSnapshot).players[1].connected, true);
    assert.equal((await restoredGameSnapshot).players[1].hand.length, 7);

    const lanRequestClient = await connectClient(url);
    clients.push(lanRequestClient);
    const rejected = await requestAck<CreateRoomData>((ack) => lanRequestClient.emit("room:create", {
      mode: "lan",
      playerId: "true-lan-host",
      name: "LAN Host",
      variant: "classic",
      rules: {
        numberOnlyWin: true,
        zeroRule: false,
        sevenRule: false,
        catchPenalty: true,
        timeoutEnabled: true,
        timeoutChances: true,
        timerEnabled: true,
        noMercyElimination: true,
        drawStacking: true,
      },
    }, ack));
    if (rejected.ok) throw new Error("The Vercel server accepted a true LAN request.");
    assert.match(rejected.error, /LAN rooms are only available/i);
  } finally {
    for (const client of clients) client.disconnect();
    await new Promise<void>((resolve) => io.close(() => resolve()));
  }
});
