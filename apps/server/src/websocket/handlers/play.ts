import type { ExtractWSRequestFrom } from "@beatsync/shared";
import { IS_DEMO_MODE, IS_HARMONY_MODE } from "@/demo";
import { requireCanMutate } from "@/websocket/middlewares";
import type { HandlerFunction } from "@/websocket/types";

export const handlePlay: HandlerFunction<ExtractWSRequestFrom["PLAY"]> = ({ ws, message, server }) => {
  const { room } = requireCanMutate(ws);

  if (IS_DEMO_MODE || (IS_HARMONY_MODE && message.audioSource.startsWith("aural:"))) {
    // Harmony clients own playback through their YouTube IFrame. The server
    // only schedules and broadcasts the command; it never loads or relays audio.
    room.executeImmediatePlay(message, server);
    return;
  }

  if (IS_HARMONY_MODE) {
    console.warn(`Rejected non-Harmony source in Harmony room mode: ${message.audioSource}`);
    return;
  }

  // Existing BeatSync mode waits for every client to load the source before play.
  room.initiateAudioSourceLoad(message, ws.data.clientId, server);
};
