import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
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
  health(): Promise<void>;
}

export class RoomStoreError extends Error {}

const ACTIVE_ROOM_TTL_SECONDS = 60 * 60 * 6;
const EMPTY_ROOM_TTL_SECONDS = 120;
const LOCK_TTL_MS = 10_000;
const ROOM_PREFIX = "uno:room:";
const LOCK_PREFIX = "uno:room-lock:";

const COMMIT_SCRIPT = `
if redis.call("GET", KEYS[1]) ~= ARGV[1] then
  return 0
end
if ARGV[2] == "delete" then
  redis.call("DEL", KEYS[2])
else
  redis.call("SET", KEYS[2], ARGV[2], "EX", ARGV[3])
end
return 1
`;

const RELEASE_LOCK_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return redis.call("DEL", KEYS[1])
end
return 0
`;

const RATE_LIMIT_SCRIPT = `
local count = redis.call("INCR", KEYS[1])
if count == 1 then
  redis.call("PEXPIRE", KEYS[1], ARGV[1])
end
return count
`;

function roomTtlSeconds(room: RoomRecord): number {
  return room.seats.some((seat) => seat.socketId !== null)
    ? ACTIVE_ROOM_TTL_SECONDS
    : EMPTY_ROOM_TTL_SECONDS;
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
      expiresAt: Date.now() + roomTtlSeconds(room) * 1000,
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
          expiresAt: Date.now() + roomTtlSeconds(room) * 1000,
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

  async health(): Promise<void> {}

  private pruneRoom(code: string): void {
    const room = this.rooms.get(code);
    if (room && room.expiresAt <= Date.now()) this.rooms.delete(code);
  }
}

export class RedisRoomStore implements RoomStore {
  constructor(private readonly redis: Redis) {}

  async create(room: RoomRecord): Promise<boolean> {
    const result = await this.redis.set(
      `${ROOM_PREFIX}${room.code}`,
      JSON.stringify(room),
      "EX",
      roomTtlSeconds(room),
      "NX",
    );
    return result === "OK";
  }

  async transact<T>(
    code: string,
    operation: (room: RoomRecord) => Promise<RoomTransaction<T>>,
  ): Promise<T> {
    const roomKey = `${ROOM_PREFIX}${code}`;
    const lockKey = `${LOCK_PREFIX}${code}`;
    const lockToken = randomUUID();
    let acquired = false;

    for (let attempt = 0; attempt < 60; attempt += 1) {
      const result = await this.redis.set(lockKey, lockToken, "PX", LOCK_TTL_MS, "NX");
      if (result === "OK") {
        acquired = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (!acquired) throw new RoomStoreError("This room is busy. Please retry your action.");

    try {
      const serialized = await this.redis.get(roomKey);
      if (typeof serialized !== "string") {
        throw new RoomStoreError("That room code was not found. Check the code and try again.");
      }

      let room: RoomRecord;
      try {
        room = JSON.parse(serialized) as RoomRecord;
      } catch (error) {
        console.error("Could not parse stored room state.", error);
        throw new RoomStoreError("This room’s saved state is unavailable.");
      }

      const transaction = await operation(room);
      const committed = await this.redis.eval(
        COMMIT_SCRIPT,
        2,
        lockKey,
        roomKey,
        lockToken,
        transaction.delete ? "delete" : JSON.stringify(room),
        String(roomTtlSeconds(room)),
      );
      if (Number(committed) !== 1) throw new RoomStoreError("This room changed during the request. Please retry.");

      await transaction.afterCommit?.();
      return transaction.value;
    } finally {
      await this.redis.eval(RELEASE_LOCK_SCRIPT, 1, lockKey, lockToken);
    }
  }

  async rateLimit(key: string, limit: number, windowMs: number): Promise<boolean> {
    const count = await this.redis.eval(
      RATE_LIMIT_SCRIPT,
      1,
      `uno:rate:${key}`,
      String(windowMs),
    );
    return Number(count) <= limit;
  }

  async health(): Promise<void> {
    const result = await this.redis.ping();
    if (result !== "PONG") throw new Error("Redis health check failed.");
  }
}
