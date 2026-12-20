import { describe, expect, it } from "bun:test";
import worker from "./index";

type MockEnv = {
  ALLOWED_ORIGINS?: string;
  ROOMS: {
    idFromName(name: string): string;
    get(id: string): { fetch(request: Request): Promise<Response> };
  };
};

function createEnv(overrides: Partial<MockEnv> = {}) {
  const routed: string[] = [];
  const env: MockEnv = {
    ROOMS: {
      idFromName: (name) => name,
      get: (id) => ({
        fetch: async (request) => {
          routed.push(id);
          return Response.json({
            routedRoom: id,
            url: request.url,
          });
        },
      }),
    },
    ...overrides,
  };
  return { env, routed };
}

describe("Cloudflare Harmony Worker", () => {
  it("returns a no-store health response without initializing a room", async () => {
    const { env, routed } = createEnv();
    const response = await worker.fetch(new Request("https://rooms.example/health"), env as never);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      service: "beatsync-harmony-rooms",
      runtime: "cloudflare-durable-objects",
    });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(routed).toHaveLength(0);
  });

  it("routes a valid room code to its matching named Durable Object", async () => {
    const { env, routed } = createEnv();
    const request = new Request(
      "https://rooms.example/ws?roomId=123456&username=Alex&clientId=client-1",
      { headers: { Upgrade: "websocket" } },
    );
    const response = await worker.fetch(request, env as never);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.routedRoom).toBe("123456");
    expect(routed).toEqual(["123456"]);
  });

  it("rejects invalid room codes before invoking a Durable Object", async () => {
    const { env, routed } = createEnv();
    const request = new Request(
      "https://rooms.example/ws?roomId=bad&username=Alex&clientId=client-1",
      { headers: { Upgrade: "websocket" } },
    );
    const response = await worker.fetch(request, env as never);

    expect(response.status).toBe(400);
    expect(routed).toHaveLength(0);
  });

  it("requires a WebSocket upgrade on the room route", async () => {
    const { env } = createEnv();
    const response = await worker.fetch(
      new Request("https://rooms.example/ws?roomId=123456&username=Alex&clientId=client-1"),
      env as never,
    );

    expect(response.status).toBe(426);
  });

  it("returns a bodyless CORS preflight response", async () => {
    const { env } = createEnv();
    const response = await worker.fetch(
      new Request("https://rooms.example/health", { method: "OPTIONS" }),
      env as never,
    );

    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });

  it("enforces the configured exact-origin allowlist", async () => {
    const { env } = createEnv({ ALLOWED_ORIGINS: "https://auralmusic.vercel.app" });
    const response = await worker.fetch(
      new Request("https://rooms.example/health", {
        headers: { Origin: "https://untrusted.example" },
      }),
      env as never,
    );

    expect(response.status).toBe(403);
  });
});
