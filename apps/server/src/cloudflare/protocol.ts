export type RoomJoin = {
  roomId: string;
  username: string;
  clientId: string;
};

export type RoomJoinResult =
  | { ok: true; value: RoomJoin }
  | { ok: false; reason: string };

const ROOM_ID_PATTERN = /^\d{6}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const HARMONY_ROOM_ACTIONS = new Set([
  "PLAY",
  "SEEK",
  "SET_ROOM_TRANSPORT",
  "RTC_SIGNAL",
  "AUDIO_SOURCE_LOADED",
  "PAUSE",
  "SYNC",
  "REORDER_AUDIO_SOURCES",
  "ADD_AUDIO_SOURCE",
  "SET_ADMIN",
  "SET_PLAYBACK_CONTROLS",
  "SEND_CHAT_MESSAGE",
  "LIVENESS_PONG",
  "NTP_REQUEST",
]);

export function normalizeRoomUsername(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 24);
}

export function parseRoomJoin(searchParams: URLSearchParams): RoomJoinResult {
  const roomId = searchParams.get("roomId")?.trim() ?? "";
  const username = normalizeRoomUsername(searchParams.get("username") ?? "");
  const clientId = searchParams.get("clientId")?.trim() ?? "";

  if (!ROOM_ID_PATTERN.test(roomId)) {
    return { ok: false, reason: "roomId must be a six-digit room code" };
  }
  if (!username) {
    return { ok: false, reason: "username is required" };
  }
  if (!CLIENT_ID_PATTERN.test(clientId)) {
    return { ok: false, reason: "clientId is missing or invalid" };
  }

  return { ok: true, value: { roomId, username, clientId } };
}

/**
 * ALLOWED_ORIGINS is an exact-origin allowlist. Missing Origin headers and an
 * empty allowlist fail closed; browser Origin is an anti-abuse boundary, not
 * user authentication, so creation is also protected by Turnstile and limits.
 */
export function isAllowedOrigin(origin: string | null, configuredOrigins?: string): boolean {
  if (!origin || !configuredOrigins?.trim()) return false;

  const allowlist = configuredOrigins
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (allowlist.length === 0) return false;

  try {
    const parsed = new URL(origin);
    if (parsed.origin !== origin || parsed.username || parsed.password) return false;
    return allowlist.includes(parsed.origin);
  } catch {
    return false;
  }
}
