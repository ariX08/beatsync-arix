import { RoomManager, type RoomBackupType } from "../managers/RoomManager";
import { WSRequestSchema } from "@beatsync/shared";
import type {
  ExtractWSRequestFrom,
  PlayActionType,
  PlaybackControlsPermissionsType,
  RoomTransportModeType,
} from "@beatsync/shared";
import {
  HARMONY_ROOM_ACTIONS,
  isAllowedOrigin,
  parseRoomJoin,
  type RoomJoin,
} from "./protocol";

type RoomSocketAttachment = RoomJoin & {
  isAdmin: boolean;
  isCreator: boolean;
};

type HibernatableWebSocket = WebSocket & {
  serializeAttachment(value: RoomSocketAttachment): void;
  deserializeAttachment(): RoomSocketAttachment | null;
};

type DurableObjectStorageLike = {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  deleteAll(): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
};

type DurableObjectStateLike = {
  id: { name?: string | null };
  storage: DurableObjectStorageLike;
  acceptWebSocket(socket: HibernatableWebSocket): void;
  getWebSockets(): HibernatableWebSocket[];
  waitUntil?(promise: Promise<unknown>): void;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
};

type RoomSocketAdapter = {
  data: {
    roomId: string;
    username: string;
    clientId: string;
    isAdmin: boolean;
    isCreator: boolean;
  };
  send(message: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
};

type RoomServerAdapter = {
  publish(topic: string, message: string): void;
};

type RegistryNamespaceLike = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};

type RoomEnv = {
  ALLOWED_ORIGINS?: string;
  ROOM_REGISTRY?: RegistryNamespaceLike;
};

declare const WebSocketPair: {
  new (): { 0: HibernatableWebSocket; 1: HibernatableWebSocket };
};

const ROOM_BACKUP_KEY = "harmony-room-backup:v1";
const ROOM_HOST_CLIENT_KEY = "harmony-room-host-client:v1";
const ROOM_PLAYBACK_PERMISSION_KEY = "harmony-room-playback-permission:v1";
const ROOM_TRANSPORT_MODE_KEY = "harmony-room-transport-mode:v1";
const ROOM_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_CHAT_LENGTH = 500;

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function isValidCloseCode(code: number): boolean {
  return code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code);
}

/**
 * One Durable Object instance represents exactly one six-digit Harmony room.
 *
 * It uses Cloudflare's hibernatable WebSocket API and stores the existing
 * BeatSync RoomManager backup in Durable Object storage. The room engine,
 * queue rules, chat manager, permissions and playback scheduler remain
 * BeatSync's implementation; this class is the Cloudflare transport adapter.
 */
export class HarmonyRoom {
  private roomId: string;
  private room!: RoomManager;
  private readonly ready: Promise<void>;
  private readonly adapters = new Map<HibernatableWebSocket, RoomSocketAdapter>();
  private readonly currentSockets = new Map<string, HibernatableWebSocket>();
  private readonly messageRates = new Map<string, Map<string, { bucket: number; count: number }>>();
  private transportMode: RoomTransportModeType = "SERVER";

  constructor(
    private readonly ctx: DurableObjectStateLike,
    private readonly env: RoomEnv,
  ) {
    this.roomId = this.ctx.id.name ?? "";
    this.ready = this.ctx.blockConcurrencyWhile(async () => {
      await this.hydrateRoom();
    });
  }

  async fetch(request: Request): Promise<Response> {
    await this.ready;

    if (!isAllowedOrigin(request.headers.get("Origin"), this.env.ALLOWED_ORIGINS)) {
      return jsonResponse({ error: "Origin is not allowed" }, 403);
    }

    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return jsonResponse({ error: "Expected a WebSocket upgrade on /ws" }, 426);
    }

    const url = new URL(request.url);
    const join = parseRoomJoin(url.searchParams);
    if (!join.ok) return jsonResponse({ error: join.reason }, 400);

    if (this.roomId && join.value.roomId !== this.roomId) {
      return jsonResponse({ error: "Room routing mismatch" }, 400);
    }
    if (!this.roomId) this.roomId = join.value.roomId;

    const hostAuthorization = await this.authorizeJoin(
      join.value.roomId,
      url.searchParams.get("hostToken") ?? "",
    );
    if (!hostAuthorization.allowed) {
      return jsonResponse({ error: "This room is not open yet. Only its creator can claim the host connection." }, 403);
    }

    const existingSocket = this.currentSockets.get(join.value.clientId);
    if (!existingSocket && this.currentSockets.size >= 40) {
      return jsonResponse({ error: "This room has reached its 40-listener limit." }, 429);
    }

    // Reconnecting with the same client ID replaces the previous transport.
    // RoomManager stores one live connection per client ID, so keeping both
    // sockets would otherwise leave a stale connection receiving broadcasts.
    const previousSocket = this.currentSockets.get(join.value.clientId);
    if (previousSocket) {
      try {
        previousSocket.close(4001, "Replaced by a newer session");
      } catch {
        // The old connection may already be closing.
      }
    }

    // The pending room's one-time host capability is validated by the
    // registry. A guessed room code cannot claim first-connection ownership.
    let hostClientId = await this.ctx.storage.get<string>(ROOM_HOST_CLIENT_KEY);
    if (!hostClientId) {
      const backup = await this.ctx.storage.get<RoomBackupType>(ROOM_BACKUP_KEY);
      const legacyHost =
        backup?.clientDatas.find((entry) => entry.isCreator) ??
        backup?.clientDatas.find((entry) => entry.isAdmin);
      hostClientId = legacyHost?.clientId ??
        (hostAuthorization.creator && this.ctx.getWebSockets().length === 0
          ? join.value.clientId
          : undefined);
      if (!hostClientId) {
        return jsonResponse({ error: "Room creator has not connected yet." }, 403);
      }
      this.room.setCreator(hostClientId);
      await this.ctx.storage.put(ROOM_HOST_CLIENT_KEY, hostClientId);
    }
    const isCreator = hostClientId === join.value.clientId;

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const attachment: RoomSocketAttachment = {
      ...join.value,
      isAdmin: isCreator,
      isCreator,
    };

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment(attachment);

    const adapter = this.createAdapter(server, attachment);
    this.room.addClient(adapter as unknown as Parameters<RoomManager["addClient"]>[0]);
    this.currentSockets.set(join.value.clientId, server);

    // Cancel retention only after the new socket is registered. This ordering
    // prevents a racing old-socket close event from leaving a 24-hour alarm
    // behind while the room is active and should be allowed to hibernate.
    if ((await this.ctx.storage.getAlarm()) !== null) {
      await this.ctx.storage.deleteAlarm();
    }

    this.refreshAttachment(server, attachment);
    this.sendInitialRoomState(adapter);
    this.broadcastClientChange();
    await this.persistRoom();

    return new Response(null, {
      status: 101,
      webSocket: client,
    } as ResponseInit & { webSocket: WebSocket });
  }

  async webSocketMessage(socket: HibernatableWebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.ready;

    const adapter = this.adapterFor(socket);
    if (!adapter) {
      socket.close(1008, "Missing room session");
      return;
    }

    const receivedAt = Date.now();
    let parsed: unknown;

    try {
      const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
      parsed = JSON.parse(raw);
    } catch {
      this.sendError(adapter, "Invalid message format");
      return;
    }

    if (!parsed || typeof parsed !== "object" || !("type" in parsed) || typeof parsed.type !== "string") {
      this.sendError(adapter, "Invalid message format");
      return;
    }

    if (!this.consumeMessageRate(adapter.data.clientId, parsed.type)) {
      this.sendError(adapter, "You are sending room actions too quickly. Please slow down.");
      return;
    }

    this.room.markClientSeen(adapter.data.clientId);

    // Retain BeatSync's low-overhead NTP fast path and the exact response shape.
    if (parsed.type === "NTP_REQUEST") {
      const packet = WSRequestSchema.safeParse(parsed);
      if (!packet.success || packet.data.type !== "NTP_REQUEST") {
        this.sendError(adapter, "Invalid NTP request");
        return;
      }

      this.room.processNTPRequestFrom({
        clientId: adapter.data.clientId,
        clientRTT: packet.data.clientRTT,
        clientCompensationMs: packet.data.clientCompensationMs,
        clientNudgeMs: packet.data.clientNudgeMs,
      });

      adapter.send(
        JSON.stringify({
          type: "NTP_RESPONSE",
          t0: packet.data.t0,
          t1: receivedAt,
          t2: Date.now(),
          probeGroupId: packet.data.probeGroupId,
          probeGroupIndex: packet.data.probeGroupIndex,
        }),
      );
      return;
    }

    if (parsed.type === "RTC_SIGNAL") {
      const signal = parsed as Record<string, unknown>;
      const targetClientId = typeof signal["targetClientId"] === "string" ? signal["targetClientId"] : "";
      const signalType = signal["signalType"];
      const payload = signal["payload"];
      const validClientId = /^[A-Za-z0-9._:-]{1,128}$/.test(targetClientId);
      const validSignalType = signalType === "description" || signalType === "candidate";
      if (!validClientId || targetClientId === adapter.data.clientId || !validSignalType ||
          !payload || typeof payload !== "object" || Array.isArray(payload)) {
        this.sendError(adapter, "Invalid peer connection signal");
        return;
      }

      const serializedPayload = JSON.stringify(payload);
      if (serializedPayload.length > 12_000) {
        this.sendError(adapter, "Peer connection signal is too large");
        return;
      }
      if (signalType === "description") {
        const description = payload as Record<string, unknown>;
        if ((description["type"] !== "offer" && description["type"] !== "answer") ||
            typeof description["sdp"] !== "string" || description["sdp"].length > 10_000) {
          this.sendError(adapter, "Invalid peer connection description");
          return;
        }
      } else {
        const candidate = payload as Record<string, unknown>;
        if (typeof candidate["candidate"] !== "string" || candidate["candidate"].length > 8_000) {
          this.sendError(adapter, "Invalid peer connection candidate");
          return;
        }
      }

      const targetSocket = this.currentSockets.get(targetClientId);
      const targetAdapter = targetSocket ? this.adapterFor(targetSocket) : null;
      if (!targetAdapter || !this.isActiveParticipant(adapter)) {
        this.sendError(adapter, "Peer is not an active participant in this room");
        return;
      }
      targetAdapter.send(JSON.stringify({
        type: "RTC_SIGNAL",
        fromClientId: adapter.data.clientId,
        signalType,
        payload,
      }));
      return;
    }

    if (!HARMONY_ROOM_ACTIONS.has(parsed.type)) {
      this.sendError(adapter, "This action is disabled in Harmony room mode");
      return;
    }

    const requestData = WSRequestSchema.safeParse(parsed);
    if (!requestData.success) {
      this.sendError(adapter, "Invalid room message");
      return;
    }

    try {
      switch (requestData.data.type) {
        case "PLAY": {
          if (!this.canControlPlayback(adapter)) return;
          if (!requestData.data.audioSource.startsWith("aural:")) {
            this.sendError(adapter, "Harmony rooms accept opaque aural: track references only");
            return;
          }
          this.room.initiateAudioSourceLoad(
            requestData.data as PlayActionType,
            adapter.data.clientId,
            this.serverAdapter(),
            { initiatorAlreadyLoaded: false, requireRequestId: true },
          );
          await this.persistRoom();
          return;
        }

        case "AUDIO_SOURCE_LOADED": {
          this.room.processClientLoadedAudioSource(
            adapter.data.clientId,
            this.serverAdapter(),
            requestData.data.requestId,
            requestData.data.source.url,
          );
          // Persist the updated authoritative playback anchor if this was the
          // final readiness acknowledgement that released the common start.
          await this.persistRoom();
          return;
        }

        case "SEEK": {
          if (!this.canControlPlayback(adapter)) return;
          if (!requestData.data.audioSource.startsWith("aural:")) {
            this.sendError(adapter, "Harmony rooms accept opaque aural: track references only");
            return;
          }
          const serverTimeToExecute = this.resolveRequestedExecutionTime(requestData.data.requestedServerTime);
          const success = this.room.updatePlaybackScheduleSeek(requestData.data, serverTimeToExecute);
          if (!success) {
            this.sendError(adapter, "The room could not seek this track in its current playback state");
            return;
          }
          this.broadcast({
            type: "SCHEDULED_ACTION",
            requestId: requestData.data.requestId ?? globalThis.crypto.randomUUID(),
            scheduledAction: requestData.data,
            serverTimeToExecute,
          });
          await this.persistRoom();
          return;
        }

        case "PAUSE": {
          if (!this.canControlPlayback(adapter)) return;
          const serverTimeToExecute = this.resolveRequestedExecutionTime(requestData.data.requestedServerTime);
          const success = this.room.updatePlaybackSchedulePause(requestData.data, serverTimeToExecute);
          if (!success) {
            this.sendError(adapter, "The track is not present in this room queue");
            return;
          }
          this.broadcast({
            type: "SCHEDULED_ACTION",
            requestId: requestData.data.requestId ?? globalThis.crypto.randomUUID(),
            scheduledAction: requestData.data,
            serverTimeToExecute,
          });
          await this.persistRoom();
          return;
        }

        case "SYNC": {
          this.room.syncClient(adapter as unknown as Parameters<RoomManager["syncClient"]>[0]);
          return;
        }

        case "ADD_AUDIO_SOURCE": {
          if (!this.isActiveParticipant(adapter)) return;
          const source = requestData.data.source;
          if (!source.url.startsWith("aural:") || source.url.length > 8192) {
            this.sendError(adapter, "Harmony rooms accept valid opaque aural: track references only");
            return;
          }
          const existing = this.room.getAudioSources();
          if (existing.some((entry) => entry.url === source.url)) {
            this.sendError(adapter, "That song is already in the room queue");
            return;
          }
          if (existing.length >= 100) {
            this.sendError(adapter, "Harmony room queues are limited to 100 entries");
            return;
          }
          const error = this.room.reorderAudioSource([...existing, source]);
          if (error instanceof Error) {
            this.sendError(adapter, error.message);
            return;
          }
          this.broadcast({
            type: "ROOM_EVENT",
            event: { type: "SET_AUDIO_SOURCES", sources: this.room.getAudioSources() },
          });
          await this.persistRoom();
          return;
        }

        case "REORDER_AUDIO_SOURCES": {
          if (!this.canManageQueue(adapter)) return;
          const error = this.room.reorderAudioSource(requestData.data.reorderedAudioSources);
          if (error instanceof Error) {
            this.sendError(adapter, error.message);
            return;
          }
          this.broadcast({
            type: "ROOM_EVENT",
            event: { type: "SET_AUDIO_SOURCES", sources: this.room.getAudioSources() },
          });
          await this.persistRoom();
          return;
        }

        case "SET_ADMIN": {
          const adminRequest = requestData.data as ExtractWSRequestFrom["SET_ADMIN"];
          if (!this.isHost(adapter)) {
            this.sendError(adapter, "Only the room host can manage admin roles");
            return;
          }
          const target = this.room.getClients().find((entry) => entry.clientId === adminRequest.clientId);
          if (!target) {
            this.sendError(adapter, "That participant is no longer in the room");
            return;
          }
          if (target.isCreator && !adminRequest.isAdmin) {
            this.sendError(adapter, "The host must remain an admin");
            return;
          }
          this.room.setAdmin({
            targetClientId: adminRequest.clientId,
            isAdmin: adminRequest.isAdmin,
          });
          this.broadcastClientChange();
          await this.persistRoom();
          return;
        }

        case "SET_PLAYBACK_CONTROLS": {
          if (!this.isHost(adapter)) {
            this.sendError(adapter, "Only the room host can change playback permissions");
            return;
          }
          this.room.setPlaybackControls(requestData.data.permissions);
          this.broadcast({
            type: "ROOM_EVENT",
            event: {
              type: "SET_PLAYBACK_CONTROLS",
              permissions: requestData.data.permissions,
            },
          });
          await this.persistRoom();
          return;
        }

        case "SET_ROOM_TRANSPORT": {
          if (!this.isHost(adapter)) {
            this.sendError(adapter, "Only the room host can change playback transport");
            return;
          }
          this.transportMode = requestData.data.transport;
          await this.ctx.storage.put(ROOM_TRANSPORT_MODE_KEY, this.transportMode);
          this.broadcast({
            type: "ROOM_EVENT",
            event: { type: "SET_ROOM_TRANSPORT", transport: this.transportMode },
          });
          return;
        }

        case "SEND_CHAT_MESSAGE": {
          const text = requestData.data.text.trim();
          if (!text) return;
          if (text.length > MAX_CHAT_LENGTH) {
            this.sendError(adapter, "Room chat messages are limited to 500 characters");
            return;
          }
          const chatMessage = this.room.addChatMessage({
            clientId: adapter.data.clientId,
            text,
          });
          this.broadcast({
            type: "ROOM_EVENT",
            event: {
              type: "CHAT_UPDATE",
              messages: [chatMessage],
              isFullSync: false,
              newestId: this.room.getNewestChatId(),
            },
          });
          await this.persistRoom();
          return;
        }

        case "LIVENESS_PONG":
          return;

        case "NTP_REQUEST":
          return;

        default:
          this.sendError(adapter, "This action is disabled in Harmony room mode");
      }
    } catch (error) {
      console.error("[Cloudflare Harmony room] Message handler failed:", error);
      this.sendError(adapter, "The room server could not process that action");
    }
  }

  async webSocketClose(
    socket: HibernatableWebSocket,
    code: number,
    reason: string,
    _wasClean: boolean,
  ): Promise<void> {
    await this.ready;
    const attachment = socket.deserializeAttachment();
    this.adapters.delete(socket);
    if (attachment && this.currentSockets.get(attachment.clientId) === socket) {
      this.currentSockets.delete(attachment.clientId);
      this.messageRates.delete(attachment.clientId);
      this.room.removeClient(attachment.clientId);
      if (attachment.isCreator && this.transportMode === "PEER") {
        this.transportMode = "SERVER";
        await this.ctx.storage.put(ROOM_TRANSPORT_MODE_KEY, this.transportMode);
        this.broadcast({
          type: "ROOM_EVENT",
          event: { type: "SET_ROOM_TRANSPORT", transport: this.transportMode },
        });
      }
      this.broadcastClientChange();
      await this.persistRoom();

      const remaining = this.ctx.getWebSockets().filter((candidate) => candidate !== socket);
      if (remaining.length === 0) {
        await this.ctx.storage.setAlarm(Date.now() + ROOM_RETENTION_MS);
        await this.updateRegistry("/empty", { roomId: this.roomId });
      }
    }

    try {
      if (isValidCloseCode(code)) socket.close(code, reason);
      else socket.close();
    } catch {
      // The peer may already have gone away.
    }
  }

  async webSocketError(socket: HibernatableWebSocket, _error: unknown): Promise<void> {
    await this.ready;
    const attachment = socket.deserializeAttachment();
    this.adapters.delete(socket);
    if (attachment && this.currentSockets.get(attachment.clientId) === socket) {
      this.currentSockets.delete(attachment.clientId);
      this.messageRates.delete(attachment.clientId);
      this.room.removeClient(attachment.clientId);
      if (attachment.isCreator && this.transportMode === "PEER") {
        this.transportMode = "SERVER";
        await this.ctx.storage.put(ROOM_TRANSPORT_MODE_KEY, this.transportMode);
        this.broadcast({
          type: "ROOM_EVENT",
          event: { type: "SET_ROOM_TRANSPORT", transport: this.transportMode },
        });
      }
      this.broadcastClientChange();
      await this.persistRoom();

      const remaining = this.ctx.getWebSockets().filter((candidate) => candidate !== socket);
      if (remaining.length === 0) {
        await this.ctx.storage.setAlarm(Date.now() + ROOM_RETENTION_MS);
        await this.updateRegistry("/empty", { roomId: this.roomId });
      }
    }
    try {
      socket.close(1011, "WebSocket error");
    } catch {
      // The connection is already gone.
    }
  }

  async alarm(): Promise<void> {
    await this.ready;
    if (this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.deleteAll();
      // The object may still be resident immediately after the alarm. Reset
      // its in-memory manager too, otherwise a rejoin before eviction could
      // resurrect data that the retention alarm just removed.
      this.adapters.clear();
      this.currentSockets.clear();
      this.messageRates.clear();
      this.room = this.createRoomManager();
      await this.updateRegistry("/room/" + this.roomId, undefined, "DELETE");
    }
  }

  private async authorizeJoin(roomId: string, hostToken: string): Promise<{ allowed: boolean; creator: boolean }> {
    const namespace = this.env.ROOM_REGISTRY;
    if (!namespace) return { allowed: false, creator: false };
    try {
      const stub = namespace.get(namespace.idFromName("harmony-room-registry-v1"));
      const response = await stub.fetch(new Request("https://room-registry.internal/authorize-join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ roomId, hostToken }),
      }));
      const result = await response.json() as { allowed?: boolean; creator?: boolean };
      return {
        allowed: response.ok && result.allowed === true,
        creator: response.ok && result.creator === true,
      };
    } catch (error) {
      console.error("[Cloudflare Harmony room] Host authorization failed:", error);
      return { allowed: false, creator: false };
    }
  }

  private consumeMessageRate(clientId: string, action: string): boolean {
    if (action === "NTP_REQUEST" || action === "LIVENESS_PONG") return true;

    const policy: Record<string, { maximum: number; windowMs: number }> = {
      SEND_CHAT_MESSAGE: { maximum: 10, windowMs: 60_000 },
      ADD_AUDIO_SOURCE: { maximum: 12, windowMs: 60_000 },
      REORDER_AUDIO_SOURCES: { maximum: 20, windowMs: 60_000 },
      PLAY: { maximum: 30, windowMs: 60_000 },
      PAUSE: { maximum: 30, windowMs: 60_000 },
      SEEK: { maximum: 90, windowMs: 60_000 },
      RTC_SIGNAL: { maximum: 120, windowMs: 60_000 },
      SET_ADMIN: { maximum: 10, windowMs: 60_000 },
      SET_PLAYBACK_CONTROLS: { maximum: 10, windowMs: 60_000 },
      SET_ROOM_TRANSPORT: { maximum: 10, windowMs: 60_000 },
      SYNC: { maximum: 20, windowMs: 60_000 },
      AUDIO_SOURCE_LOADED: { maximum: 60, windowMs: 60_000 },
    };
    const limit = policy[action];
    if (!limit) return false;

    const bucket = Math.floor(Date.now() / limit.windowMs);
    let actions = this.messageRates.get(clientId);
    if (!actions) {
      actions = new Map();
      this.messageRates.set(clientId, actions);
    }

    const current = actions.get(action);
    if (current?.bucket === bucket && current.count >= limit.maximum) return false;
    actions.set(action, {
      bucket,
      count: current?.bucket === bucket ? current.count + 1 : 1,
    });
    return true;
  }

  private async updateRegistry(
    path: string,
    body?: Record<string, unknown>,
    method: "POST" | "DELETE" = "POST",
  ): Promise<void> {
    const namespace = this.env.ROOM_REGISTRY;
    if (!namespace) return;
    try {
      const stub = namespace.get(namespace.idFromName("harmony-room-registry-v1"));
      await stub.fetch(new Request("https://room-registry.internal" + path, {
        method,
        ...(body ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        } : {}),
      }));
    } catch (error) {
      console.error("[Cloudflare Harmony room] Registry update failed:", error);
    }
  }

  private createRoomManager(): RoomManager {
    return new RoomManager(this.roomId, undefined, undefined, {
      harmonyMode: true,
      heartbeatChecks: false,
      onDeferredPlaybackScheduled: () => {
        const persistence = this.persistRoom().catch((error) => {
          console.error("[Cloudflare Harmony room] Deferred playback persistence failed:", error);
        });
        // Durable Object pending I/O already prevents eviction. waitUntil is
        // used when available to make this timer-originated write explicit.
        this.ctx.waitUntil?.(persistence);
      },
    });
  }

  private async hydrateRoom(): Promise<void> {
    const attachedSockets = this.ctx.getWebSockets().map((socket) => ({
      socket,
      attachment: socket.deserializeAttachment(),
    }));

    if (!this.roomId && attachedSockets.length > 0) {
      this.roomId = attachedSockets[0]!.attachment?.roomId ?? "";
    }
    if (!this.roomId) {
      throw new Error("Cloudflare Durable Object must be addressed with idFromName(roomId)");
    }

    this.room = this.createRoomManager();

    const backup = await this.ctx.storage.get<RoomBackupType>(ROOM_BACKUP_KEY);
    if (backup) {
      this.room.restoreClientData(backup.clientDatas);
      this.room.setAudioSources(backup.audioSources);
      this.room.restorePlaybackState(backup.playbackState);
      if (backup.chat) this.room.restoreChatHistory(backup.chat);
    }
    const savedPermission = await this.ctx.storage.get<PlaybackControlsPermissionsType>(
      ROOM_PLAYBACK_PERMISSION_KEY,
    );
    if (savedPermission === "ADMIN_ONLY" || savedPermission === "EVERYONE") {
      this.room.setPlaybackControls(savedPermission);
    }
    const savedTransportMode = await this.ctx.storage.get<unknown>(ROOM_TRANSPORT_MODE_KEY);
    this.transportMode = savedTransportMode === "PEER" ? "PEER" : "SERVER";

    // Restore admins first so the first-connected-client rule does not transfer
    // room ownership to an arbitrary participant after Durable Object hibernation.
    attachedSockets.sort((a, b) => Number(Boolean(b.attachment?.isAdmin)) - Number(Boolean(a.attachment?.isAdmin)));

    for (const entry of attachedSockets) {
      if (!entry.attachment || entry.attachment.roomId !== this.roomId) continue;
      const adapter = this.createAdapter(entry.socket, entry.attachment);
      this.currentSockets.set(entry.attachment.clientId, entry.socket);
      this.room.addClient(adapter as unknown as Parameters<RoomManager["addClient"]>[0]);
      this.refreshAttachment(entry.socket, entry.attachment);
    }
  }

  private createAdapter(
    socket: HibernatableWebSocket,
    attachment: RoomSocketAttachment,
  ): RoomSocketAdapter {
    const existing = this.adapters.get(socket);
    if (existing) return existing;

    const adapter: RoomSocketAdapter = {
      data: {
        roomId: attachment.roomId,
        username: attachment.username,
        clientId: attachment.clientId,
        isAdmin: attachment.isAdmin,
        isCreator: attachment.isCreator,
      },
      send: (message) => socket.send(message),
      close: (code, reason) => socket.close(code, reason),
      terminate: () => socket.close(1011, "Connection terminated by room server"),
    };
    this.adapters.set(socket, adapter);
    return adapter;
  }

  private adapterFor(socket: HibernatableWebSocket): RoomSocketAdapter | null {
    const existing = this.adapters.get(socket);
    if (existing) return existing;
    const attachment = socket.deserializeAttachment();
    if (!attachment || attachment.roomId !== this.roomId) return null;
    return this.createAdapter(socket, attachment);
  }

  private refreshAttachment(socket: HibernatableWebSocket, previous: RoomSocketAttachment): void {
    const client = this.room.getClients().find((entry) => entry.clientId === previous.clientId);
    const next: RoomSocketAttachment = {
      ...previous,
      isAdmin: client?.isAdmin ?? previous.isAdmin,
      isCreator: client?.isCreator ?? previous.isCreator,
    };
    socket.serializeAttachment(next);
    const adapter = this.adapters.get(socket);
    if (adapter) {
      adapter.data.isAdmin = next.isAdmin;
      adapter.data.isCreator = next.isCreator;
    }
  }

  private sendInitialRoomState(socket: RoomSocketAdapter): void {
    const state = this.room.getState();
    const playback = this.room.getPlaybackState();

    if (state.audioSources.length > 0) {
      this.sendToClient(socket, {
        type: "ROOM_EVENT",
        event: {
          type: "SET_AUDIO_SOURCES",
          sources: state.audioSources,
          currentAudioSource: playback.audioSource || undefined,
        },
      });
    }

    // A paused room has no future SCHEDULED_ACTION. Send its retained track
    // and seek position explicitly so late joiners and reconnecting clients
    // restore the same paused state instead of appearing to have an empty deck.
    if (playback.type === "paused" && playback.audioSource) {
      this.sendToClient(socket, {
        type: "ROOM_EVENT",
        event: {
          type: "PLAYBACK_SNAPSHOT",
          audioSource: playback.audioSource,
          trackTimeSeconds: playback.trackPositionSeconds,
        },
      });
    }

    this.sendToClient(socket, {
      type: "ROOM_EVENT",
      event: {
        type: "SET_PLAYBACK_CONTROLS",
        permissions: this.room.getPlaybackControlsPermissions(),
      },
    });
    this.sendToClient(socket, {
      type: "ROOM_EVENT",
      event: {
        type: "SET_ROOM_TRANSPORT",
        transport: this.transportMode,
      },
    });

    const now = Date.now();
    this.sendToClient(socket, {
      type: "SCHEDULED_ACTION",
      serverTimeToExecute: now,
      scheduledAction: { type: "GLOBAL_VOLUME_CONFIG", volume: state.globalVolume, rampTime: 0.1 },
    });
    this.sendToClient(socket, {
      type: "SCHEDULED_ACTION",
      serverTimeToExecute: now,
      scheduledAction: { type: "METRONOME_CONFIG", enabled: this.room.getIsMetronomeEnabled() },
    });
    this.sendToClient(socket, {
      type: "SCHEDULED_ACTION",
      serverTimeToExecute: now,
      scheduledAction: { type: "LOW_PASS_CONFIG", freq: state.lowPassFreq, rampTime: 0.05 },
    });

    const messages = this.room.getFullChatHistory();
    if (messages.length > 0) {
      this.sendToClient(socket, {
        type: "ROOM_EVENT",
        event: {
          type: "CHAT_UPDATE",
          messages,
          isFullSync: true,
          newestId: this.room.getNewestChatId(),
        },
      });
    }

    this.sendToClient(socket, {
      type: "ROOM_EVENT",
      event: {
        type: "CLIENT_CHANGE",
        clients: this.room.getClients(),
      },
    });
  }

  private resolveRequestedExecutionTime(requestedServerTime?: number): number {
    const now = Date.now();
    if (Number.isFinite(requestedServerTime) && requestedServerTime! >= now - 2_000 && requestedServerTime! <= now + 2_000) {
      return requestedServerTime!;
    }
    return this.room.getScheduledExecutionTime();
  }

  private isActiveParticipant(socket: RoomSocketAdapter): boolean {
    return this.room.getClients().some((entry) => entry.clientId === socket.data.clientId);
  }

  private isHost(socket: RoomSocketAdapter): boolean {
    return this.room.getClients().some(
      (entry) => entry.clientId === socket.data.clientId && entry.isCreator,
    );
  }

  private canManageQueue(socket: RoomSocketAdapter): boolean {
    const admin = this.room.getClients().some(
      (entry) => entry.clientId === socket.data.clientId && entry.isAdmin,
    );
    if (!admin) this.sendError(socket, "Only room admins can rearrange the shared queue");
    return admin;
  }

  private canControlPlayback(socket: RoomSocketAdapter): boolean {
    const client = this.room.getClients().find((entry) => entry.clientId === socket.data.clientId);
    const allowed = Boolean(
      client &&
        (this.room.getPlaybackControlsPermissions() === "EVERYONE" || client.isAdmin),
    );
    if (!allowed) {
      this.sendError(socket, "Playback is restricted to room admins. Ask the host to enable everyone");
    }
    return allowed;
  }

  private broadcastClientChange(): void {
    this.broadcast({
      type: "ROOM_EVENT",
      event: {
        type: "CLIENT_CHANGE",
        clients: this.room.getClients(),
      },
    });
  }

  private sendError(socket: RoomSocketAdapter, message: string): void {
    this.sendToClient(socket, { type: "ERROR", message });
  }

  private sendToClient(socket: RoomSocketAdapter, message: unknown): void {
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // A disconnected socket is removed by the close/error event.
    }
  }

  private broadcast(message: unknown): void {
    this.broadcastRaw(this.roomId, JSON.stringify(message));
  }

  private broadcastRaw(topic: string, serialized: string): void {
    if (topic !== this.roomId) return;
    for (const socket of this.ctx.getWebSockets()) {
      try {
        if (socket.readyState === WebSocket.OPEN) socket.send(serialized);
      } catch {
        // A failed send is cleaned up by the WebSocket close/error event.
      }
    }
  }

  private serverAdapter(): Parameters<RoomManager["executeImmediatePlay"]>[1] {
    const server: RoomServerAdapter = {
      publish: (topic, message) => this.broadcastRaw(topic, message),
    };
    return server as unknown as Parameters<RoomManager["executeImmediatePlay"]>[1];
  }

  private async persistRoom(): Promise<void> {
    await this.ctx.storage.put(ROOM_BACKUP_KEY, this.room.createBackup());
    await this.ctx.storage.put(
      ROOM_PLAYBACK_PERMISSION_KEY,
      this.room.getPlaybackControlsPermissions(),
    );
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment();
      if (attachment) this.refreshAttachment(socket, attachment);
    }
  }
}
