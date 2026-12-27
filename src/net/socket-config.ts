import type { RoomMode } from "./protocol";

export const LOCAL_SOCKET_PATH = "/socket.io";
export const VERCEL_SOCKET_PATH = "/api/socket-io/socket.io";

export function resolveRoomMode(mode: RoomMode, isVercel: boolean): RoomMode {
  return isVercel && mode === "lan" ? "online" : mode;
}
