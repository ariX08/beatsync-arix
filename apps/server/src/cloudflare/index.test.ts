import { describe, expect, it } from "bun:test";
import worker from "./index";

const TRUSTED_ORIGIN = "https://auralmusic.vercel.app";

type MockEnv = {
  ALLOWED_ORIGINS?: string;
  TURNSTILE_SECRET_KEY?: string;
  ROOMS: {
    idFromName(name: string): string;
    get(id: string): { fetch(request: Request): Promise<Response> };
  };
  ROOM_REGISTRY: {
    idFromName(name: string): string;
    get(id: string): { fetch(request: Request): Promise<Response> };
  };
};

function createEnv(overrides: Partial<MockEnv> = {}) {
  const routed: string[] = [];
  const registered = new Set(["123456", "123457"]);
  const pending = new Set(["123457"]);
  const registryCalls: string[] = [];
  const env: MockEnv = {
    ALLOWED_ORIGINS: TRUSTED_ORIGIN,
    ROOMS: {
      idFromName: (name) => name,
      get: (id) => ({
        fetch: async (request) => {
          routed.push(id);
          return Response.json({ routedRoom: id, url: request.url });
        },
      }),
    },
    ROOM_REGISTRY: {
      idFromName: (name) => name,
      get: () => ({
        fetch: async (request) => {
          const url = new URL(request.url);
          registryCalls.push(url.pathname);
          if (url.pathname === "/exists") {
            const roomId = url.searchParams.get("roomId") ?? "";
            return Response.json({
              exists: registered.has(roomId),
              state: !registered.has(roomId) ? undefined : pending.has(roomId) ? "pending" : "active",
            });
          }
          if (url.pathname === "/authorize-join") {
            const body = await request.json() as { roomId?: string; hostToken?: string };
            const roomId = body.roomId ?? "";
            const exists = registered.has(roomId);
            const isPending = pending.has(roomId);
            const creator = isPending && body.hostToken === "test-host-token";
            const allowed = exists && (!isPending || creator);
            return Response.json({ allowed, creator }, { status: allowed ? 200 : 403 });
          }
          if (url.pathname.startsWith("/consume-")) return Response.json({ allowed: true });
          if (url.pathname === "/create") {
            registered.add("654321");
            return Response.json({ roomId: "654321", hostToken: "host-token-test" });
          }
          if (url.pathname === "/activate") {
            pending.delete("123457");
            return Response.json({ activated: true });
          }
          if (url.pathname === "/empty") return Response.json({ updated: true });
          return Response.json({ error: "Not found" }, { status: 404 });
        },
      }),
    },
    ...overrides,
  };
  return { env, routed, registered, registryCalls };
}

function roomRequest(roomId = "123456", extra = ""): Request {
  return new Request(
    `https://rooms.example/ws?roomId=${roomId}&username=Alex&clientId=client-1${extra}`,
    { headers: { Origin: TRUSTED_ORIGIN, Upgrade: "websocket" } },
  );
}

describe("Cloudflare Harmony Worker", () => {
  it("serves health without creating room Durable Objects", async () => {
    const { env, routed } = createEnv();
    const response = await worker.fetch(new Request("https://rooms.example/health"), env as never);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      service: "beatsync-harmony-rooms",
      runtime: "cloudflare-durable-objects",
      roomRouting: "registered-rooms-only",
    });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(routed).toHaveLength(0);
  });

  it("routes a registered room to its matching Durable Object", async () => {
    const { env, routed } = createEnv();
    const response = await worker.fetch(roomRequest(), env as never);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.routedRoom).toBe("123456");
    expect(routed).toEqual(["123456"]);
  });

  it("does not instantiate a Durable Object for a guessed or unregistered room code", async () => {
    const { env, routed } = createEnv();
    const response = await worker.fetch(roomRequest("000000"), env as never);
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body.error).toContain("not found");
    expect(routed).toHaveLength(0);
  });

  it("rejects a pending room unless the creator capability is supplied", async () => {
    const { env, routed } = createEnv();
    const response = await worker.fetch(roomRequest("123457"), env as never);
    const body = await response.json();

    expect(response.status).toBe(403);
    expect(body.error).toContain("creator");
    expect(routed).toHaveLength(0);
  });

  it("allows the pending room's creator capability to open the first connection", async () => {
    const { env, routed } = createEnv();
    const response = await worker.fetch(
      roomRequest("123457", "&hostToken=test-host-token"),
      env as never,
    );

    expect(response.status).toBe(200);
    expect(routed).toEqual(["123457"]);
  });

  it("requires creator authorization during the room preflight lookup", async () => {
    const { env } = createEnv();
    const denied = await worker.fetch(
      new Request("https://rooms.example/rooms/123457", {
        headers: { Origin: TRUSTED_ORIGIN },
      }),
      env as never,
    );
    const allowed = await worker.fetch(
      new Request("https://rooms.example/rooms/123457?hostToken=test-host-token", {
        headers: { Origin: TRUSTED_ORIGIN },
      }),
      env as never,
    );

    expect(denied.status).toBe(403);
    expect(allowed.status).toBe(200);
  });

  it("rejects missing or untrusted origins before routing a room", async () => {
    const { env, routed } = createEnv();
    const missingOrigin = new Request(
      "https://rooms.example/ws?roomId=123456&username=Alex&clientId=client-1",
      { headers: { Upgrade: "websocket" } },
    );
    const untrustedOrigin = new Request(
      "https://rooms.example/ws?roomId=123456&username=Alex&clientId=client-1",
      { headers: { Origin: "https://evil.example", Upgrade: "websocket" } },
    );

    const missingResponse = await worker.fetch(missingOrigin, env as never);
    const untrustedResponse = await worker.fetch(untrustedOrigin, env as never);
    const untrustedBody = await untrustedResponse.json();

    expect(missingResponse.status).toBe(403);
    expect(untrustedResponse.status).toBe(403);
    expect(untrustedResponse.headers.get("Access-Control-Allow-Origin")).toBe("https://evil.example");
    expect(untrustedBody).toMatchObject({
      error: "ORIGIN_NOT_ALLOWED",
      message: expect.stringContaining("ALLOWED_ORIGINS"),
    });
    expect(routed).toHaveLength(0);
  });

  it("rejects invalid room codes before invoking the registry or room namespace", async () => {
    const { env, routed, registryCalls } = createEnv();
    const response = await worker.fetch(roomRequest("bad"), env as never);

    expect(response.status).toBe(400);
    expect(routed).toHaveLength(0);
    expect(registryCalls).not.toContain("/exists");
  });

  it("requires a WebSocket upgrade on the room route", async () => {
    const { env } = createEnv();
    const response = await worker.fetch(
      new Request(
        "https://rooms.example/ws?roomId=123456&username=Alex&clientId=client-1",
        { headers: { Origin: TRUSTED_ORIGIN } },
      ),
      env as never,
    );

    expect(response.status).toBe(426);
  });

  it("returns a bodyless CORS preflight response for the trusted app origin", async () => {
    const { env } = createEnv();
    const response = await worker.fetch(
      new Request("https://rooms.example/rooms", {
        method: "OPTIONS",
        headers: { Origin: TRUSTED_ORIGIN },
      }),
      env as never,
    );

    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(TRUSTED_ORIGIN);
    expect(await response.text()).toBe("");
  });

  it("lets a foreign-origin preflight complete but rejects the actual request with a readable 403", async () => {
    const { env, routed } = createEnv();
    const preflight = await worker.fetch(
      new Request("https://rooms.example/rooms", {
        method: "OPTIONS",
        headers: {
          Origin: "https://preview-not-allowlisted.example",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "content-type",
        },
      }),
      env as never,
    );
    const actual = await worker.fetch(
      new Request("https://rooms.example/rooms", {
        method: "POST",
        headers: {
          Origin: "https://preview-not-allowlisted.example",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ turnstileToken: "unused" }),
      }),
      env as never,
    );
    const body = await actual.json();

    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("https://preview-not-allowlisted.example");
    expect(actual.status).toBe(403);
    expect(actual.headers.get("Access-Control-Allow-Origin")).toBe("https://preview-not-allowlisted.example");
    expect(body.error).toBe("ORIGIN_NOT_ALLOWED");
    expect(routed).toHaveLength(0);
  });

  it("returns a useful setup error until the Turnstile secret is configured", async () => {
    const { env, routed } = createEnv();
    const response = await worker.fetch(
      new Request("https://rooms.example/rooms", {
        method: "POST",
        headers: {
          Origin: TRUSTED_ORIGIN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ turnstileToken: "test-token" }),
      }),
      env as never,
    );
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.error).toContain("not configured");
    expect(routed).toHaveLength(0);
  });
});
