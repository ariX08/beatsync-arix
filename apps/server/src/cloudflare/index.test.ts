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
  const registered = new Set(["123456"]);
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
              state: registered.has(roomId) ? "active" : undefined,
            });
          }
          if (url.pathname === "/authorize-join") {
            const body = await request.json() as { roomId?: string };
            const allowed = registered.has(body.roomId ?? "");
            return Response.json({ allowed, creator: false }, { status: allowed ? 200 : 403 });
          }
          if (url.pathname.startsWith("/consume-")) return Response.json({ allowed: true });
          if (url.pathname === "/create") {
            registered.add("654321");
            return Response.json({ roomId: "654321", hostToken: "host-token-test" });
          }
          if (url.pathname === "/activate" || url.pathname === "/empty") return Response.json({ updated: true });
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

  it("requires the creator capability before allowing a pending room to be claimed", async () => {
    const { env, routed, registered } = createEnv();
    registered.delete("123456");
    const response = await worker.fetch(roomRequest(), env as never);

    expect(response.status).toBe(404);
    expect(routed).toHaveLength(0);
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

    expect((await worker.fetch(missingOrigin, env as never)).status).toBe(403);
    expect((await worker.fetch(untrustedOrigin, env as never)).status).toBe(403);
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
