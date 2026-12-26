import type { ExtractWSRequestFrom } from "@beatsync/shared";
import { requireRoom } from "@/websocket/middlewares";
import type { HandlerFunction } from "@/websocket/types";

export const handleAudioSourceLoaded: HandlerFunction<ExtractWSRequestFrom["AUDIO_SOURCE_LOADED"]> = ({
  ws,
  message,
  server,
}) => {
  const { room } = requireRoom(ws);

  // Acknowledgements may be tied to a specific prepared source generation.
  room.processClientLoadedAudioSource(
    ws.data.clientId,
    server,
    message.requestId,
    message.source.url,
  );
};
