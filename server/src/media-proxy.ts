/**
 * GET/HEAD /api/media/proxy?url=<encoded> —— B站 CDN 媒体流透传。
 *
 * 浏览器直接从 NAS 域名请求 bilivideo/yirujs 的 .m4s 会被 CORS 拦截或 403
 * （上游要求 bilibili.com 的 Origin/Referer）。这里由服务端带浏览器头拉取，
 * 原样转发 Range / 206 与媒体响应头，前端 audio.src 使用同源代理地址。
 *
 * 安全：严格 HTTPS 白名单 + 禁止 URL 内嵌凭据，避免把该接口当成通用 SSRF 跳板。
 */
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";

import { UserAgent } from "./config";

const ALLOWED_HOST_SUFFIXES = [
  "bilivideo.com",
  "bilibili.com",
  "bilibili.tv",
  "bilivideo.cn",
  "yirujs.com",
];

const FORWARD_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
  "cache-control",
  "expires",
];

function assertAllowedMediaUrl(raw: string | null): string {
  if (!raw) throw new Error("缺少 url 参数");
  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    throw new Error("url 参数不是合法地址");
  }
  const host = target.hostname.toLowerCase();
  const allowed = ALLOWED_HOST_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (!allowed) throw new Error(`媒体域名不在白名单内（防 SSRF）: ${host}`);
  if (target.username || target.password) throw new Error("媒体 URL 不允许包含用户名/密码");
  // P2P 节点 mcdn.bilivideo.cn:8082 历史上是 http，其余一律强制 https。
  if (target.protocol === "http:") {
    const p2p = host.endsWith(".bilivideo.cn") && (target.port === "8082" || target.port === "8080");
    if (!p2p) throw new Error("仅允许 https 媒体地址");
  } else if (target.protocol !== "https:") {
    throw new Error(`不支持的媒体协议: ${target.protocol}`);
  }
  return target.toString();
}

function sendError(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify({ error: message });
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

/** 返回 true 表示已处理该请求（调用方不再走后续路由）。 */
export async function handleMediaProxy(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  pathname: string,
): Promise<boolean> {
  if (pathname !== "/api/media/proxy" || (req.method !== "GET" && req.method !== "HEAD")) return false;

  let target: string;
  try {
    target = assertAllowedMediaUrl(url.searchParams.get("url"));
  } catch (err) {
    sendError(res, 400, (err as Error).message);
    return true;
  }

  const headers: Record<string, string> = {
    "User-Agent": UserAgent,
    Referer: "https://www.bilibili.com/",
    Origin: "https://www.bilibili.com",
    Accept: req.headers.accept || "*/*",
  };
  const range = req.headers.range;
  if (range) headers.Range = Array.isArray(range) ? range.join(", ") : range;

  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.on("close", onClose);

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: req.method === "HEAD" ? "HEAD" : "GET",
      headers,
      // 禁止自动跟随重定向：否则白名单校验可被上游 302 绕过形成 SSRF。
      redirect: "manual",
      signal: controller.signal,
    });
  } catch (err) {
    res.off("close", onClose);
    sendError(res, 502, `上游媒体请求失败: ${(err as Error).message}`);
    return true;
  }

  if (!upstream.ok || (!upstream.body && req.method !== "HEAD")) {
    res.off("close", onClose);
    const detail = await upstream.text().catch(() => "");
    sendError(res, upstream.status === 206 ? 502 : upstream.status, `上游媒体返回 HTTP ${upstream.status}: ${detail.slice(0, 200)}`);
    return true;
  }

  for (const key of FORWARD_HEADERS) {
    const value = upstream.headers.get(key);
    if (value) res.setHeader(key, value);
  }
  // 同源接口不需要 CORS；显式声明避免继承网关的跨域策略。
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.statusCode = upstream.status;

  if (req.method === "HEAD" || !upstream.body) {
    res.off("close", onClose);
    res.end();
    return true;
  }

  const stream = Readable.fromWeb(upstream.body as any);
  stream.on("error", (err) => {
    res.off("close", onClose);
    console.error("[media-proxy] 流转发失败:", err);
    if (!res.headersSent) res.writeHead(502);
    res.end();
  });
  stream.on("end", () => res.off("close", onClose));
  stream.pipe(res);
  return true;
}
