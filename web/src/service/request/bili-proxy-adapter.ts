/**
 * fnOS headless Web 版：axios 自定义 adapter。
 *
 * 浏览器无法自定义 Cookie 头、也无法跨域读写 bilibili 的 set-cookie（CORS 限制），
 * 因此所有 B站请求统一隧道化到后端 `POST /api/bili/proxy`，由后端用服务端 CookieJar
 * 注入 Cookie/Referer/UA 后转发。service 层 38 个文件无需改动，baseURL 仍写原域名
 * （仅作为目标主机信息被本 adapter 读取）。
 *
 * 职责划分（与 server-dev 对齐）：
 *  - 前端：WBI 签名、CSRF 注入（原 requestInterceptors 已做，保持不变）；
 *  - 后端：注入匿名 cookie（bili_ticket/buvid4）、Referer、Origin、User-Agent，透传 JSON 结果。
 *  因此本 adapter 传给后端的 useWbi/useCSRF 恒为 false，避免后端重复签名。
 */
import type { AxiosAdapter, AxiosResponse, InternalAxiosRequestConfig } from "axios";
import { API_BASE } from "../../common/gateway-base";

function normalizeData(data: any): any {
  if (!data) return undefined;
  // requestInterceptors 的 useFormData 会把 data 转成 FormData；还原为普通对象交给后端编码
  if (typeof FormData !== "undefined" && data instanceof FormData) {
    const obj: Record<string, any> = {};
    data.forEach((value, key) => {
      obj[key] = value;
    });
    return obj;
  }
  if (typeof data === "string") {
    try {
      return JSON.parse(data);
    } catch {
      return data;
    }
  }
  return data;
}

/** 把 axios 的 baseURL + url 拼成后端可识别的完整目标 URL */
function resolveTargetUrl(config: InternalAxiosRequestConfig): string {
  const base = config.baseURL || "";
  const url = config.url || "";
  if (/^https?:\/\//i.test(url)) return url; // url 本身是绝对地址
  return `${base}${url}`;
}

export const biliProxyAdapter: AxiosAdapter = async config => {
  const targetUrl = resolveTargetUrl(config);
  const method = (config.method || "get").toUpperCase();
  const body = {
    method,
    url: targetUrl,
    params: config.params ?? undefined,
    data: ["GET", "HEAD"].includes(method) ? undefined : normalizeData(config.data),
    // 前端已完成 WBI/CSRF 处理，后端只注入匿名 cookie 与通用请求头
    useWbi: false,
    useCSRF: false,
  };

  let res: Response;
  try {
    res = await fetch(`${API_BASE}/api/bili/proxy`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: config.signal ?? undefined,
    });
  } catch (err: any) {
    throw err;
  }

  const text = await res.text();
  let payload: any;
  try {
    payload = text ? JSON.parse(text) : undefined;
  } catch {
    payload = text;
  }

  const response: AxiosResponse = {
    data: payload,
    status: res.status,
    statusText: res.statusText,
    headers: {
      get: (name: string) => res.headers.get(name),
      has: (name: string) => res.headers.has(name),
    } as any,
    config: config as any,
  };

  if (!res.ok) {
    const err: any = new Error(`bili proxy ${res.status}`);
    err.response = response;
    err.config = config;
    throw err;
  }
  // 原拦截器期望 res.data 直接是 B站响应体（如 {code,data,...}），保持原样
  return response;
};
