import type { GameRules, GameState, Variant } from "../src/game/types";
import type { RoomMode } from "../src/net/protocol";

export interface RoomSeat {
  id: string;
  name: string;
  token: string;
  socketId: string | null;
  joinedAt: number;
}

export interface RoomRecord {
  code: string;
  mode: RoomMode;
  hostId: string;
  variant: Variant;
  rules: GameRules;
  seats: RoomSeat[];
  status: "waiting" | "playing" | "finished";
  game: GameState | null;
  matchId: string;
}

export interface RoomTransaction<T> {
  value: T;
  afterCommit?: () => void | Promise<void>;
  delete?: boolean;
}

export interface RoomStore {
  create(room: RoomRecord): Promise<boolean>;
  transact<T>(code: string, operation: (room: RoomRecord) => Promise<RoomTransaction<T>>): Promise<T>;
  rateLimit(key: string, limit: number, windowMs: number): Promise<boolean>;
}

export class RoomStoreError extends Error {}

const ACTIVE_ROOM_TTL_MS = 6 * 60 * 60 * 1000;
const EMPTY_ROOM_TTL_MS = 2 * 60 * 1000;

function roomTtlMs(room: RoomRecord): number {
  return room.seats.some((seat) => seat.socketId !== null)
    ? ACTIVE_ROOM_TTL_MS
    : EMPTY_ROOM_TTL_MS;
}

export class InMemoryRoomStore implements RoomStore {
  private readonly rooms = new Map<string, { room: RoomRecord; expiresAt: number }>();
  private readonly locks = new Map<string, Promise<void>>();
  private readonly rateLimits = new Map<string, { count: number; expiresAt: number }>();

  async create(room: RoomRecord): Promise<boolean> {
    this.pruneRoom(room.code);
    if (this.rooms.has(room.code)) return false;
    this.rooms.set(room.code, {
      room: structuredClone(room),
      expiresAt: Date.now() + roomTtlMs(room),
    });
    return true;
  }

  async transact<T>(
    code: string,
    operation: (room: RoomRecord) => Promise<RoomTransaction<T>>,
  ): Promise<T> {
    const previous = this.locks.get(code) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.locks.set(code, current);
    await previous;

    try {
      this.pruneRoom(code);
      const stored = this.rooms.get(code);
      if (!stored) throw new RoomStoreError("That room code was not found. Check the code and try again.");

      const room = structuredClone(stored.room);
      const transaction = await operation(room);
      if (transaction.delete) {
        this.rooms.delete(code);
      } else {
        this.rooms.set(code, {
          room,
          expiresAt: Date.now() + roomTtlMs(room),
        });
      }
      await transaction.afterCommit?.();
      return transaction.value;
    } finally {
      release();
      if (this.locks.get(code) === current) this.locks.delete(code);
    }
  }

  async rateLimit(key: string, limit: number, windowMs: number): Promise<boolean> {
    const now = Date.now();
    const current = this.rateLimits.get(key);
    const next = !current || current.expiresAt <= now
      ? { count: 1, expiresAt: now + windowMs }
      : { ...current, count: current.count + 1 };
    this.rateLimits.set(key, next);
    return next.count <= limit;
  }

  private pruneRoom(code: string): void {
    const room = this.rooms.get(code);
    if (room && room.expiresAt <= Date.now()) this.rooms.delete(code);
  }
}
