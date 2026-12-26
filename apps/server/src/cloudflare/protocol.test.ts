import { describe, expect, it } from "bun:test";
import { WSRequestSchema } from "@beatsync/shared";
import {
  HARMONY_ROOM_ACTIONS,
  isAllowedOrigin,
  normalizeRoomUsername,
  parseRoomJoin,
} from "./protocol";

describe("Cloudflare room request validation", () => {
  it("accepts the six-digit room code and client identity Harmony sends", () => {
    expect(
      parseRoomJoin(
        new URLSearchParams({
          roomId: "123456",
          username: "Aritra",
          clientId: "client-123",
        }),
      ),
    ).toEqual({
      ok: true,
      value: { roomId: "123456", username: "Aritra", clientId: "client-123" },
    });
  });

  it("rejects malformed room codes and client IDs", () => {
    expect(parseRoomJoin(new URLSearchParams({ roomId: "12345", username: "Alex", clientId: "client-1" })).ok).toBe(false);
    expect(parseRoomJoin(new URLSearchParams({ roomId: "123456", username: "Alex", clientId: "x".repeat(129) })).ok).toBe(false);
  });

  it("strips control characters and normalizes display names", () => {
    expect(normalizeRoomUsername("  Alex\n  B\u0000 ")).toBe("Alex B");
    expect(normalizeRoomUsername("A".repeat(30))).toHaveLength(24);
  });

  it("allows only the Harmony room protocol actions", () => {
    expect(HARMONY_ROOM_ACTIONS.has("NTP_REQUEST")).toBe(true);
    expect(HARMONY_ROOM_ACTIONS.has("PLAY")).toBe(true);
    expect(HARMONY_ROOM_ACTIONS.has("SEEK")).toBe(true);
    expect(HARMONY_ROOM_ACTIONS.has("SET_ROOM_TRANSPORT")).toBe(true);
    expect(HARMONY_ROOM_ACTIONS.has("AUDIO_SOURCE_LOADED")).toBe(true);
    expect(HARMONY_ROOM_ACTIONS.has("ADD_AUDIO_SOURCE")).toBe(true);
    expect(HARMONY_ROOM_ACTIONS.has("SET_ADMIN")).toBe(true);
    expect(HARMONY_ROOM_ACTIONS.has("SET_PLAYBACK_CONTROLS")).toBe(true);
    expect(HARMONY_ROOM_ACTIONS.has("STREAM_MUSIC")).toBe(false);
    expect(HARMONY_ROOM_ACTIONS.has("SET_GLOBAL_VOLUME")).toBe(false);
  });

  it("validates the host-selectable room transport packet", () => {
    expect(WSRequestSchema.safeParse({ type: "SET_ROOM_TRANSPORT", transport: "SERVER" }).success).toBe(true);
    expect(WSRequestSchema.safeParse({ type: "SET_ROOM_TRANSPORT", transport: "PEER" }).success).toBe(true);
    expect(WSRequestSchema.safeParse({ type: "SET_ROOM_TRANSPORT", transport: "LOCAL" }).success).toBe(false);
  });

  it("accepts shared request IDs and requested server execution times for Pause/Seek", () => {
    const requestId = "123e4567-e89b-42d3-a456-426614174000";
    const requestedServerTime = Date.now() + 500;
    expect(WSRequestSchema.safeParse({ type: "PAUSE", audioSource: "aural:track", trackTimeSeconds: 10, requestId, requestedServerTime }).success).toBe(true);
    expect(WSRequestSchema.safeParse({ type: "SEEK", audioSource: "aural:track", trackTimeSeconds: 10, requestId, requestedServerTime }).success).toBe(true);
    expect(WSRequestSchema.safeParse({ type: "SEEK", audioSource: "aural:track", trackTimeSeconds: -1, requestId }).success).toBe(false);
  });

  it("validates an independent timeline seek packet", () => {
    expect(WSRequestSchema.safeParse({
      type: "SEEK",
      audioSource: "aural:opaque-track-reference",
      trackTimeSeconds: 31.5,
    }).success).toBe(true);
    expect(WSRequestSchema.safeParse({
      type: "SEEK",
      audioSource: "aural:opaque-track-reference",
      trackTimeSeconds: -1,
    }).success).toBe(false);
  });

  it("validates the add-song and host permission packets", () => {
    expect(
      WSRequestSchema.safeParse({
        type: "AUDIO_SOURCE_LOADED",
        source: { url: "aural:opaque-track-reference" },
        requestId: "00000000-0000-4000-8000-000000000000",
      }).success,
    ).toBe(true);
    expect(
      WSRequestSchema.safeParse({
        type: "ADD_AUDIO_SOURCE",
        source: { url: "aural:opaque-track-reference" },
      }).success,
    ).toBe(true);
    expect(
      WSRequestSchema.safeParse({
        type: "SET_ADMIN",
        clientId: "listener-2",
        isAdmin: true,
      }).success,
    ).toBe(true);
    expect(
      WSRequestSchema.safeParse({
        type: "SET_PLAYBACK_CONTROLS",
        permissions: "EVERYONE",
      }).success,
    ).toBe(true);
  });

  it("requires a configured exact origin and rejects missing Origin headers", () => {
    expect(isAllowedOrigin("https://auralmusic.vercel.app", "https://auralmusic.vercel.app")).toBe(true);
    expect(isAllowedOrigin("https://evil.example", "https://auralmusic.vercel.app")).toBe(false);
    expect(isAllowedOrigin(null, "https://auralmusic.vercel.app")).toBe(false);
    expect(isAllowedOrigin("https://auralmusic.vercel.app", "")).toBe(false);
    expect(isAllowedOrigin("https://auralmusic.vercel.app.evil.example", "https://auralmusic.vercel.app")).toBe(false);
  });
});
