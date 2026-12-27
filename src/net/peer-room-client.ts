import Pusher from "pusher-js";
import { createGame } from "../game/engine";
import { applyHostAction } from "../game/authoritative-action";
import { createPublicGameState, parseGameRules, parseVariant } from "../game/room-validation";
import { DEFAULT_RULES, type GameState, type Variant } from "../game/types";
import type {
  ClientToServerEvents,
  GameAction,
  GameClient,
  PublicGameState,
  RoomAck,
  RoomCredentials,
  RoomSnapshot,
  ServerToClientEvents,
} from "./protocol";

type PeerRole = "host" | "guest";
type PresenceMember = { id: string; info: { playerId: string; playerName: string; role: PeerRole } };
type PresenceMembers = {
  count: number;
  myID: string;
  each(callback: (member: PresenceMember) => void): void;
  get(id: string): PresenceMember | undefined;
};
type PresenceChannel = ReturnType<Pusher["subscribe"]> & { members: PresenceMembers };
type ClientEventMap = {
  connect: () => void;
  connect_error: (error: Error) => void;
  disconnect: (reason: string) => void;
} & ServerToClientEvents;
type Outbound = {
  "room:create": Parameters<ClientToServerEvents["room:create"]>;
  "room:join": Parameters<ClientToServerEvents["room:join"]>;
  "room:rejoin": Parameters<ClientToServerEvents["room:rejoin"]>;
  "room:heartbeat": Parameters<ClientToServerEvents["room:heartbeat"]>;
  "room:update": Parameters<ClientToServerEvents["room:update"]>;
  "room:start": Parameters<ClientToServerEvents["room:start"]>;
  "room:restart": Parameters<ClientToServerEvents["room:restart"]>;
  "room:remove": Parameters<ClientToServerEvents["room:remove"]>;
  "room:leave": Parameters<ClientToServerEvents["room:leave"]>;
  "game:action": Parameters<ClientToServerEvents["game:action"]>;
};
type RoomSignal =
  | { type: "offer"; sdp: string }
  | { type: "answer"; sdp: string }
  | { type: "remove" }
  | { type: "ice"; candidate: RTCIceCandidateInit };
type RoomPeerSignal = { from: string; role: PeerRole; to: string; signal: RoomSignal };
type ChannelMessage =
  | { type: "lobby"; room: RoomSnapshot }
  | { type: "game"; game: PublicGameState }
  | { type: "action"; requestId: string; action: GameAction }
  | { type: "action-result"; requestId: string; result: RoomAck<null> };
type IceServerResponse = { iceServers: RTCIceServer[] };
type RoomTicketResponse = { ticket: string; error?: string };

const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const ROOM_CODE_PATTERN = /^[A-HJ-NP-Z2-9]{8}$/;
const HOST_RECONNECT_GRACE_MS = 30_000;
const MAX_ROOM_MEMBERS = 10;

function playerLimit(variant: Variant): number {
  return variant === "classic" ? 10 : 6;
}

function createMemberId(): string {
  return typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function createRoomCode(): string {
  const random = new Uint8Array(8);
  crypto.getRandomValues(random);
  return Array.from(random, (value) => ROOM_CODE_ALPHABET[value % ROOM_CODE_ALPHABET.length]).join("");
}

function readMember(value: unknown): PresenceMember | null {
  if (!value || typeof value !== "object") return null;
  const member = value as Record<string, unknown>;
  if (typeof member.id !== "string" || !member.info || typeof member.info !== "object") return null;
  const info = member.info as Record<string, unknown>;
  if (
    typeof info.memberId !== "string" ||
    typeof info.playerId !== "string" ||
    typeof info.playerName !== "string" ||
    (info.role !== "host" && info.role !== "guest")
  ) return null;
  return { id: info.memberId, info: { playerId: info.playerId, playerName: info.playerName, role: info.role } };
}

function isRoomSignal(value: unknown): value is RoomPeerSignal {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  if (
    typeof message.from !== "string" ||
    typeof message.to !== "string" ||
    (message.role !== "host" && message.role !== "guest") ||
    !message.signal ||
    typeof message.signal !== "object"
  ) return false;
  const signal = message.signal as Record<string, unknown>;
  return (signal.type === "offer" || signal.type === "answer") && typeof signal.sdp === "string" ||
    signal.type === "remove" ||
    signal.type === "ice" && Boolean(signal.candidate) && typeof signal.candidate === "object";
}

function isChannelMessage(value: unknown): value is ChannelMessage {
  if (!value || typeof value !== "object") return false;
  const message = value as Record<string, unknown>;
  return message.type === "lobby" && Boolean(message.room) ||
    message.type === "game" && Boolean(message.game) ||
    message.type === "action" && typeof message.requestId === "string" && Boolean(message.action) ||
    message.type === "action-result" && typeof message.requestId === "string" && Boolean(message.result);
}

export class PeerRoomClient implements GameClient {
  connected = false;
  private readonly listeners: { [K in keyof ClientEventMap]: Set<ClientEventMap[K]> } = {
    connect: new Set(),
    connect_error: new Set(),
    disconnect: new Set(),
    "room:snapshot": new Set(),
    "game:snapshot": new Set(),
    "room:closed": new Set(),
    "room:error": new Set(),
  };
  private pusher: Pusher | null = null;
  private channel: PresenceChannel | null = null;
  private credentials: RoomCredentials | null = null;
  private playerId = "";
  private playerName = "";
  private role: PeerRole | null = null;
  private variant: Variant = "classic";
  private gameState: GameState | null = null;
  private roomSnapshot: RoomSnapshot | null = null;
  private iceServers: RTCIceServer[] = [];
  private iceServerRequest: Promise<RTCIceServer[]> | null = null;
  private readonly peers = new Map<string, RTCPeerConnection>();
  private readonly pendingPeers = new Set<string>();
  private readonly dataChannels = new Map<string, RTCDataChannel>();
  private readonly pendingCandidates = new Map<string, RTCIceCandidateInit[]>();
  private readonly pendingActionAcks = new Map<string, { ack: (result: RoomAck<null>) => void; timeout: number }>();
  private readonly hostDisconnectTimers = new Map<string, number>();
  private readonly removedPlayerIds = new Set<string>();
  private readonly pendingEvents: Array<() => void> = [];
  private opening = false;

  constructor() {
    void this.connect();
  }

  on<E extends keyof ClientEventMap>(event: E, listener: ClientEventMap[E]): this {
    this.listeners[event].add(listener);
    return this;
  }

  emit<E extends keyof ClientToServerEvents>(event: E, ...args: Parameters<ClientToServerEvents[E]>): this {
    const action = () => this.handleOutbound(event, args);
    if (this.connected || event === "room:heartbeat" || event === "room:leave") action();
    else this.pendingEvents.push(action);
    return this;
  }

  connect(): this {
    if (this.opening || this.connected || this.pusher) return this;
    this.opening = true;
    void this.openSignaling();
    return this;
  }

  disconnect(): this {
    this.closePeers();
    this.clearHostDisconnectTimers();
    this.removedPlayerIds.clear();
    this.channel = null;
    this.credentials = null;
    this.role = null;
    this.roomSnapshot = null;
    this.gameState = null;
    this.connected = false;
    this.pusher?.disconnect();
    this.pusher = null;
    this.opening = false;
    this.dispatch("disconnect", "client disconnect");
    return this;
  }

  private async openSignaling(): Promise<void> {
    try {
      const response = await fetch("/api/pusher-config", { cache: "no-store" });
      const config = await response.json() as { key?: string; cluster?: string; error?: string };
      if (!response.ok || !config.key || !config.cluster) {
        throw new Error(config.error ?? "Multiplayer signaling is not configured.");
      }
      const pusher = new Pusher(config.key, {
        cluster: config.cluster,
        forceTLS: true,
        channelAuthorization: {
          transport: "ajax",
          endpoint: "/api/pusher-auth",
          paramsProvider: () => {
            const credentials = this.credentials;
            return credentials ? {
              member_id: this.memberIdFromTicket(credentials.token),
              player_id: this.playerId,
              player_name: this.playerName,
              role: this.role ?? "guest",
              ticket: credentials.token,
            } : {};
          },
        },
      });
      this.pusher = pusher;
      pusher.connection.bind("state_change", (state: { current: string }) => {
        if (state.current === "connected") {
          this.opening = false;
          this.connected = true;
          this.dispatch("connect");
          this.flushPendingEvents();
        } else if (state.current === "disconnected" || state.current === "failed") {
          this.connected = false;
          this.dispatch("disconnect", state.current);
        }
      });
      pusher.connection.bind("error", (event: unknown) => {
        const message = event && typeof event === "object" && "error" in event
          ? String((event as { error: unknown }).error)
          : "The signaling connection failed.";
        this.dispatch("connect_error", new Error(message));
      });
    } catch (error) {
      this.opening = false;
      this.dispatch("connect_error", error instanceof Error ? error : new Error("Could not connect to signaling."));
    }
  }

  private flushPendingEvents(): void {
    if (!this.connected) return;
    while (this.pendingEvents.length) this.pendingEvents.shift()?.();
  }

  private async handleOutbound(event: keyof ClientToServerEvents, args: unknown[]): Promise<void> {
    switch (event) {
      case "room:create": {
        const [input, ack] = args as Outbound["room:create"];
        await this.createRoom(input, ack);
        break;
      }
      case "room:join": {
        const [input, ack] = args as Outbound["room:join"];
        await this.joinRoom(input, ack);
        break;
      }
      case "room:rejoin": {
        const [credentials, ack] = args as Outbound["room:rejoin"];
        await this.rejoinRoom(credentials, ack);
        break;
      }
      case "room:heartbeat":
        break;
      case "room:update": {
        const [input, ack] = args as Outbound["room:update"];
        this.updateRoom(input, ack);
        break;
      }
      case "room:start": {
        const [ack] = args as Outbound["room:start"];
        this.startRoom(ack);
        break;
      }
      case "room:restart": {
        const [ack] = args as Outbound["room:restart"];
        this.restartRoom(ack);
        break;
      }
      case "room:remove": {
        const [input, ack] = args as Outbound["room:remove"];
        this.removePlayer(input.playerId, ack);
        break;
      }
      case "room:leave": {
        const [ack] = args as Outbound["room:leave"];
        this.leaveRoom(ack);
        break;
      }
      case "game:action": {
        const [input, ack] = args as Outbound["game:action"];
        this.submitAction(input, ack);
        break;
      }
    }
  }

  private async createRoom(
    input: Parameters<ClientToServerEvents["room:create"]>[0],
    ack: Parameters<ClientToServerEvents["room:create"]>[1],
  ): Promise<void> {
    const memberId = createMemberId();
    let lastError = "Could not create a unique room. Please try again.";
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const code = createRoomCode();
      try {
        const ticket = await this.requestTicket({
          code, memberId, playerId: input.playerId, playerName: input.name, role: "host",
        });
        const credentials: RoomCredentials = { code, token: ticket, mode: "online", role: "host" };
        const channel = await this.subscribeRoom(credentials, input.playerId, input.name, "host");
        if (channel.members.count > 1) {
          this.pusher?.unsubscribe(channel.name);
          lastError = "That room code is already in use. Please try again.";
          continue;
        }
        this.credentials = credentials;
        this.playerId = input.playerId;
        this.playerName = input.name;
        this.role = "host";
        this.variant = input.variant;
        this.channel = channel;
        const rules = parseGameRules(input.rules);
        if (!rules) throw new Error("The selected game settings are invalid.");
        this.roomSnapshot = this.buildRoomSnapshot(input.variant, rules);
        this.installChannelHandlers(channel);
        this.dispatch("room:snapshot", this.roomSnapshot);
        ack({ ok: true, data: { room: this.roomSnapshot, credentials } });
        return;
      } catch (error) {
        lastError = error instanceof Error ? error.message : "Could not create the room.";
      }
    }
    ack({ ok: false, error: lastError });
  }

  private async joinRoom(
    input: Parameters<ClientToServerEvents["room:join"]>[0],
    ack: Parameters<ClientToServerEvents["room:join"]>[1],
  ): Promise<void> {
    const code = input.code.toUpperCase();
    if (!ROOM_CODE_PATTERN.test(code)) {
      ack({ ok: false, error: "Enter the eight-character room code." });
      return;
    }
    const memberId = createMemberId();
    try {
      const ticket = await this.requestTicket({
        code, memberId, playerId: input.playerId, playerName: input.name, role: "guest",
      });
      const credentials: RoomCredentials = { code, token: ticket, mode: "online", role: "guest" };
      const channel = await this.subscribeRoom(credentials, input.playerId, input.name, "guest");
      const members = this.readMembers(channel);
      const host = members.find((member) => member.info.role === "host");
      if (!host) {
        this.pusher?.unsubscribe(channel.name);
        ack({ ok: false, error: "The host has left this room. Ask them to create a new room." });
        return;
      }
      if (members.length > MAX_ROOM_MEMBERS) {
        this.pusher?.unsubscribe(channel.name);
        ack({ ok: false, error: "This room is full." });
        return;
      }
      if (members.some((member) => member.id !== memberId && member.info.playerId === input.playerId)) {
        this.pusher?.unsubscribe(channel.name);
        ack({ ok: false, error: "This player profile is already in the room." });
        return;
      }
      this.credentials = credentials;
      this.playerId = input.playerId;
      this.playerName = input.name;
      this.role = "guest";
      this.channel = channel;
      this.roomSnapshot = this.buildRoomSnapshot();
      this.installChannelHandlers(channel);
      this.dispatch("room:snapshot", this.roomSnapshot);
      ack({ ok: true, data: { room: this.roomSnapshot, credentials } });
    } catch (error) {
      ack({ ok: false, error: error instanceof Error ? error.message : "Could not join the room." });
    }
  }

  private async rejoinRoom(
    credentials: RoomCredentials,
    ack: Parameters<ClientToServerEvents["room:rejoin"]>[1],
  ): Promise<void> {
    const claims = this.readTicketIdentity(credentials.token);
    if (!claims || claims.role !== credentials.role || claims.code !== credentials.code) {
      ack({ ok: false, error: "The saved room credentials are invalid. Create or join a room again." });
      return;
    }
    try {
      const ticket = await this.requestTicket({
        code: claims.code,
        memberId: claims.memberId,
        playerId: claims.playerId,
        playerName: claims.playerName,
        role: claims.role,
        ticket: credentials.token,
      });
      const renewed = { ...credentials, token: ticket };
      const channel = await this.subscribeRoom(renewed, claims.playerId, claims.playerName, claims.role);
      const members = this.readMembers(channel);
      if (claims.role === "guest" && !members.some((member) => member.info.role === "host")) {
        this.pusher?.unsubscribe(channel.name);
        ack({ ok: false, error: "The host is not available. Ask them to reopen the room." });
        return;
      }
      this.credentials = renewed;
      this.playerId = claims.playerId;
      this.playerName = claims.playerName;
      this.role = claims.role;
      this.channel = channel;
      this.roomSnapshot = this.buildRoomSnapshot();
      this.installChannelHandlers(channel);
      this.dispatch("room:snapshot", this.roomSnapshot);
      ack({ ok: true, data: { room: this.roomSnapshot } });
    } catch (error) {
      ack({ ok: false, error: error instanceof Error ? error.message : "Could not reconnect to the room." });
    }
  }

  private async requestTicket(input: {
    code: string;
    memberId: string;
    playerId: string;
    playerName: string;
    role: PeerRole;
    ticket?: string;
  }): Promise<string> {
    const response = await fetch("/api/room-ticket", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify(input),
    });
    const result = await response.json() as RoomTicketResponse;
    if (!response.ok || !result.ticket) throw new Error(result.error ?? "Could not authorize this room.");
    return result.ticket;
  }

  private async subscribeRoom(
    credentials: RoomCredentials,
    playerId: string,
    playerName: string,
    role: PeerRole,
  ): Promise<PresenceChannel> {
    const pusher = this.pusher;
    if (!pusher || !this.connected) throw new Error("The signaling connection is not ready.");
    const previousCredentials = this.credentials;
    const previousPlayerId = this.playerId;
    const previousPlayerName = this.playerName;
    const previousRole = this.role;
    this.credentials = credentials;
    this.playerId = playerId;
    this.playerName = playerName;
    this.role = role;

    const channelName = `presence-uno-${credentials.code}`;
    const channel = pusher.subscribe(channelName) as PresenceChannel;
    await new Promise<void>((resolve, reject) => {
      const timeout = window.setTimeout(() => {
        cleanup();
        reject(new Error("Timed out while joining the room. Check your network and try again."));
      }, 12_000);
      const onSuccess = () => {
        cleanup();
        resolve();
      };
      const onError = (event: unknown) => {
        cleanup();
        const message = event && typeof event === "object" && "error" in event
          ? String((event as { error: unknown }).error)
          : "The room authorization was rejected.";
        reject(new Error(message));
      };
      const cleanup = () => {
        window.clearTimeout(timeout);
        channel.unbind("pusher:subscription_succeeded", onSuccess);
        channel.unbind("pusher:subscription_error", onError);
      };
      channel.bind("pusher:subscription_succeeded", onSuccess);
      channel.bind("pusher:subscription_error", onError);
      if (channel.subscribed) onSuccess();
    });
    if (previousCredentials && previousCredentials.code !== credentials.code) {
      pusher.unsubscribe(`presence-uno-${previousCredentials.code}`);
    }
    if (!this.roomSnapshot) {
      this.credentials = previousCredentials;
      this.playerId = previousPlayerId;
      this.playerName = previousPlayerName;
      this.role = previousRole;
    }
    return channel;
  }

  private installChannelHandlers(channel: PresenceChannel): void {
    this.channel = channel;
    channel.bind("pusher:member_added", (value: unknown) => {
      const arrived = readMember(value);
      if (arrived?.info.role === "host") {
        const timeout = this.hostDisconnectTimers.get(arrived.id);
        if (timeout !== undefined) window.clearTimeout(timeout);
        this.hostDisconnectTimers.delete(arrived.id);
      }
      this.onPresenceChanged();
    });
    channel.bind("pusher:member_removed", (member: unknown) => {
      const departed = readMember(member);
      if (departed) this.closePeer(departed.id);
      this.onPresenceChanged();
      if (departed?.info.role === "host" && this.role === "guest") {
        const timeout = window.setTimeout(() => {
          this.hostDisconnectTimers.delete(departed.id);
          if (!this.readMembersFromChannel().some((candidate) => candidate.id === departed.id)) {
            this.closePeers();
            this.dispatch("room:closed", "The host disconnected. This room can no longer continue.");
          }
        }, HOST_RECONNECT_GRACE_MS);
        this.hostDisconnectTimers.set(departed.id, timeout);
      }
    });
    channel.bind("room-signal", (value: unknown) => {
      if (!isRoomSignal(value)) return;
      const signal = value;
      if (signal.to !== this.memberIdFromTicket(this.credentials?.token ?? "")) return;
      void this.handlePeerSignal(signal);
    });

    const members = this.readMembers(channel);
    if (this.role === "host") {
      for (const member of members) {
        if (member.id !== this.memberIdFromTicket(this.credentials?.token ?? "") && member.info.role === "guest") {
          if (this.removedPlayerIds.has(member.info.playerId)) {
            this.relaySignal(member.id, { type: "remove" });
          } else {
            void this.createHostPeer(member.id);
          }
        }
      }
    } else {
      const host = members.find((member) => member.info.role === "host");
      if (!host) this.dispatch("room:error", "Waiting for the host to reconnect.");
    }
  }

  private onPresenceChanged(): void {
    const channel = this.channel;
    if (!channel || !this.roomSnapshot) return;
    const next = this.buildRoomSnapshot(this.roomSnapshot.variant, this.roomSnapshot.rules, this.roomSnapshot.status);
    this.roomSnapshot = next;
    this.dispatch("room:snapshot", next);
    if (this.role === "host") {
      for (const member of this.readMembers(channel)) {
        if (member.info.role !== "guest") continue;
        if (this.removedPlayerIds.has(member.info.playerId)) {
          this.relaySignal(member.id, { type: "remove" });
        } else if (!this.peers.has(member.id)) {
          void this.createHostPeer(member.id);
        }
      }
      this.broadcast({ type: "lobby", room: next });
    }
  }

  private readMembers(channel: PresenceChannel): PresenceMember[] {
    const members: PresenceMember[] = [];
    channel.members.each((member) => {
      const parsed = readMember(member);
      if (parsed) members.push(parsed);
    });
    return members;
  }

  private buildRoomSnapshot(
    variant: Variant = this.variant,
    rules = this.roomSnapshot?.rules ?? DEFAULT_RULES,
    status: RoomSnapshot["status"] = this.gameState ? (this.gameState.status === "finished" ? "finished" : "playing") : "waiting",
  ): RoomSnapshot {
    const members = this.channel ? this.readMembers(this.channel) : [];
    const ownId = this.credentials ? this.memberIdFromTicket(this.credentials.token) : "";
    const allMembers = members.some((member) => member.id === ownId)
      ? members
      : [...members, { id: ownId, info: { playerId: this.playerId, playerName: this.playerName, role: this.role ?? "guest" } }];
    return {
      code: this.credentials?.code ?? "",
      mode: "online",
      serverAddress: "",
      hostId: allMembers.find((member) => member.info.role === "host")?.info.playerId ?? this.roomSnapshot?.hostId ?? this.playerId,
      variant,
      rules,
      status,
      players: allMembers
        .filter((member) => this.role !== "host" || !this.removedPlayerIds.has(member.info.playerId))
        .filter((member, index, collection) => collection.findIndex((candidate) => candidate.info.playerId === member.info.playerId) === index)
        .map((member) => ({
          id: member.info.playerId,
          name: member.info.playerName,
          connected: member.id === ownId
            ? true
            : member.info.role === "host" || this.role === "host"
              ? this.dataChannels.get(member.id)?.readyState === "open"
              : true,
        })),
    };
  }

  private updateRoom(
    input: Parameters<ClientToServerEvents["room:update"]>[0],
    ack: Parameters<ClientToServerEvents["room:update"]>[1],
  ): void {
    if (this.role !== "host" || !this.roomSnapshot || this.roomSnapshot.status !== "waiting") {
      ack({ ok: false, error: "Only the host can edit settings before the game starts." });
      return;
    }
    const variant = parseVariant(input.variant);
    const rules = parseGameRules(input.rules);
    if (!variant || !rules) {
      ack({ ok: false, error: "The selected game settings are invalid." });
      return;
    }
    if (this.roomSnapshot.players.length > playerLimit(variant)) {
      ack({ ok: false, error: `This variant supports up to ${playerLimit(variant)} players.` });
      return;
    }
    this.variant = variant;
    this.roomSnapshot = this.buildRoomSnapshot(variant, rules, "waiting");
    this.broadcast({ type: "lobby", room: this.roomSnapshot });
    this.dispatch("room:snapshot", this.roomSnapshot);
    ack({ ok: true, data: this.roomSnapshot });
  }

  private startRoom(ack: Parameters<ClientToServerEvents["room:start"]>[0]): void {
    if (this.role !== "host" || !this.roomSnapshot || this.roomSnapshot.status !== "waiting") {
      ack({ ok: false, error: "Only the host can start this game." });
      return;
    }
    if (this.roomSnapshot.players.length < 2 || this.roomSnapshot.players.length > playerLimit(this.roomSnapshot.variant)) {
      ack({ ok: false, error: `This variant supports between two and ${playerLimit(this.roomSnapshot.variant)} players.` });
      return;
    }
    try {
      const players = this.roomSnapshot.players.map(({ id, name }) => ({ id, name }));
      this.gameState = createGame(players, this.roomSnapshot.variant, this.roomSnapshot.rules);
      this.gameState.matchId = createMemberId();
      this.updateRoomStatus();
      this.publishGame();
      ack({ ok: true, data: createPublicGameState(this.gameState, this.playerId, this.gameState.matchId ?? "") });
    } catch (error) {
      ack({ ok: false, error: error instanceof Error ? error.message : "Could not start the game." });
    }
  }

  private restartRoom(ack: Parameters<ClientToServerEvents["room:restart"]>[0]): void {
    if (this.role !== "host" || !this.roomSnapshot || this.roomSnapshot.status !== "finished") {
      ack({ ok: false, error: "Only the host can restart a finished game." });
      return;
    }
    try {
      const players = this.roomSnapshot.players.map(({ id, name }) => ({ id, name }));
      this.gameState = createGame(players, this.roomSnapshot.variant, this.roomSnapshot.rules);
      this.gameState.matchId = createMemberId();
      this.updateRoomStatus();
      this.publishGame();
      ack({ ok: true, data: createPublicGameState(this.gameState, this.playerId, this.gameState.matchId ?? "") });
    } catch (error) {
      ack({ ok: false, error: error instanceof Error ? error.message : "Could not restart the game." });
    }
  }

  private submitAction(
    input: GameAction,
    ack: Parameters<ClientToServerEvents["game:action"]>[1],
    actorId = this.playerId,
  ): void {
    if (this.role === "guest") {
      const host = this.readMembersFromChannel().find((member) => member.info.role === "host");
      if (!host || !this.dataChannels.get(host.id) || this.dataChannels.get(host.id)?.readyState !== "open") {
        ack({ ok: false, error: "The host game connection is not ready. Reconnect and try again." });
        return;
      }
      const requestId = createMemberId();
      const timeout = window.setTimeout(() => {
        this.pendingActionAcks.delete(requestId);
        ack({ ok: false, error: "The host did not confirm that move. Check your connection and try again." });
      }, 8_000);
      this.pendingActionAcks.set(requestId, { ack, timeout });
      if (!this.sendToMember(host.id, { type: "action", requestId, action: input })) {
        window.clearTimeout(timeout);
        this.pendingActionAcks.delete(requestId);
        ack({ ok: false, error: "The host game connection is not available. Reconnect and try again." });
      }
      return;
    }
    if (!this.gameState || this.gameState.status !== "playing") {
      ack({ ok: false, error: "That move is invalid or the game has ended." });
      return;
    }
    try {
      this.gameState = applyHostAction(this.gameState, actorId, input, this.playerId);
      this.updateRoomStatus();
      this.publishGame();
      ack({ ok: true, data: null });
    } catch (error) {
      ack({ ok: false, error: error instanceof Error ? error.message : "That move could not be completed." });
    }
  }

  private publishGame(): void {
    if (!this.gameState) return;
    for (const member of this.readMembersFromChannel()) {
      const game = createPublicGameState(this.gameState, member.info.playerId, this.gameState.matchId ?? "");
      if (member.info.playerId === this.playerId) this.dispatch("game:snapshot", game);
      else this.sendToMember(member.id, { type: "game", game });
    }
  }

  private updateRoomStatus(): void {
    if (!this.roomSnapshot || !this.gameState) return;
    const status: RoomSnapshot["status"] = this.gameState.status === "finished" ? "finished" : "playing";
    this.roomSnapshot = this.buildRoomSnapshot(this.gameState.variant, this.gameState.rules, status);
    this.dispatch("room:snapshot", this.roomSnapshot);
    this.broadcast({ type: "lobby", room: this.roomSnapshot });
  }

  private readMembersFromChannel(): PresenceMember[] {
    return this.channel ? this.readMembers(this.channel) : [];
  }

  private removePlayer(
    playerId: string,
    ack: Parameters<ClientToServerEvents["room:remove"]>[1],
  ): void {
    if (this.role !== "host" || !this.roomSnapshot || this.roomSnapshot.status !== "waiting") {
      ack({ ok: false, error: "Only the host can remove a player from the lobby." });
      return;
    }
    const member = this.readMembersFromChannel().find((candidate) => candidate.info.playerId === playerId);
    if (!member || member.info.role === "host") {
      ack({ ok: false, error: "That player is not in the room." });
      return;
    }
    this.removedPlayerIds.add(playerId);
    void this.sendSignal(member.id, { type: "remove" }).then(() => {
      this.closePeer(member.id);
      this.onPresenceChanged();
      if (this.roomSnapshot) ack({ ok: true, data: this.roomSnapshot });
      else ack({ ok: false, error: "The room is no longer available." });
    }).catch((error: unknown) => {
      this.removedPlayerIds.delete(playerId);
      ack({ ok: false, error: error instanceof Error ? error.message : "Could not remove that player." });
    });
  }

  private leaveRoom(ack: Parameters<ClientToServerEvents["room:leave"]>[0]): void {
    const channel = this.channel;
    const code = this.credentials?.code;
    if (channel && code) this.pusher?.unsubscribe(channel.name);
    this.closePeers();
    this.clearHostDisconnectTimers();
    this.removedPlayerIds.clear();
    this.channel = null;
    this.credentials = null;
    this.role = null;
    this.gameState = null;
    this.roomSnapshot = null;
    ack({ ok: true, data: null });
  }

  private async ensureIceServers(): Promise<RTCIceServer[]> {
    if (this.iceServers.length) return this.iceServers;
    if (!this.iceServerRequest) {
      this.iceServerRequest = (async () => {
        const response = await fetch("/api/ice-servers", { cache: "no-store" });
        const result = await response.json() as IceServerResponse & { error?: string };
        if (!response.ok || !Array.isArray(result.iceServers) || result.iceServers.length === 0) {
          throw new Error(result.error ?? "WebRTC relay configuration is unavailable.");
        }
        this.iceServers = result.iceServers;
        return this.iceServers;
      })().finally(() => {
        this.iceServerRequest = null;
      });
    }
    return this.iceServerRequest;
  }

  private async createHostPeer(memberId: string): Promise<void> {
    if (
      this.role !== "host" ||
      this.peers.has(memberId) ||
      this.pendingPeers.has(memberId) ||
      this.removedPlayerIds.has(this.readMembersFromChannel().find((member) => member.id === memberId)?.info.playerId ?? "")
    ) return;
    this.pendingPeers.add(memberId);
    try {
      const iceServers = await this.ensureIceServers();
      if (this.removedPlayerIds.has(this.readMembersFromChannel().find((member) => member.id === memberId)?.info.playerId ?? "")) return;
      const peer = new RTCPeerConnection({ iceServers });
      this.peers.set(memberId, peer);
      peer.onicecandidate = (event) => {
        if (event.candidate) this.relaySignal(memberId, { type: "ice", candidate: event.candidate.toJSON() });
      };
      peer.onconnectionstatechange = () => this.onPeerState(memberId, peer);
      const dataChannel = peer.createDataChannel("uno-table", { ordered: true });
      this.attachDataChannel(memberId, dataChannel);
      const offer = await peer.createOffer();
      await peer.setLocalDescription(offer);
      if (!peer.localDescription?.sdp) throw new Error("Could not create the WebRTC offer.");
      await this.sendSignal(memberId, { type: "offer", sdp: peer.localDescription.sdp });
    } catch (error) {
      this.dispatch("room:error", error instanceof Error ? error.message : "Could not connect to a player.");
      this.closePeer(memberId);
    } finally {
      this.pendingPeers.delete(memberId);
    }
  }

  private async handlePeerSignal(message: RoomPeerSignal): Promise<void> {
    if (
      !this.credentials ||
      !this.channel ||
      !this.readMembersFromChannel().some((member) => member.id === message.from && member.info.role === message.role)
    ) return;
    try {
      if (message.signal.type === "remove") {
        if (this.role === "guest" && message.role === "host") {
          this.dispatch("room:closed", "The host removed you from the room.");
          this.leaveRoom(() => undefined);
        }
      } else if (message.signal.type === "offer") {
        if (this.role !== "guest" || message.role !== "host") return;
        const iceServers = await this.ensureIceServers();
        this.closePeer(message.from);
        const peer = new RTCPeerConnection({ iceServers });
        this.peers.set(message.from, peer);
        peer.onicecandidate = (event) => {
          if (event.candidate) this.relaySignal(message.from, { type: "ice", candidate: event.candidate.toJSON() });
        };
        peer.onconnectionstatechange = () => this.onPeerState(message.from, peer);
        peer.ondatachannel = (event) => this.attachDataChannel(message.from, event.channel);
        await peer.setRemoteDescription({ type: "offer", sdp: message.signal.sdp });
        await this.flushCandidates(message.from, peer);
        const answer = await peer.createAnswer();
        await peer.setLocalDescription(answer);
        if (!peer.localDescription?.sdp) throw new Error("Could not answer the host’s connection.");
        await this.sendSignal(message.from, { type: "answer", sdp: peer.localDescription.sdp });
      } else if (message.signal.type === "answer") {
        if (this.role !== "host" || message.role !== "guest") return;
        const peer = this.peers.get(message.from);
        if (!peer) return;
        await peer.setRemoteDescription({ type: "answer", sdp: message.signal.sdp });
        await this.flushCandidates(message.from, peer);
      } else {
        const peer = this.peers.get(message.from);
        if (!peer?.remoteDescription) {
          const candidates = this.pendingCandidates.get(message.from) ?? [];
          candidates.push(message.signal.candidate);
          this.pendingCandidates.set(message.from, candidates);
          return;
        }
        await peer.addIceCandidate(message.signal.candidate);
      }
    } catch (error) {
      this.dispatch("room:error", error instanceof Error ? error.message : "A WebRTC connection could not be established.");
    }
  }

  private async flushCandidates(memberId: string, peer: RTCPeerConnection): Promise<void> {
    const candidates = this.pendingCandidates.get(memberId) ?? [];
    this.pendingCandidates.delete(memberId);
    for (const candidate of candidates) await peer.addIceCandidate(candidate);
  }

  private async sendSignal(memberId: string, signal: RoomSignal): Promise<void> {
    const token = this.credentials?.token;
    if (!token) return;
    const response = await fetch("/api/room-signal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ ticket: token, to: memberId, signal }),
    });
    if (!response.ok) {
      const result = await response.json() as { error?: string };
      throw new Error(result.error ?? "The signaling service could not relay a peer connection.");
    }
  }

  private relaySignal(memberId: string, signal: RoomSignal): void {
    void this.sendSignal(memberId, signal).catch((error: unknown) => {
      this.dispatch("room:error", error instanceof Error ? error.message : "Could not exchange WebRTC connection details.");
    });
  }

  private attachDataChannel(memberId: string, channel: RTCDataChannel): void {
    this.dataChannels.set(memberId, channel);
    channel.onopen = () => {
      this.onPresenceChanged();
      if (this.role === "host" && this.roomSnapshot) {
        this.sendToMember(memberId, { type: "lobby", room: this.roomSnapshot });
        if (this.gameState) {
          const member = this.readMembersFromChannel().find((candidate) => candidate.id === memberId);
          if (member) this.sendToMember(memberId, {
            type: "game",
            game: createPublicGameState(this.gameState, member.info.playerId, this.gameState.matchId ?? ""),
          });
        }
      }
    };
    channel.onmessage = (event) => {
      let value: unknown;
      try {
        value = JSON.parse(String(event.data)) as unknown;
      } catch {
        this.dispatch("room:error", "A peer sent an invalid game message.");
        return;
      }
      if (!isChannelMessage(value)) {
        this.dispatch("room:error", "A peer sent an unsupported game message.");
        return;
      }
      if (value.type === "action" && this.role === "host") {
        const member = this.readMembersFromChannel().find((candidate) => candidate.id === memberId);
        if (!member || member.info.role !== "guest") return;
        this.submitAction(value.action, (result) => {
          this.sendToMember(memberId, { type: "action-result", requestId: value.requestId, result });
        }, member.info.playerId);
      } else if (value.type === "action-result" && this.role === "guest") {
        const pending = this.pendingActionAcks.get(value.requestId);
        if (!pending) return;
        window.clearTimeout(pending.timeout);
        this.pendingActionAcks.delete(value.requestId);
        pending.ack(value.result);
      } else if (value.type === "lobby" && this.role === "guest") {
        this.roomSnapshot = value.room;
        this.dispatch("room:snapshot", value.room);
      } else if (value.type === "game" && this.role === "guest") {
        this.dispatch("game:snapshot", value.game);
      }
    };
    channel.onclose = () => {
      if (this.dataChannels.get(memberId) === channel) {
        this.dataChannels.delete(memberId);
        this.onPresenceChanged();
      }
    };
    channel.onerror = () => this.dispatch("room:error", "The game data connection encountered an error.");
  }

  private onPeerState(memberId: string, peer: RTCPeerConnection): void {
    if (peer.connectionState === "failed" || peer.connectionState === "closed") {
      this.closePeer(memberId);
      this.onPresenceChanged();
    } else if (peer.connectionState === "disconnected") {
      window.setTimeout(() => {
        if (peer.connectionState === "disconnected") {
          this.closePeer(memberId);
          if (this.role === "host" && this.readMembersFromChannel().some((member) => member.id === memberId)) {
            void this.createHostPeer(memberId);
          }
          else this.onPresenceChanged();
        }
      }, 5_000);
    }
  }

  private sendToMember(memberId: string, message: ChannelMessage): boolean {
    const channel = this.dataChannels.get(memberId);
    if (!channel || channel.readyState !== "open") return false;
    try {
      channel.send(JSON.stringify(message));
      return true;
    } catch (error) {
      this.dispatch("room:error", error instanceof Error ? error.message : "Could not send a game update.");
      return false;
    }
  }

  private broadcast(message: ChannelMessage): void {
    for (const member of this.readMembersFromChannel()) {
      if (member.id !== this.memberIdFromTicket(this.credentials?.token ?? "")) this.sendToMember(member.id, message);
    }
  }

  private closePeer(memberId: string): void {
    const peer = this.peers.get(memberId);
    if (peer) {
      peer.onicecandidate = null;
      peer.onconnectionstatechange = null;
      peer.ondatachannel = null;
      peer.close();
    }
    this.peers.delete(memberId);
    this.dataChannels.get(memberId)?.close();
    this.dataChannels.delete(memberId);
    this.pendingCandidates.delete(memberId);
    this.pendingPeers.delete(memberId);
  }

  private closePeers(): void {
    for (const memberId of this.peers.keys()) this.closePeer(memberId);
    this.peers.clear();
    this.dataChannels.clear();
    this.pendingCandidates.clear();
    for (const pending of this.pendingActionAcks.values()) {
      window.clearTimeout(pending.timeout);
      pending.ack({ ok: false, error: "The peer connection closed before the move was confirmed." });
    }
    this.pendingActionAcks.clear();
  }

  private clearHostDisconnectTimers(): void {
    for (const timeout of this.hostDisconnectTimers.values()) window.clearTimeout(timeout);
    this.hostDisconnectTimers.clear();
  }

  private memberIdFromTicket(ticket: string): string {
    return this.readTicketIdentity(ticket)?.memberId ?? "";
  }

  private readTicketIdentity(ticket: string): { code: string; memberId: string; playerId: string; playerName: string; role: PeerRole } | null {
    try {
      const payload = ticket.split(".")[0];
      if (!payload) return null;
      const base64 = payload.replace(/-/g, "+").replace(/_/g, "/");
      const value: unknown = JSON.parse(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")));
      if (!value || typeof value !== "object") return null;
      const claims = value as Record<string, unknown>;
      if (
        typeof claims.code !== "string" ||
        typeof claims.memberId !== "string" ||
        typeof claims.playerId !== "string" ||
        typeof claims.playerName !== "string" ||
        (claims.role !== "host" && claims.role !== "guest")
      ) return null;
      return {
        code: claims.code,
        memberId: claims.memberId,
        playerId: claims.playerId,
        playerName: claims.playerName,
        role: claims.role,
      };
    } catch {
      return null;
    }
  }

  private dispatch<E extends keyof ClientEventMap>(event: E, ...args: Parameters<ClientEventMap[E]>): void {
    const listeners = this.listeners[event] as Set<(...values: Parameters<ClientEventMap[E]>) => void>;
    for (const listener of listeners) listener(...args);
  }
}

export function createOnlineClient(): GameClient {
  return new PeerRoomClient();
}
