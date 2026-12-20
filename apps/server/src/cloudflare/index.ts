import { isAllowedOrigin, parseRoomJoin } from "./protocol";
export { HarmonyRoom } from "./room";
export { HarmonyRoomRegistry } from "./registry";

type DurableObjectIdLike = unknown;
type DurableObjectStubLike = { fetch(request: Request): Promise<Response> };
type DurableObjectNamespaceLike = {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike): DurableObjectStubLike;
};

type Env = {
  ROOMS: DurableObjectNamespaceLike;
  ROOM_REGISTRY: DurableObjectNamespaceLike;
  ALLOWED_ORIGINS?: string;
  TURNSTILE_SECRET_KEY?: string;
};

function response(data: unknown, status = 200, origin?: string | null): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  if (origin) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }
  return new Response(JSON.stringify(data), { status, headers });
}

function originRejected(origin: string | null): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });

  // This response contains no room data. Echoing a syntactically valid caller
  // origin only lets the frontend read the explicit 403 instead of receiving
  // the browser's opaque "Failed to fetch" CORS error.
  if (origin) {
    try {
      const parsed = new URL(origin);
      if (
        parsed.origin === origin &&
        (parsed.protocol === "https:" || parsed.protocol === "http:") &&
        !parsed.username &&
        !parsed.password
      ) {
        headers.set("Access-Control-Allow-Origin", origin);
        headers.set("Vary", "Origin");
      }
    } catch {
      // Invalid Origin remains a plain 403 without cross-origin access.
    }
  }

  return new Response(
    JSON.stringify({
      error: "ORIGIN_NOT_ALLOWED",
      message: "This website origin is not allowed by the room server. Add the exact website origin to ALLOWED_ORIGINS and redeploy the Worker.",
    }),
    { status: 403, headers },
  );
}

function preflightResponse(origin: string | null): Response {
  const headers = new Headers({
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    "Cache-Control": "no-store",
  });

  if (!origin) {
    return response({ error: "An Origin header is required." }, 403);
  }

  try {
    const parsed = new URL(origin);
    if (
      parsed.origin !== origin ||
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password
    ) {
      return response({ error: "Invalid Origin header." }, 403);
    }
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
    return new Response(null, { status: 204, headers });
  } catch {
    return response({ error: "Invalid Origin header." }, 403);
  }
}

function registry(env: Env, path: string, init?: RequestInit): Promise<Response> {
  const id = env.ROOM_REGISTRY.idFromName("harmony-room-registry-v1");
  const stub = env.ROOM_REGISTRY.get(id);
  return stub.fetch(new Request("https://room-registry.internal" + path, init));
}

function clientIp(request: Request): string {
  return request.headers.get("CF-Connecting-IP")?.slice(0, 64) || "unknown";
}

async function verifyTurnstile(
  token: string,
  origin: string,
  ip: string,
  secret: string | undefined,
): Promise<boolean> {
  if (!secret || !token || token.length > 4096) return false;

  const form = new URLSearchParams({
    secret,
    response: token,
  });
  if (ip !== "unknown") form.set("remoteip", ip);

  try {
    const result = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
    });
    if (!result.ok) return false;
    const payload = await result.json() as {
      success?: boolean;
      hostname?: string;
      action?: string;
    };
    return payload.success === true &&
      payload.hostname === new URL(origin).hostname &&
      payload.action === "room_create";
  } catch {
    return false;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");

    if (url.pathname === "/health" && request.method === "GET") {
      return response(
        {
          ok: true,
          service: "beatsync-harmony-rooms",
          runtime: "cloudflare-durable-objects",
          roomRouting: "registered-rooms-only",
        },
      );
    }

    // Allow a syntactically valid preflight to complete so the actual
    // request can receive a readable, explicit 403 when its origin is not
    // allowlisted. No room operation or data is exposed by this response.
    if (request.method === "OPTIONS") {
      return preflightResponse(origin);
    }

    if (!isAllowedOrigin(origin, env.ALLOWED_ORIGINS)) {
      return originRejected(origin);
    }

    const ip = clientIp(request);

    if (url.pathname === "/rooms" && request.method === "POST") {
      const limit = await registry(env, "/consume-create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ip }),
      });
      if (!limit.ok) return response({ error: "Room creation rate limit reached. Try again later." }, 429, origin);

      let body: Record<string, unknown>;
      try {
        const value: unknown = await request.json();
        body = value && typeof value === "object" ? value as Record<string, unknown> : {};
      } catch {
        return response({ error: "A valid Turnstile response is required." }, 400, origin);
      }

      const token = typeof body["turnstileToken"] === "string" ? body["turnstileToken"] : "";
      if (!env.TURNSTILE_SECRET_KEY) {
        return response({ error: "Room creation security is not configured on the server." }, 503, origin);
      }
      if (!(await verifyTurnstile(token, origin!, ip, env.TURNSTILE_SECRET_KEY))) {
        return response({ error: "Security check failed. Please complete the challenge again." }, 403, origin);
      }

      const created = await registry(env, "/create", { method: "POST" });
      const payload = await created.json().catch(() => ({ error: "Room creation failed." }));
      return response(payload, created.status, origin);
    }

    const roomMatch = /^\/rooms\/(\d{6})$/.exec(url.pathname);
    if (request.method === "GET" && roomMatch) {
      const limit = await registry(env, "/consume-lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ip }),
      });
      if (!limit.ok) return response({ error: "Too many room lookups. Try again shortly." }, 429, origin);

      const roomId = roomMatch[1]!;
      const exists = await registry(env, "/exists?roomId=" + roomId);
      const state = await exists.json().catch(() => ({ exists: false })) as { exists?: boolean; state?: string };
      if (!state.exists) return response({ error: "Room not found or expired." }, 404, origin);

      const authorization = await registry(env, "/authorize-join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roomId,
          hostToken: url.searchParams.get("hostToken") ?? "",
        }),
      });
      const authorizationState = await authorization.json().catch(() => ({ allowed: false })) as {
        allowed?: boolean;
      };
      if (!authorization.ok || !authorizationState.allowed) {
        return response({
          error: "This room has not been opened by its creator yet.",
        }, 403, origin);
      }

      return response({ exists: true, state: state.state ?? "pending" }, 200, origin);
    }

    if (url.pathname !== "/ws") {
      return response({ error: "Not found" }, 404, origin);
    }

    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return response({ error: "Expected a WebSocket upgrade" }, 426, origin);
    }

    const join = parseRoomJoin(url.searchParams);
    if (!join.ok) return response({ error: join.reason }, 400, origin);

    const limit = await registry(env, "/consume-join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip, roomId: join.value.roomId }),
    });
    if (!limit.ok) return response({ error: "Too many room join attempts. Try again shortly." }, 429, origin);

    // Critical: check the central registry BEFORE calling idFromName(). Merely
    // guessing a six-digit code must never instantiate a room Durable Object.
    const exists = await registry(env, "/exists?roomId=" + join.value.roomId);
    const state = await exists.json().catch(() => ({ exists: false })) as { exists?: boolean };
    if (!state.exists) return response({ error: "Room not found or expired. Ask the host to create a room." }, 404, origin);

    const authorization = await registry(env, "/authorize-join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        roomId: join.value.roomId,
        hostToken: url.searchParams.get("hostToken") ?? "",
      }),
    });
    const authorizationState = await authorization.json().catch(() => ({ allowed: false })) as {
      allowed?: boolean;
    };
    if (!authorization.ok || !authorizationState.allowed) {
      return response({ error: "Only the room creator can open a room before its first connection." }, 403, origin);
    }

    const id = env.ROOMS.idFromName(join.value.roomId);
    const roomResponse = await env.ROOMS.get(id).fetch(request);

    if (roomResponse.status === 101) {
      await registry(env, "/activate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomId: join.value.roomId }),
      });
    }

    return roomResponse;
  },
};
