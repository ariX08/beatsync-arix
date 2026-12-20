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

export function isAllowedOrigin(origin: string | null, configuredOrigins?: string): boolean {
  const allowlist = (configuredOrigins ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

  if (allowlist.length === 0 || !origin) return true;
  return allowlist.includes(origin);
}
