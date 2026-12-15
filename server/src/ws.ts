/** WebSocket /ws 广播封装：下载进度推送，对齐原 download:sync。 */
import type { Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";

let wss: WebSocketServer | null = null;
let heartbeat: NodeJS.Timeout | null = null;

export interface DownloadBroadcast {
  /** 对齐原 MediaDownloadBroadcastPayload 的 full | update */
  syncType: "full" | "update";
  data: any[];
}

export function setupWebSocket(server: Server, gatewayPrefix: string): void {
  wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    let pathname = (req.url ?? "").split("?")[0];
    if (gatewayPrefix && (pathname === gatewayPrefix || pathname.startsWith(gatewayPrefix + "/"))) {
      pathname = pathname.slice(gatewayPrefix.length) || "/";
    }
    if (pathname !== "/ws") {
      socket.destroy();
      return;
    }
    wss!.handleUpgrade(req, socket, head, (client) => wss!.emit("connection", client, req));
  });

  wss.on("connection", (client) => {
    (client as any).isAlive = true;
    client.on("pong", () => {
      (client as any).isAlive = true;
    });
    client.on("error", (err) => console.error("[ws] 客户端错误:", err.message));
    client.on("close", () => console.log("[ws] 客户端断开"));
  });
  wss.on("error", (err) => console.error("[ws] 服务端错误:", err));

  heartbeat = setInterval(() => {
    if (!wss) return;
    for (const client of wss.clients) {
      if ((client as any).isAlive === false) {
        client.terminate();
        continue;
      }
      (client as any).isAlive = false;
      try {
        client.ping();
      } catch {
        /* ignore */
      }
    }
  }, 30_000);
  heartbeat.unref?.();

  console.log("[ws] /ws 已挂载");
}

/**
 * 推送 {type:"download", data:[...], syncType:"full"|"update"}
 * 前端 shim 可直接把 data 交给原 download:sync 回调。
 */
export function broadcastDownload(payload: DownloadBroadcast): void {
  if (!wss) return;
  const message = JSON.stringify({ type: "download", data: payload.data, syncType: payload.syncType });
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      try {
        client.send(message);
      } catch (err) {
        console.error("[ws] 广播失败:", err);
      }
    }
  }
}

export async function closeWebSocket(): Promise<void> {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  if (!wss) return;
  for (const client of wss.clients) {
    try {
      client.terminate();
    } catch {
      /* ignore */
    }
  }
  await new Promise<void>((resolve) => wss!.close(() => resolve()));
  wss = null;
}
