import type { RoomMode } from "./protocol";

export const LOCAL_SOCKET_PATH = "/socket.io";

export function resolveRoomMode(mode: RoomMode, isVercel: boolean): RoomMode {
  return isVercel && mode === "lan" ? "online" : mode;
}
