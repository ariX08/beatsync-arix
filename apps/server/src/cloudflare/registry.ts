type RateLimitState = { bucket: number; count: number };
type RoomRecord = {
  roomId: string;
  state: "pending" | "active" | "empty";
  createdAt: number;
  expiresAt: number | null;
};

type StorageTransactionLike = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
};

type DurableObjectStorageLike = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  transaction<T>(callback: (transaction: StorageTransactionLike) => Promise<T>): Promise<T>;
  list<T = unknown>(options?: { prefix?: string }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
};

type DurableObjectStateLike = { storage: DurableObjectStorageLike };

const ROOM_PREFIX = "room:";
const PENDING_ROOM_TTL_MS = 15 * 60 * 1000;
const EMPTY_ROOM_TTL_MS = 24 * 60 * 60 * 1000;
const CREATE_WINDOW_MS = 10 * 60 * 1000;
const JOIN_WINDOW_MS = 60 * 1000;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await request.json();
    return value && typeof value === "object" ? value as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function hashAddress(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value.slice(0, 128) || "unknown");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest).slice(0, 12), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function generateRoomCode(): string {
  const value = new Uint32Array(1);
  crypto.getRandomValues(value);
  return String(100000 + (value[0]! % 900000));
}

/**
 * A single registry Durable Object is the gatekeeper for room allocation.
 * A room Durable Object is never addressed until this registry confirms that
 * its code was issued by the server and has not expired.
 */
export class HarmonyRoomRegistry {
  constructor(private readonly state: DurableObjectStateLike) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "POST" && url.pathname === "/consume-create") {
      const body = await readJson(request);
      const ipHash = await hashAddress(String(body.ip ?? "unknown"));
      const allowed = await this.consumeLimits([
        { key: "rate:create:global", maximum: 25, windowMs: CREATE_WINDOW_MS },
        { key: `rate:create:ip:${ipHash}`, maximum: 3, windowMs: CREATE_WINDOW_MS },
      ]);
      return json({ allowed }, allowed ? 200 : 429);
    }

    if (request.method === "POST" && url.pathname === "/consume-join") {
      const body = await readJson(request);
      const roomId = String(body.roomId ?? "");
      const ipHash = await hashAddress(String(body.ip ?? "unknown"));
      const allowed = await this.consumeLimits([
        { key: "rate:join:global", maximum: 240, windowMs: JOIN_WINDOW_MS },
        { key: `rate:join:ip:${ipHash}`, maximum: 15, windowMs: JOIN_WINDOW_MS },
        { key: `rate:join:pair:${ipHash}:${roomId}`, maximum: 5, windowMs: JOIN_WINDOW_MS },
      ]);
      return json({ allowed }, allowed ? 200 : 429);
    }

    if (request.method === "POST" && url.pathname === "/consume-lookup") {
      const body = await readJson(request);
      const ipHash = await hashAddress(String(body.ip ?? "unknown"));
      const allowed = await this.consumeLimits([
        { key: `rate:lookup:ip:${ipHash}`, maximum: 90, windowMs: JOIN_WINDOW_MS },
      ]);
      return json({ allowed }, allowed ? 200 : 429);
    }

    if (request.method === "POST" && url.pathname === "/create") {
      const room = await this.createRoom();
      if (!room) return json({ error: "Could not allocate a room code. Try again." }, 503);
      await this.scheduleCleanup(room.expiresAt!);
      return json({ roomId: room.roomId, expiresAt: room.expiresAt });
    }

    if (request.method === "GET" && url.pathname === "/exists") {
      const roomId = url.searchParams.get("roomId") ?? "";
      if (!/^\d{6}$/.test(roomId)) return json({ exists: false }, 400);
      const room = await this.state.storage.get<RoomRecord>(ROOM_PREFIX + roomId);
      if (!room) return json({ exists: false });
      if (room.expiresAt !== null && room.expiresAt <= Date.now()) {
        await this.state.storage.delete(ROOM_PREFIX + roomId);
        return json({ exists: false });
      }
      return json({ exists: true, state: room.state });
    }

    if (request.method === "POST" && url.pathname === "/activate") {
      const body = await readJson(request);
      const roomId = String(body.roomId ?? "");
      if (!/^\d{6}$/.test(roomId)) return json({ activated: false }, 400);
      const room = await this.state.storage.get<RoomRecord>(ROOM_PREFIX + roomId);
      if (!room || (room.expiresAt !== null && room.expiresAt <= Date.now())) {
        if (room) await this.state.storage.delete(ROOM_PREFIX + roomId);
        return json({ activated: false }, 404);
      }
      await this.state.storage.put(ROOM_PREFIX + roomId, {
        ...room,
        state: "active",
        expiresAt: null,
      } satisfies RoomRecord);
      return json({ activated: true });
    }

    if (request.method === "POST" && url.pathname === "/empty") {
      const body = await readJson(request);
      const roomId = String(body.roomId ?? "");
      if (!/^\d{6}$/.test(roomId)) return json({ updated: false }, 400);
      const room = await this.state.storage.get<RoomRecord>(ROOM_PREFIX + roomId);
      if (!room) return json({ updated: false }, 404);
      const expiresAt = Date.now() + EMPTY_ROOM_TTL_MS;
      await this.state.storage.put(ROOM_PREFIX + roomId, {
        ...room,
        state: "empty",
        expiresAt,
      } satisfies RoomRecord);
      await this.scheduleCleanup(expiresAt);
      return json({ updated: true });
    }

    if (request.method === "DELETE" && url.pathname.startsWith("/room/")) {
      const roomId = url.pathname.slice("/room/".length);
      if (!/^\d{6}$/.test(roomId)) return json({ deleted: false }, 400);
      await this.state.storage.delete(ROOM_PREFIX + roomId);
      return json({ deleted: true });
    }

    return json({ error: "Not found" }, 404);
  }

  async alarm(): Promise<void> {
    const rooms = await this.state.storage.list<RoomRecord>({ prefix: ROOM_PREFIX });
    let nextExpiry: number | null = null;
    const now = Date.now();

    for (const [key, room] of rooms) {
      if (room.expiresAt === null) continue;
      if (room.expiresAt <= now) {
        await this.state.storage.delete(key);
      } else {
        nextExpiry = nextExpiry === null ? room.expiresAt : Math.min(nextExpiry, room.expiresAt);
      }
    }

    if (nextExpiry !== null) await this.state.storage.setAlarm(nextExpiry);
  }

  private async consumeLimits(
    limits: Array<{ key: string; maximum: number; windowMs: number }>,
  ): Promise<boolean> {
    const now = Date.now();
    return this.state.storage.transaction(async (transaction) => {
      const current: Array<{ key: string; maximum: number; bucket: number; count: number }> = [];

      for (const limit of limits) {
        const bucket = Math.floor(now / limit.windowMs);
        const previous = await transaction.get<RateLimitState>(limit.key);
        const count = previous?.bucket === bucket ? previous.count : 0;
        if (count >= limit.maximum) return false;
        current.push({ ...limit, bucket, count });
      }

      for (const item of current) {
        await transaction.put(item.key, { bucket: item.bucket, count: item.count + 1 } satisfies RateLimitState);
      }
      return true;
    });
  }

  private async createRoom(): Promise<RoomRecord | null> {
    const now = Date.now();
    return this.state.storage.transaction(async (transaction) => {
      for (let attempt = 0; attempt < 32; attempt += 1) {
        const roomId = generateRoomCode();
        const key = ROOM_PREFIX + roomId;
        if (await transaction.get<RoomRecord>(key)) continue;
        const room: RoomRecord = {
          roomId,
          state: "pending",
          createdAt: now,
          expiresAt: now + PENDING_ROOM_TTL_MS,
        };
        await transaction.put(key, room);
        return room;
      }
      return null;
    });
  }

  private async scheduleCleanup(expiresAt: number): Promise<void> {
    const existing = await this.state.storage.getAlarm();
    if (existing === null || expiresAt < existing) {
      await this.state.storage.setAlarm(expiresAt);
    }
  }
}
