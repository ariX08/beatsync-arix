import type { ExtractWSRequestFrom } from "@beatsync/shared";
import { sendBroadcast } from "@/utils/responses";
import { requireCanMutate } from "@/websocket/middlewares";
import type { HandlerFunction } from "@/websocket/types";

/**
 * The legacy Bun transport keeps this operation admin-only. Harmony's
 * Cloudflare room adapter exposes its separate participant-add action.
 */
export const handleAddAudioSource: HandlerFunction<ExtractWSRequestFrom["ADD_AUDIO_SOURCE"]> = ({
  ws,
  message,
  server,
}) => {
  const { room } = requireCanMutate(ws);
  const current = room.getAudioSources();
  if (current.some((source) => source.url === message.source.url)) return;
  if (current.length >= 100) return;

  room.addAudioSource(message.source);
  sendBroadcast({
    server,
    roomId: ws.data.roomId,
    message: {
      type: "ROOM_EVENT",
      event: { type: "SET_AUDIO_SOURCES", sources: room.getAudioSources() },
    },
  });
};
