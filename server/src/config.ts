/**
 * 集中读取 fnOS 注入的环境变量，并解析下载目录。
 *
 * 安全要点（ARCHITECTURE.md §3 / §5）：
 * - 用户提供的目录视为不可信输入：必须落在 /vol* 下、不能含 ..、
 *   不能是/经过指向授权边界之外的符号链接；授权边界 = data-share 共享目录
 *   ∪ 用户「应用设置 → 可访问文件」授权目录（TRIM_DATA_ACCESSIBLE_PATHS）。
 * - 优先级：TRIM_DATA_ACCESSIBLE_PATHS 首个 > TRIM_DATA_SHARE_PATHS 首个；
 *   用户也可在 Web 设置页随时覆盖（app-settings）。
 * - v1.0.9 起移除安装向导（wizard_download_dir）：下载目录统一由 Web 设置页管理。
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { Readable } from "node:stream";

import { getSharedAccessibleFolders } from "./trim-api";

// esbuild 把 CJS 依赖（ws / tough-cookie 等）打进 ESM 单文件后，其动态 require
// 需要一个全局 require。config 是 main 的第一个依赖，在这里注入可保证最先执行。
if (typeof (globalThis as any).require === "undefined") {
  (globalThis as any).require = createRequire(import.meta.url);
}

export const UserAgent =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/* -------------------------------------------------------------------------- */
/* 轻量 HTTP 客户端：用 Node 22 原生 fetch 代替 got。                          */
/* 原因：esbuild 把 got 的 CJS 依赖 http2-wrapper 打进 ESM 单文件后会在运行时   */
/* 抛 `Dynamic require of "http2" is not supported`，而 CI 的 bundle 脚本不在   */
/* 本目录内、无法从源码侧注入 createRequire banner。fetch 无此问题。          */
/* -------------------------------------------------------------------------- */

export interface HttpRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  searchParams?: Record<string, any>;
  json?: any;
  body?: string;
  timeoutMs?: number;
  retries?: number;
  signal?: AbortSignal;
}

export interface HttpResponse {
  statusCode: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function buildUrl(url: string, searchParams?: Record<string, any>): URL {
  const target = new URL(url);
  for (const [key, value] of Object.entries(searchParams ?? {})) {
    if (value === undefined || value === null) continue;
    target.searchParams.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
  }
  return target;
}

function combinedSignal(external: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!external) return timeout;
  return typeof AbortSignal.any === "function" ? AbortSignal.any([external, timeout]) : timeout;
}

function responseHeaders(resp: Response): HttpResponse["headers"] {
  const headers: HttpResponse["headers"] = {};
  resp.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const getSetCookie = (resp.headers as any).getSetCookie;
  if (typeof getSetCookie === "function") headers["set-cookie"] = getSetCookie.call(resp.headers) as string[];
  return headers;
}

export async function requestText(url: string, options: HttpRequestOptions = {}): Promise<HttpResponse> {
  const target = buildUrl(url, options.searchParams);
  const retries = options.retries ?? 0;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const init: RequestInit = {
      method: options.method ?? "GET",
      headers: { ...(options.headers ?? {}) },
      signal: combinedSignal(options.signal, options.timeoutMs ?? 15_000),
    };
    if (options.json !== undefined) {
      (init.headers as Record<string, string>)["Content-Type"] = "application/json";
      init.body = JSON.stringify(options.json);
    } else if (options.body !== undefined) {
      init.body = options.body;
    }
    try {
      const resp = await fetch(target, init);
      const body = await resp.text();
      return { statusCode: resp.status, headers: responseHeaders(resp), body };
    } catch (err) {
      lastError = err;
      if (options.signal?.aborted || attempt === retries) break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

export async function requestJson<T = any>(url: string, options: HttpRequestOptions = {}): Promise<T> {
  const response = await requestText(url, options);
  try {
    return JSON.parse(response.body) as T;
  } catch (err) {
    throw new Error(`上游返回非 JSON (HTTP ${response.statusCode}): ${(err as Error).message}`);
  }
}

export async function requestStream(
  url: string,
  options: HttpRequestOptions = {},
): Promise<{ stream: Readable; statusCode: number; headers: HttpResponse["headers"] }> {
  const target = buildUrl(url, options.searchParams);
  const init: RequestInit = {
    method: options.method ?? "GET",
    headers: { ...(options.headers ?? {}) },
    signal: combinedSignal(options.signal, options.timeoutMs ?? 15_000),
  };
  const resp = await fetch(target, init);
  if (!resp.ok || !resp.body) {
    await resp.body?.cancel();
    throw new Error(`上游返回 HTTP ${resp.status}`);
  }
  return { stream: Readable.fromWeb(resp.body as any), statusCode: resp.status, headers: responseHeaders(resp) };
}

/** 各 API 模块统一使用的路由上下文与返回值（避免额外新建文件） */
export interface RouteContext {
  method: string;
  pathname: string;
  url: URL;
  body: any;
}
export interface HandlerResult {
  status?: number;
  body?: unknown;
  contentType?: string;
}

export interface AppConfig {
  /** electron-store 替代品 / cookie jar 的落盘目录 */
  pkgVarDir: string;
  /** fnOS data-share 声明的共享路径（config/resource，系统创建并授权） */
  dataSharePaths: string[];
  /** 用户在「应用设置 → 可访问文件」授权的路径（TRIM_DATA_ACCESSIBLE_PATHS，: 分隔） */
  accessiblePaths: string[];
  /** dataSharePaths ∪ accessiblePaths：下载目录允许落点的授权边界 */
  authorizedRoots: string[];
  /** 最终选定的下载根目录 */
  downloadDir: string;
  /** 前端静态资源目录 */
  wwwDir: string;
  /** Unix Socket 路径（不监听 TCP） */
  socketPath: string;
  /** 统一网关前缀，如 /app/wood3n_biu */
  gatewayPrefix: string;
  /** user-login-info 的 AES-256-GCM 主密钥 */
  encryptKey: string;
  /** 显式指定的 ffmpeg 路径（BIU_FFMPEG_PATH） */
  ffmpegPath?: string;
}

let cached: AppConfig | null = null;

function env(name: string): string {
  return process.env[name] ?? "";
}

function warn(msg: string): void {
  console.warn(`[config] ${msg}`);
}

/** 解析 TRIM_DATA_SHARE_PATHS（fnOS 以冒号/分号/换行分隔） */
export function parseDataSharePaths(raw: string): string[] {
  return raw
    .split(/[:;\n\r]+/)
    .map((s) => s.trim())
    .filter((s) => s.startsWith("/"))
    .map((s) => path.resolve(s))
    .filter((s, i, arr) => arr.indexOf(s) === i);
}

/** 必须以 /vol<数字> 开头，如 /vol1/1000/music */
function isVolPath(p: string): boolean {
  return /^\/vol\d+(?:\/|$)/.test(p);
}

/** 拒绝 .. 段与 unclean 路径 */
function assertCleanAbsolute(input: string): string {
  if (!input || typeof input !== "string") {
    throw new Error("下载目录不能为空");
  }
  if (!path.isAbsolute(input)) {
    throw new Error(`下载目录必须是绝对路径: ${input}`);
  }
  if (input.split(/[\\/]+/).includes("..")) {
    throw new Error(`下载目录包含非法路径段 '..': ${input}`);
  }
  const normalized = path.normalize(input);
  if (normalized !== input.replace(/\/+$/, "") && normalized + "/" !== input) {
    // 允许结尾斜杠的差异，其余必须规范化后一致
    if (path.resolve(normalized) !== path.resolve(input)) {
      throw new Error(`下载目录路径不合法: ${input}`);
    }
  }
  return path.resolve(normalized);
}

/** 判断 child 是否位于 parent 内（含自身），基于已解析的绝对路径 */
function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * 沿路径逐级检查符号链接：任何一级若是 symlink，其 realpath 必须仍落在
 * /vol* 且仍位于授权根之内，否则视为逃逸攻击并拒绝。
 * 目标目录尚不存在时只检查已存在的最深祖先。
 */
function assertNoSymlinkEscape(target: string, allowedRoots: string[]): void {
  let cursor = path.parse(target).root; // "/"
  const segments = target.slice(cursor.length).split(path.sep).filter(Boolean);

  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(cursor);
    } catch {
      // 该级尚不存在，后续也不存在，结束检查
      return;
    }
    if (!st.isSymbolicLink()) continue;

    let real: string;
    try {
      real = fs.realpathSync(cursor);
    } catch (err) {
      throw new Error(`下载目录符号链接无法解析: ${cursor} (${(err as Error).message})`);
    }
    if (!isVolPath(real) || !allowedRoots.some((root) => isInside(real, root))) {
      throw new Error(`下载目录符号链接逃逸授权边界: ${cursor} -> ${real}`);
    }
    cursor = real;
  }
}

/**
 * 严格校验一个候选下载目录，返回规范化后的绝对路径；失败则抛错。
 * allowedRoots 为空时不做授权边界检查（仅用于兼容无 data-share 的开发场景）——
 * 但正式启动下 dataSharePaths 必须由 fnOS 注入。
 */
export function validateDownloadPath(input: string, allowedRoots: string[]): string {
  const resolved = assertCleanAbsolute(input);
  // 用 POSIX 形态校验 /vol* 前缀（fnOS 为 Linux；本地 Windows 测试时 path.resolve 会带盘符）
  const posixInput = input.replace(/\\/g, "/");
  const prefixTarget = posixInput.startsWith("/") ? path.posix.normalize(posixInput) : resolved;
  // Windows 本地测试时 path.resolve 会把 /vol1 变成 D:\vol1，额外兼容该形态
  const windowsVol = /^[A-Za-z]:[\\/]vol\d+(?:[\\/]|$)/.test(resolved);
  if (!isVolPath(prefixTarget) && !isVolPath(resolved) && !windowsVol) {
    throw new Error(`下载目录必须位于 /vol* 下: ${resolved}`);
  }
  if (allowedRoots.length > 0) {
    const ok = allowedRoots.some((root) => isInside(resolved, root));
    if (!ok) {
      throw new Error(
        `下载目录不在授权目录内: ${resolved}。` +
          `已授权目录 = data-share 共享目录 ∪ 可访问文件授权目录 ∪ 应用设置中授权的共享目录`,
      );
    }
  }
  assertNoSymlinkEscape(resolved, allowedRoots.length > 0 ? allowedRoots : [resolved]);
  return resolved;
}

/**
 * 解析下载目录，优先级（均可由用户事后在 Web 设置页覆盖）：
 * 1. TRIM_DATA_ACCESSIBLE_PATHS 首个（用户在「应用设置 → 可访问文件」授权的目录）
 * 2. TRIM_DATA_SHARE_PATHS 首个（系统共享目录 biu/music，data-share 保证存在，兜底）
 * v1.0.9 起移除 wizard_download_dir（安装向导已删）：下载目录统一由 Web 设置页管理。
 */
function resolveDownloadDir(dataSharePaths: string[], accessiblePaths: string[]): string {
  const authorizedRoots = [...dataSharePaths, ...accessiblePaths];
  if (accessiblePaths.length > 0) {
    const first = accessiblePaths[0];
    try {
      return validateDownloadPath(first, authorizedRoots);
    } catch (err) {
      warn(`可访问文件首个目录不可用 (${first}): ${(err as Error).message}，尝试共享目录`);
    }
  }
  if (dataSharePaths.length > 0) {
    const first = dataSharePaths[0];
    try {
      return validateDownloadPath(first, authorizedRoots);
    } catch (err) {
      throw new Error(`TRIM_DATA_SHARE_PATHS 首个目录不可用 (${first}): ${(err as Error).message}`);
    }
  }
  throw new Error(
    "无法确定下载目录：TRIM_DATA_ACCESSIBLE_PATHS / TRIM_DATA_SHARE_PATHS 均未注入。",
  );
}

function normalizePrefix(raw: string): string {
  if (!raw) return "/app/wood3n_biu";
  let p = raw.trim();
  if (!p.startsWith("/")) p = "/" + p;
  p = p.replace(/\/+$/, "");
  return p || "/";
}

export function loadConfig(): AppConfig {
  const pkgVarDir = path.resolve(env("TRIM_PKGVAR") || path.join(process.cwd(), ".biu-data"));
  if (!env("TRIM_PKGVAR")) warn("TRIM_PKGVAR 未注入，使用开发兜底目录 " + pkgVarDir);
  fs.mkdirSync(pkgVarDir, { recursive: true });

  const dataSharePaths = parseDataSharePaths(env("TRIM_DATA_SHARE_PATHS"));
  const accessiblePaths = parseDataSharePaths(env("TRIM_DATA_ACCESSIBLE_PATHS"));
  const authorizedRoots = [...dataSharePaths, ...accessiblePaths].filter(
    (s, i, arr) => arr.indexOf(s) === i,
  );
  const downloadDir = resolveDownloadDir(dataSharePaths, accessiblePaths);
  const encryptKey = env("BIU_ENCRYPT_KEY");
  if (!encryptKey) {
    warn("BIU_ENCRYPT_KEY 未注入，使用默认密钥（仅开发可用，生产请务必注入随机密钥）");
  }

  const rawSocket = env("SOCKET_PATH");
  // Windows 本地测试用命名管道 \\.\pipe\xxx，不能被 path.resolve 改写
  const socketPath = rawSocket.startsWith("\\\\.\\pipe\\")
    ? rawSocket
    : path.resolve(rawSocket || path.join(pkgVarDir, "app.sock"));

  const config: AppConfig = {
    pkgVarDir,
    dataSharePaths,
    accessiblePaths,
    authorizedRoots,
    downloadDir,
    wwwDir: path.resolve(env("WWW_DIR") || path.join(process.cwd(), "app", "www")),
    socketPath,
    gatewayPrefix: normalizePrefix(env("GATEWAY_PREFIX")),
    encryptKey: encryptKey || "biu-dev-only-encrypt-key-change-me",
    ffmpegPath: env("BIU_FFMPEG_PATH").trim() || undefined,
  };

  console.log(
    `[config] pkgVarDir=${config.pkgVarDir} downloadDir=${config.downloadDir} ` +
      `socket=${config.socketPath} prefix=${config.gatewayPrefix}`,
  );
  return config;
}

/** 延迟加载：--healthcheck 模式不会触发配置加载与下载目录校验 */
export function getConfig(): AppConfig {
  if (!cached) cached = loadConfig();
  return cached;
}

/**
 * 供 PUT /api/store/app-settings 与 PATCH /api/settings 复用的边界校验。
 *
 * 边界 = data-share 共享目录（TRIM_DATA_SHARE_PATHS）
 *      ∪ 用户个人授权目录（TRIM_DATA_ACCESSIBLE_PATHS）
 *      ∪ 管理员在「应用设置 → 授权目录」添加的应用共享授权目录。
 *
 * 第三项不能从环境变量读：TRIM_DATA_SHARE_PATHS 只来自 config/resource 的静态声明，
 * 运行期新增的共享授权必须通过开放 API trim.file.getSharedAccessibleFolders 查询。
 * 查询失败时降级为前两项，不静默放行任意路径。
 */
export async function validateSettingsDownloadPath(input: string): Promise<string> {
  const roots = [...getConfig().authorizedRoots];
  try {
    const shared = await getSharedAccessibleFolders();
    for (const p of shared) roots.push(path.resolve(p));
  } catch (err) {
    warn(`查询应用共享授权目录失败，仅使用环境变量授权边界: ${(err as Error).message}`);
  }
  return validateDownloadPath(input, [...new Set(roots)]);
}
