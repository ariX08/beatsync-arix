import type { ExtractWSRequestFrom } from "@beatsync/shared";
import { sendBroadcast } from "@/utils/responses";
import { requireCanMutate } from "@/websocket/middlewares";
import type { HandlerFunction } from "@/websocket/types";

export const handlePause: HandlerFunction<ExtractWSRequestFrom["PAUSE"]> = ({ ws, message, server }) => {
  const { room } = requireCanMutate(ws);

  // Accept a bounded NTP-aligned target for peer-fast Pause; otherwise keep
  // BeatSync's adaptive scheduling delay.
  const now = Date.now();
  const requested = message.requestedServerTime;
  const serverTimeToExecute = Number.isFinite(requested) && requested! >= now - 2_000 && requested! <= now + 2_000
    ? requested!
    : room.getScheduledExecutionTime();

  // Update playback state
  const success = room.updatePlaybackSchedulePause(message, serverTimeToExecute);

  if (!success) {
    // Track doesn't exist, don't broadcast the pause command
    console.warn(`Pause command rejected - track not in queue: ${message.audioSource}`);
    return;
  }

  sendBroadcast({
    server,
    roomId: ws.data.roomId,
    message: {
      type: "SCHEDULED_ACTION",
      requestId: message.requestId ?? globalThis.crypto.randomUUID(),
      scheduledAction: message,
      serverTimeToExecute: serverTimeToExecute,
      // Dynamic delay based on actual client RTTs
    },
  });
};
