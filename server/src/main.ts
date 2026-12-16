/**
 * Biu音乐 headless Node 服务入口。
 * - 仅监听 Unix Socket（SOCKET_PATH），不监听 TCP。
 * - 静态资源托管（WWW_DIR，兼容网关保留/剥离 GATEWAY_PREFIX，SPA fallback）。
 * - /health、--healthcheck <socket> 探针、WS /ws、全部 /api 路由。
 * - SIGTERM 优雅退出。
 */
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import net from "node:net";
import path from "node:path";

// config 必须最先导入：它在模块初始化时注入 ESM bundle 所需的全局 require shim
import { getConfig, type AppConfig, type HandlerResult, type RouteContext } from "./config";
import { handleBiliProxy } from "./bili-proxy";
import { flushCookieJar, injectAuthCookie, handleCookieRoute, stopCookieTimers } from "./cookie";
import { getDownloadQueue, handleDownloadRoute, probeFfmpeg } from "./download";
import { handleLyricsRoute } from "./lyrics";
import { handleMediaProxy } from "./media-proxy";
import { handleSettingsRoute } from "./settings";
import { handleStoreRoute } from "./store";
import { closeWebSocket, setupWebSocket } from "./ws";

const VERSION = "1.0.0"; // 与 manifest.version 保持一致（bundle 后不依赖外部 package.json）

// 兜底：Node 22 默认把未处理的 Promise rejection 当未捕获异常，直接结束进程，
// 表现就是点「继续下载」后整个应用 502/退出。队列内 abort 已在 download.ts 消化，
// 这里只记录其它漏网 rejection，保证 NAS 上的服务不因单个异步错误整体下线。
process.on("unhandledRejection", (reason) => {
  console.error("[main] unhandledRejection:", reason);
});

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".mp3": "audio/mpeg",
  ".txt": "text/plain; charset=utf-8",
};

/* ----------------------------- healthcheck ------------------------------- */

function probeHealth(socketPath: string, timeoutMs = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let buffer = "";
    let client: net.Socket;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      try {
        client.destroy();
      } catch {
        /* ignore */
      }
      resolve(ok);
    };

    try {
      client = net.connect(socketPath);
    } catch (err) {
      console.error("[healthcheck] 无法发起连接:", err);
      resolve(false);
      return;
    }
    client.setTimeout(timeoutMs);
    client.on("connect", () => {
      client.write("GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    });
    client.on("data", (chunk) => {
      buffer += chunk.toString();
      if (!buffer.includes("\r\n\r\n") && !buffer.includes("\n\n")) return;
      const statusLine = buffer.split(/\r?\n/)[0] ?? "";
      finish(/\b200\b/.test(statusLine) && /"ok"\s*:\s*true/.test(buffer));
    });
    client.on("error", (err) => {
      console.error("[healthcheck] 连接 socket 失败:", err.message);
      finish(false);
    });
    client.on("timeout", () => {
      console.error("[healthcheck] 连接超时:", socketPath);
      finish(false);
    });
    client.on("close", () => finish(/\b200\b/.test(buffer) && /"ok"\s*:\s*true/.test(buffer)));
  });
}

/* ------------------------------ http helpers ----------------------------- */

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body ?? {});
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(text),
    "Cache-Control": "no-store",
  });
  res.end(text);
}

function sendResult(res: ServerResponse, result: HandlerResult): void {
  const status = result.status ?? 200;
  if (result.contentType !== undefined || typeof result.body === "string") {
    const text = typeof result.body === "string" ? result.body : JSON.stringify(result.body ?? {});
    res.writeHead(status, { "Content-Type": result.contentType ?? "application/json; charset=utf-8" });
    res.end(text);
    return;
  }
  sendJson(res, status, result.body ?? { ok: true });
}

function readJsonBody(req: IncomingMessage): Promise<any> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        reject(new Error("请求体超过 4MB 限制"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve(undefined);
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`请求体不是合法 JSON: ${(err as Error).message}`));
      }
    });
    req.on("error", reject);
  });
}

function stripPrefix(pathname: string, prefix: string): string {
  if (prefix && prefix !== "/" && (pathname === prefix || pathname.startsWith(prefix + "/"))) {
    return pathname.slice(prefix.length) || "/";
  }
  return pathname;
}

function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string, cfg: AppConfig): void {
  const root = path.resolve(cfg.wwwDir);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch (err) {
    res.writeHead(400);
    res.end("Bad Request");
    return;
  }
  const rel = decoded.replace(/^\/+/, "");
  let filePath = path.resolve(root, rel || "index.html");

  // 路径穿越防护
  if (filePath !== root && !filePath.startsWith(root + path.sep)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  try {
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(root, "index.html"); // SPA fallback
    }
  } catch {
    filePath = path.join(root, "index.html");
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    console.error(`[static] 找不到静态资源: ${pathname} -> ${filePath}`);
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    "Content-Type": MIME[ext] ?? "application/octet-stream",
    "Cache-Control": ext === ".html" ? "no-cache" : "public, max-age=3600",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on("error", (err) => {
    console.error(`[static] 读取静态资源失败: ${filePath}`, err);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  });
  stream.pipe(res);
}

/* --------------------------------- server -------------------------------- */

async function bootstrap(): Promise<void> {
  const cfg = getConfig(); // 下载目录校验失败时抛错，由外层 catch 处理并 exit(1)

  const server = http.createServer((req, res) => {
    handleRequest(req, res, cfg).catch((err) => {
      console.error("[http] 未捕获的请求错误:", err);
      if (!res.headersSent) sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      else res.end();
    });
  });

  prepareSocket(cfg.socketPath);
  server.on("error", (err) => {
    console.error("[http] 服务监听失败:", err);
    process.exit(1);
  });
  server.listen(cfg.socketPath, () => {
    console.log(`[main] Biu音乐服务已启动 version=${VERSION} socket=${cfg.socketPath}`);
  });

  // 关键：socket 先行监听（cmd/main 健康探活只认 socket 就绪）。
  // 这些初始化绝不能阻塞 listen：注入匿名风控 cookie（内部吞掉可恢复错误，各 8s 超时）、
  // WS 与断点续传恢复均放后台/监听后执行。
  setupWebSocket(server, cfg.gatewayPrefix);
  getDownloadQueue(); // 恢复断点续传任务并广播 full
  void injectAuthCookie();
  // FFmpeg 启动自检：仅日志，不阻断启动（下载时才真正依赖 ffmpeg）
  void probeFfmpeg().then((r) => {
    if (r.ok) console.log(`[main] ffmpeg 就绪: version=${r.version} path=${r.path} source=${r.source}`);
    else console.warn(`[main] ffmpeg 自检失败: ${r.error}${r.path ? ` (path=${r.path})` : ""}`);
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[main] 收到 ${signal}，开始优雅退出`);
    const forceTimer = setTimeout(() => {
      console.error("[main] 优雅退出超时，强制退出");
      process.exit(1);
    }, 8_000);
    forceTimer.unref?.();
    try {
      getDownloadQueue().shutdown();
      stopCookieTimers();
      flushCookieJar();
      await closeWebSocket();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        if (fs.existsSync(cfg.socketPath)) fs.unlinkSync(cfg.socketPath);
      } catch (err) {
        console.error(`[main] 删除 socket 失败: ${cfg.socketPath}`, err);
      }
      clearTimeout(forceTimer);
      console.log("[main] 已安全退出");
      process.exit(0);
    } catch (err) {
      console.error("[main] 优雅退出失败:", err);
      process.exit(1);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

function prepareSocket(socketPath: string): void {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  try {
    const st = fs.lstatSync(socketPath);
    if (st.isSymbolicLink()) {
      throw new Error(`socket 路径是符号链接，拒绝删除: ${socketPath}`);
    }
    fs.unlinkSync(socketPath);
    console.log(`[main] 清理残留 socket: ${socketPath}`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, cfg: AppConfig): Promise<void> {
  const requestUrl = new URL(req.url ?? "/", "http://localhost");
  // 无尾斜杠的挂载前缀归一化到带斜杠（/app/wood3n_biu -> /app/wood3n_biu/），保证页面上
  // 任何残留的相对路径都以 /app/wood3n_biu/ 为基准解析，而非丢失末段
  if (cfg.gatewayPrefix && requestUrl.pathname === cfg.gatewayPrefix) {
    res.writeHead(302, { Location: `${cfg.gatewayPrefix}/` });
    res.end();
    return;
  }
  const pathname = stripPrefix(requestUrl.pathname, cfg.gatewayPrefix);
  const method = (req.method ?? "GET").toUpperCase();

  // 网关注入的用户身份：仅记录，不做多用户隔离（单实例单账号）
  const trimUserId = req.headers["x-trim-userid"];
  if (trimUserId && process.env.BIU_DEBUG_USER === "1") console.log("[http] X-Trim-Userid:", trimUserId);

  if (pathname === "/health" && method === "GET") {
    sendJson(res, 200, { ok: true, version: VERSION });
    return;
  }
  if (pathname === "/api/version" && method === "GET") {
    sendJson(res, 200, { version: VERSION });
    return;
  }
  // B站 CDN 音频流：浏览器直连会 CORS/403，必须由服务端带 bilibili Referer 转发并支持 Range。
  if (await handleMediaProxy(req, res, requestUrl, pathname)) return;
  // FFmpeg 生效状态：设置页展示当前实际使用的路径/版本/来源（v1.0.7）
  if (pathname === "/api/system/ffmpeg" && method === "GET") {
    sendJson(res, 200, await probeFfmpeg());
    return;
  }

  let body: any;
  if (["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
    try {
      body = await readJsonBody(req);
    } catch (err) {
      sendJson(res, 400, { error: (err as Error).message });
      return;
    }
  }

  const ctx: RouteContext = { method, pathname, url: requestUrl, body };
  const handlers = [
    handleStoreRoute,
    handleCookieRoute,
    handleSettingsRoute,
    handleBiliProxy,
    handleLyricsRoute,
    handleDownloadRoute,
  ];
  for (const handler of handlers) {
    const result = await handler(ctx);
    if (result) {
      sendResult(res, result);
      return;
    }
  }

  if (method === "GET" || method === "HEAD") {
    serveStatic(req, res, pathname, cfg);
    return;
  }
  sendJson(res, 404, { error: "Not Found" });
}

/* ---------------------------------- entry --------------------------------- */

const args = process.argv.slice(2);
const healthIndex = args.indexOf("--healthcheck");
if (healthIndex !== -1) {
  const socketPath = args[healthIndex + 1];
  if (!socketPath) {
    console.error("[healthcheck] 用法: node biu-server.mjs --healthcheck <socket>");
    process.exit(1);
  }
  probeHealth(socketPath).then((ok) => {
    if (!ok) process.exit(1);
    process.exit(0);
  });
} else {
  bootstrap().catch((err) => {
    console.error("[main] 服务启动失败:", err);
    process.exit(1);
  });
}
