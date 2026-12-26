import type { ExtractWSRequestFrom } from "@beatsync/shared";
import { sendBroadcast } from "@/utils/responses";
import { requireRoom } from "@/websocket/middlewares";
import type { HandlerFunction } from "@/websocket/types";

export const handleSetRoomTransport: HandlerFunction<ExtractWSRequestFrom["SET_ROOM_TRANSPORT"]> = ({
  ws,
  message,
  server,
}) => {
  const { room } = requireRoom(ws);
  const client = room.getClient(ws.data.clientId);
  if (!client?.isCreator) throw new Error("Only the room host can change playback transport");
  room.setTransportMode(message.transport);
  sendBroadcast({
    server,
    roomId: ws.data.roomId,
    message: {
      type: "ROOM_EVENT",
      event: { type: "SET_ROOM_TRANSPORT", transport: message.transport },
    },
  });
};
