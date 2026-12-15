/**
 * tough-cookie CookieJar 替代 Electron session.cookies。
 * - 服务端全局一份 jar，落盘 TRIM_PKGVAR/cookies.json（权限 600）。
 * - 启动时注入匿名 bili_ticket / buvid3 / buvid4，并定时刷新。
 * - 仅向前端暴露非敏感 cookie（绝不返回 SESSDATA）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Cookie, CookieJar } from "tough-cookie";

import { getConfig, UserAgent, type HandlerResult, type RouteContext } from "./config";

const BILI_URL = "https://www.bilibili.com/";
const NAV_URL = "https://api.bilibili.com/x/web-interface/nav";

/** 允许前端通过 /api/cookie/:name 读取的 cookie 白名单（不含 SESSDATA/DedeUserID/sid） */
const SAFE_COOKIE_NAMES = new Set([
  "bili_jct",
  "buvid3",
  "buvid4",
  "b_nut",
  "bili_ticket",
  "bili_ticket_expires",
  "x-bili-gaia-vtoken",
  "_uuid",
]);

let jar: CookieJar | null = null;
let jarFile = "";
let flushTimer: NodeJS.Timeout | null = null;
let dirty = false;
let refreshTimers: NodeJS.Timeout[] = [];

function storageFile(): string {
  if (!jarFile) jarFile = path.join(getConfig().pkgVarDir, "cookies.json");
  return jarFile;
}

export function getJar(): CookieJar {
  if (jar) return jar;
  const file = storageFile();
  try {
    if (fs.existsSync(file)) {
      const parsed = CookieJar.deserializeSync(fs.readFileSync(file, "utf8"));
      if (parsed instanceof CookieJar) jar = parsed;
    }
  } catch (err) {
    console.error("[cookie] 读取 cookies.json 失败，重建空 jar:", err);
  }
  if (!jar) jar = new CookieJar();
  return jar;
}

function markDirty(): void {
  dirty = true;
}

export function flushCookieJar(): void {
  if (!jar || !dirty) return;
  try {
    const tmp = `${storageFile()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(jar.serializeSync()), { mode: 0o600 });
    fs.renameSync(tmp, storageFile());
    try {
      fs.chmodSync(storageFile(), 0o600);
    } catch {
      /* ignore */
    }
    dirty = false;
  } catch (err) {
    console.error("[cookie] 持久化 cookies.json 失败:", err);
  }
}

function startFlushTimer(): void {
  if (flushTimer) return;
  flushTimer = setInterval(flushCookieJar, 10_000);
  flushTimer.unref?.();
}

export async function getCookieString(): Promise<string> {
  try {
    return await getJar().getCookieString(BILI_URL);
  } catch (err) {
    console.error("[cookie] getCookieString 失败:", err);
    return "";
  }
}

export async function getCookieValue(name: string): Promise<string | undefined> {
  try {
    const cookies = await getJar().getCookies(BILI_URL);
    return cookies.find((c) => c.key === name)?.value;
  } catch (err) {
    console.error(`[cookie] 读取 ${name} 失败:`, err);
    return undefined;
  }
}

export function setCookie(
  name: string,
  value: string,
  options: { expirationDate?: number; httpOnly?: boolean } = {},
): void {
  try {
    const cookie = new Cookie({
      key: name,
      value,
      domain: ".bilibili.com",
      path: "/",
      secure: true,
      httpOnly: options.httpOnly ?? false,
      sameSite: "none",
      ...(options.expirationDate ? { expires: new Date(options.expirationDate * 1000) } : {}),
    });
    getJar().setCookieSync(cookie, BILI_URL);
    markDirty();
  } catch (err) {
    console.error(`[cookie] 写入 ${name} 失败:`, err);
  }
}

/** 把 B站 Set-Cookie 响应头收进 jar（登录态由此进入服务端，前端不接触 SESSDATA） */
export function setCookieFromHeader(header: string, url: string): void {
  try {
    getJar().setCookieSync(header, url);
    markDirty();
  } catch (err) {
    console.error("[cookie] 解析 Set-Cookie 失败:", header, err);
  }
}

function hmacSha256(message: string): string {
  return crypto.createHmac("sha256", "XgwSnGZ1p").update(message).digest("hex");
}

/** 纯 fetch：生成匿名 bili_ticket（参考 electron/network/web-bili-ticket.ts） */
async function getBiliTicket(): Promise<string> {
  const ts = Math.floor(Date.now() / 1000);
  const params = new URLSearchParams({
    key_id: "ec02",
    hexsign: hmacSha256(`ts${ts}`),
    "context[ts]": String(ts),
    csrf: "",
  });
  const url = `https://api.bilibili.com/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket?${params.toString()}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "User-Agent": UserAgent, Referer: NAV_URL },
    signal: AbortSignal.timeout(8_000),
  });
  if (!resp.ok) throw new Error(`生成 bili_ticket HTTP ${resp.status}`);
  const data = (await resp.json()) as any;
  if (!data?.data?.ticket) throw new Error(`生成 bili_ticket 响应无 ticket: code=${data?.code}`);
  return data.data.ticket as string;
}

/** 纯 fetch：获取 buvid3 / buvid4（参考 electron/network/web-buvid.ts） */
async function getWebBuvid(): Promise<{ b_3: string; b_4: string }> {
  const resp = await fetch("https://api.bilibili.com/x/frontend/finger/spi_v2", {
    method: "GET",
    headers: { "User-Agent": UserAgent, Referer: NAV_URL },
    signal: AbortSignal.timeout(8_000),
  });
  if (!resp.ok) throw new Error(`获取 buvid HTTP ${resp.status}`);
  const data = (await resp.json()) as any;
  if (!data?.data?.b_4) throw new Error(`获取 buvid 响应异常: code=${data?.code}`);
  return data.data;
}

async function injectBiliTicketCookie(): Promise<void> {
  const ticket = await getBiliTicket();
  const expirationDate = Math.floor(Date.now() / 1000 + 259260); // 3 天零 1 分钟
  setCookie("bili_ticket", ticket, { expirationDate });
  setCookie("bili_ticket_expires", String(expirationDate), { expirationDate });
}

async function injectBuvidCookie(): Promise<void> {
  const buvid = await getWebBuvid();
  const expirationDate = Math.floor(Date.now() / 1000 + 30 * 24 * 3600);
  if (buvid.b_3) setCookie("buvid3", buvid.b_3, { expirationDate });
  setCookie("buvid4", buvid.b_4, { expirationDate });
}

/** 启动注入 + 定时刷新（替代 cookies.on("changed")） */
export async function injectAuthCookie(): Promise<void> {
  getJar();
  startFlushTimer();

  const refreshTicket = async () => {
    try {
      await injectBiliTicketCookie();
      flushCookieJar();
    } catch (err) {
      console.error("[cookie] 刷新 bili_ticket 失败:", err);
    }
  };
  const refreshBuvid = async () => {
    try {
      await injectBuvidCookie();
      flushCookieJar();
    } catch (err) {
      console.error("[cookie] 刷新 buvid 失败:", err);
    }
  };

  // 首次注入：并发且不阻断启动（风控接口抖动不应导致服务起不来）
  await Promise.allSettled([refreshTicket(), refreshBuvid()]);

  // 注意：30 天的毫秒数超过 setInterval 的 32 位上限（会被钳制为 1ms 狂刷接口）。
  // 改为每 6 小时检查一次，按上次注入时间判断是否到期。
  const DAY = 24 * 3600 * 1000;
  let lastTicket = Date.now();
  let lastBuvid = Date.now();
  refreshTimers = [
    setInterval(async () => {
      const now = Date.now();
      if (now - lastTicket >= 3 * DAY - 60_000) {
        await refreshTicket();
        lastTicket = Date.now();
      }
      if (now - lastBuvid >= 30 * DAY - 60_000) {
        await refreshBuvid();
        lastBuvid = Date.now();
      }
    }, 6 * 3600 * 1000),
  ];
  refreshTimers.forEach((t) => t.unref?.());
}

export function stopCookieTimers(): void {
  refreshTimers.forEach((t) => clearInterval(t));
  refreshTimers = [];
  if (flushTimer) clearInterval(flushTimer);
  flushTimer = null;
  flushCookieJar();
}

/** GET /api/cookie/:name 与 PUT /api/cookie */
export function handleCookieRoute(ctx: RouteContext): HandlerResult | null {
  const match = ctx.pathname.match(/^\/api\/cookie\/([^/]+)$/);
  if (ctx.method === "GET" && match) {
    const name = decodeURIComponent(match[1]);
    if (!SAFE_COOKIE_NAMES.has(name)) return { body: null }; // SESSDATA 等一律不暴露
    const cookies = getJar().getCookiesSync(BILI_URL);
    // shim 取 data.value；SESSDATA 等白名单外一律返回 null
    return { body: { value: cookies.find((c) => c.key === name)?.value ?? null } };
  }
  // 兼容两种写法：PUT /api/cookie {name,value} 与 PUT /api/cookie/:name {value}
  const putByName = ctx.method === "PUT" ? ctx.pathname.match(/^\/api\/cookie\/([^/]+)$/) : null;
  if ((ctx.method === "PUT" && ctx.pathname === "/api/cookie") || putByName) {
    const body = ctx.body ?? {};
    const name = putByName ? decodeURIComponent(putByName[1]) : body.name;
    const value = body.value;
    if (typeof name !== "string" || typeof value !== "string") {
      return { status: 400, body: { error: "cookie 需要 name 与 value 字符串" } };
    }
    setCookie(name, value, {
      expirationDate: typeof body.expirationDate === "number" ? body.expirationDate : undefined,
    });
    flushCookieJar();
    return { body: { ok: true } };
  }
  return null;
}
