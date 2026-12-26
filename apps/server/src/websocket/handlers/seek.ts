import type { ExtractWSRequestFrom } from "@beatsync/shared";
import { sendBroadcast } from "@/utils/responses";
import { requireCanMutate } from "@/websocket/middlewares";
import type { HandlerFunction } from "@/websocket/types";

export const handleSeek: HandlerFunction<ExtractWSRequestFrom["SEEK"]> = ({ ws, message, server }) => {
  const { room } = requireCanMutate(ws);
  const now = Date.now();
  const requested = message.requestedServerTime;
  const serverTimeToExecute = Number.isFinite(requested) && requested! >= now - 2_000 && requested! <= now + 2_000
    ? requested!
    : room.getScheduledExecutionTime();
  const success = room.updatePlaybackScheduleSeek(message, serverTimeToExecute);

  if (!success) {
    console.warn(`Room seek rejected for track: ${message.audioSource}`);
    return;
  }

  sendBroadcast({
    server,
    roomId: ws.data.roomId,
    message: {
      type: "SCHEDULED_ACTION",
      requestId: message.requestId ?? globalThis.crypto.randomUUID(),
      scheduledAction: message,
      serverTimeToExecute,
    },
  });
};
