import { isAllowedOrigin, parseRoomJoin } from "./protocol";
export { HarmonyRoom } from "./room";

type DurableObjectIdLike = unknown;
type DurableObjectStubLike = { fetch(request: Request): Promise<Response> };
type DurableObjectNamespaceLike = {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike): DurableObjectStubLike;
};

type Env = {
  ROOMS: DurableObjectNamespaceLike;
  ALLOWED_ORIGINS?: string;
};

function response(
  data: unknown,
  status = 200,
  origin = "*",
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const allowedOrigin = isAllowedOrigin(origin, env.ALLOWED_ORIGINS);
    const corsOrigin = env.ALLOWED_ORIGINS?.trim() ? (origin ?? "null") : "*";

    if (!allowedOrigin) {
      return response({ error: "Origin is not allowed" }, 403, corsOrigin);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": corsOrigin,
          "Access-Control-Allow-Methods": "GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
          "Cache-Control": "no-store",
        },
      });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return response(
        {
          ok: true,
          service: "beatsync-harmony-rooms",
          runtime: "cloudflare-durable-objects",
          roomRouting: "one-durable-object-per-room",
        },
        200,
        corsOrigin,
      );
    }

    if (url.pathname !== "/ws") {
      return response({ error: "Not found" }, 404, corsOrigin);
    }

    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return response({ error: "Expected a WebSocket upgrade" }, 426, corsOrigin);
    }

    const join = parseRoomJoin(url.searchParams);
    if (!join.ok) return response({ error: join.reason }, 400, corsOrigin);

    const id = env.ROOMS.idFromName(join.value.roomId);
    return env.ROOMS.get(id).fetch(request);
  },
};
