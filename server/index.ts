import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { Server } from "socket.io";
import { VERCEL_SOCKET_PATH } from "../src/net/socket-config";
import { InMemoryRoomStore } from "./room-store";
import { findLanAddress, registerRoomHandlers } from "./room-server";

const app = express();
const httpServer = createServer(app);
const port = Number(process.env.PORT ?? 3001);
const isProduction = process.env.NODE_ENV === "production";
const root = path.dirname(fileURLToPath(import.meta.url));
const store = new InMemoryRoomStore();
const io = new Server(httpServer, {
  ...(isProduction ? { path: VERCEL_SOCKET_PATH } : {}),
});

app.get("/health", (_request, response) => response.json({ status: "ok" }));

if (isProduction) {
  const distPath = path.resolve(root, "..", "dist");
  app.use(express.static(distPath));
  app.get("*", (_request, response) => response.sendFile(path.join(distPath, "index.html")));
}

registerRoomHandlers(io, store, {
  target: "local",
  appPort: process.env.APP_PORT ?? (isProduction ? String(port) : "5173"),
  lanAddress: findLanAddress(),
});

httpServer.listen(port, "0.0.0.0", () => {
  console.log(`UNO Table server listening on 0.0.0.0:${port}`);
});
