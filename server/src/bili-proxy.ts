/**
 * POST /api/bili/proxy —— 通用 B站 API 透传。
 * 浏览器无法自定义 Cookie / 跨域写第三方 cookie，所有 B站请求必须经此转发。
 * 注入 jar Cookie、仿浏览器 UA/Referer/Origin，支持 WBI 签名与 CSRF(bili_jct)，
 * 并严格校验目标域名（仅 B站域），防 SSRF；返回上游原始响应体。
 */
import { createHash } from "node:crypto";

import { requestJson, requestText, UserAgent, type HandlerResult, type RouteContext } from "./config";
import { getCookieString, getCookieValue, getJar, setCookieFromHeader } from "./cookie";

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38,
  41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20,
  34, 44, 52,
];

const ALLOWED_HOSTS = new Set([
  "api.bilibili.com",
  "www.bilibili.com",
  "m.bilibili.com",
  "passport.bilibili.com",
  "member.bilibili.com",
  "s.search.bilibili.com",
  "api.bilibili.tv",
  "www.bilibili.tv",
]);

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

let wbiCache: { img_key: string; sub_key: string; expires: number } | null = null;

function getMixinKey(orig: string): string {
  return MIXIN_KEY_ENC_TAB.map((n) => orig[n]).join("").slice(0, 32);
}

/** 获取 img_key / sub_key（带 30 分钟缓存），对齐 electron/ipc/api/wbi.ts */
async function getWbiKeys(): Promise<{ img_key: string; sub_key: string }> {
  if (wbiCache && wbiCache.expires > Date.now()) return wbiCache;
  try {
    const cookie = await getCookieString();
    const body = await requestJson<any>("https://api.bilibili.com/x/web-interface/nav", {
      headers: { Cookie: cookie, "User-Agent": UserAgent, Referer: "https://www.bilibili.com/" },
      timeoutMs: 10_000,
      retries: 2,
    });
    const wbi = body?.data?.wbi_img ?? {};
    const img_key: string = wbi.img_url?.slice(wbi.img_url.lastIndexOf("/") + 1, wbi.img_url.lastIndexOf(".")) ?? "";
    const sub_key: string = wbi.sub_url?.slice(wbi.sub_url.lastIndexOf("/") + 1, wbi.sub_url.lastIndexOf(".")) ?? "";
    wbiCache = { img_key, sub_key, expires: Date.now() + 30 * 60 * 1000 };
    return wbiCache;
  } catch (err) {
    console.error("[bili-proxy] 获取 WBI keys 失败:", err);
    return { img_key: "", sub_key: "" };
  }
}

/** md5 混合密钥签名，返回带 wts / w_rid 的新参数对象 */
export async function encodeParamsWbi(params: Record<string, any>): Promise<Record<string, any>> {
  const { img_key, sub_key } = await getWbiKeys();
  if (!img_key || !sub_key) return params;
  const mixinKey = getMixinKey(img_key + sub_key);
  const newParams = { ...params, wts: Math.round(Date.now() / 1000) };
  const chrFilter = /[!'()*]/g;
  const query = Object.keys(newParams)
    .filter((key) => newParams[key] !== undefined && newParams[key] !== null)
    .sort()
    .map((key) => {
      const value = String(newParams[key]).replace(chrFilter, "");
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join("&");
  const wRid = createHash("md5").update(query + mixinKey).digest("hex");
  return { ...newParams, w_rid: wRid };
}

/** 归一化并处理 SSRF：仅允许 B站域 + https */
function assertAllowedUrl(raw: string): string {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("缺少目标 url");
  let input = raw.trim();
  if (input.startsWith("//")) input = "https:" + input;
  else if (input.startsWith("/")) input = "https://api.bilibili.com" + input;
  else if (!/^https?:\/\//i.test(input)) input = "https://" + input;

  const url = new URL(input);
  if (url.protocol !== "https:") throw new Error(`仅允许 https 请求，收到 ${url.protocol}`);
  const host = url.hostname.toLowerCase();
  const allowed = ALLOWED_HOSTS.has(host) || host.endsWith(".bilibili.com") || host.endsWith(".bilibili.tv");
  if (!allowed) throw new Error(`目标域名不在白名单内（防 SSRF）: ${host}`);
  // 防 URL 内嵌凭据混淆
  if (url.username || url.password) throw new Error("目标 URL 不允许包含用户名/密码");
  return url.toString();
}

function toSearchParams(params: Record<string, any> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!params || typeof params !== "object") return out;
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    out[k] = typeof v === "object" ? JSON.stringify(v) : String(v);
  }
  return out;
}

export async function handleBiliProxy(ctx: RouteContext): Promise<HandlerResult | null> {
  if (ctx.method !== "POST" || ctx.pathname !== "/api/bili/proxy") return null;

  const { method = "GET", url, params, data, useWbi, useCSRF, useFormData } = ctx.body ?? {};
  const target = assertAllowedUrl(url);
  const httpMethod = String(method).toUpperCase();
  let query = toSearchParams(params);
  let payload = data;

  if (useWbi) query = await encodeParamsWbi(query);
  if (useCSRF) {
    const csrf = await getCookieValue("bili_jct");
    if (csrf) {
      if (WRITE_METHODS.has(httpMethod)) payload = { ...(payload && typeof payload === "object" ? payload : {}), csrf };
      else query.csrf = csrf;
    }
  }

  const cookie = await getCookieString();
  const headers: Record<string, string> = {
    "User-Agent": UserAgent,
    Referer: "https://www.bilibili.com/",
    Origin: "https://www.bilibili.com",
    Accept: "application/json, text/plain, */*",
    Cookie: cookie,
  };

  const options: import("./config").HttpRequestOptions = {
    method: httpMethod,
    searchParams: query,
    headers,
    timeoutMs: 15_000,
    retries: 2,
  };
  if (payload !== undefined && WRITE_METHODS.has(httpMethod)) {
    // 前端 adapter 会把 FormData 还原为对象但不传 useFormData 标记；
    // biu 有 29 处 service（含登录/收藏）要求 x-www-form-urlencoded，故默认按表单编码。
    // 需要 JSON body 时显式传 useFormData:false。
    if (useFormData !== false) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      options.body = new URLSearchParams(toSearchParams(payload)).toString();
    } else {
      options.json = payload;
    }
  }

  const response = await requestText(target, options);
  // 收 Set-Cookie 进服务端 jar（登录态只留在服务端）
  const setCookies = response.headers["set-cookie"];
  if (Array.isArray(setCookies)) {
    for (const header of setCookies) setCookieFromHeader(header, target);
  }
  // 若响应包含新的 wbi_img，刷新缓存（nav 接口本身已被上面的 getWbiKeys 使用）
  try {
    const json = JSON.parse(response.body);
    if (json?.data?.wbi_img?.img_url && wbiCache) {
      wbiCache.img_key = json.data.wbi_img.img_url.split("/").pop()!.split(".")[0];
      wbiCache.sub_key = json.data.wbi_img.sub_url.split("/").pop()!.split(".")[0];
      wbiCache.expires = Date.now() + 30 * 60 * 1000;
    }
  } catch {
    /* 非 JSON 响应原样透传 */
  }

  return {
    status: response.statusCode,
    contentType: String(response.headers["content-type"] ?? "application/json; charset=utf-8"),
    body: response.body,
  };
}
