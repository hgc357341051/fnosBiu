/**
 * 用 JSON 文件模拟 electron-store 的 5 个 store，落盘到 TRIM_PKGVAR。
 * user-login-info 用 BIU_ENCRYPT_KEY 做 aes-256-gcm 加密（文件权限 600）。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { getConfig, validateSettingsDownloadPath, type HandlerResult, type RouteContext } from "./config";

export const StoreNameMap = {
  AppSettings: "app-settings",
  UserLoginInfo: "user-login-info",
  MediaDownloads: "media-downloads",
  ShortcutSettings: "shortcut-settings",
  LyricsCache: "lyrics-cache",
} as const;

export type StoreName = (typeof StoreNameMap)[keyof typeof StoreNameMap];
const ALLOWED_STORES = new Set<string>(Object.values(StoreNameMap));

/** electron-store 默认配置（对齐 shared/settings/*） */
const defaultAppSettings = {
  autoStart: false,
  closeWindowOption: "hide",
  fontFamily: "system-ui",
  borderRadius: 8,
  downloadPath: "",
  primaryColor: "#1ed760",
  backgroundColor: "",
  audioQuality: "auto",
  hiddenMenuKeys: [] as string[],
  displayMode: "list",
  ffmpegPath: "",
  themeMode: "system",
  pageTransition: "none",
  showSearchHistory: true,
  proxySettings: { type: "none", host: "", port: undefined as number | undefined, username: "", password: "" },
  sideMenuCollapsed: false,
  sideMenuWidth: 200,
  sideMenuCollectionFolded: { created: false, collected: false },
  reportPlayHistory: true,
  localMusicDirs: [] as string[],
};

const defaultShortcutSettings = {
  enableGlobalShortcuts: true,
  shortcuts: [
    { id: "togglePlay", name: "播放/暂停", shortcut: "CommandOrControl+P" },
    { id: "prev", name: "上一首", shortcut: "CommandOrControl+Left" },
    { id: "next", name: "下一首", shortcut: "CommandOrControl+Right" },
    { id: "volumeUp", name: "音量加", shortcut: "CommandOrControl+Up" },
    { id: "volumeDown", name: "音量减", shortcut: "CommandOrControl+Down" },
    { id: "toggleMiniMode", name: "切换mini/完整模式", shortcut: "CommandOrControl+M" },
  ],
  globalShortcuts: [] as Array<{ id: string; name: string; shortcut: string }>,
};

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function getPath(obj: any, key: string): any {
  return key.split(".").reduce((acc, part) => (acc == null ? acc : acc[part]), obj);
}

function setPath(obj: any, key: string, value: any): void {
  const parts = key.split(".");
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (cur[parts[i]] == null || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
    cur = cur[parts[i]];
  }
  cur[parts[parts.length - 1]] = value;
}

function encryptPayload(payload: unknown, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    v: 1,
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: ciphertext.toString("base64"),
  });
}

function decryptPayload(raw: string, key: Buffer): unknown {
  const box = JSON.parse(raw);
  if (box?.v !== 1 || !box.iv || !box.tag || !box.data) throw new Error("加密数据格式不合法");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
  decipher.setAuthTag(Buffer.from(box.tag, "base64"));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(box.data, "base64")), decipher.final()]);
  return JSON.parse(plaintext.toString("utf8"));
}

class JsonStore<T extends object> {
  private readonly file: string;
  private readonly defaults: T;
  private readonly encrypt: boolean;
  private readonly key: Buffer;
  private cache: T | null = null;

  constructor(name: string, defaults: T, encrypt = false) {
    const cfg = getConfig();
    this.file = path.join(cfg.pkgVarDir, `${name}.json`);
    this.defaults = clone(defaults);
    this.encrypt = encrypt;
    this.key = crypto.createHash("sha256").update(cfg.encryptKey).digest();
  }

  private read(): T {
    if (this.cache) return this.cache;
    let data: any = {};
    try {
      if (fs.existsSync(this.file)) {
        const raw = fs.readFileSync(this.file, "utf8").trim();
        if (raw) data = this.encrypt ? decryptPayload(raw, this.key) : JSON.parse(raw);
      }
    } catch (err) {
      console.error(`[store] 读取 ${path.basename(this.file)} 失败，使用默认值:`, err);
      data = {};
    }
    // 顶层键与默认值合并，避免缺字段导致前端崩溃
    this.cache = { ...clone(this.defaults), ...(data && typeof data === "object" ? data : {}) };
    return this.cache;
  }

  private write(): void {
    const data = this.cache ?? clone(this.defaults);
    try {
      const raw = this.encrypt ? encryptPayload(data, this.key) : JSON.stringify(data, null, 2);
      const tmp = `${this.file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, raw, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
      try {
        fs.chmodSync(this.file, 0o600);
      } catch (err) {
        console.error(`[store] chmod ${path.basename(this.file)} 失败:`, err);
      }
    } catch (err) {
      console.error(`[store] 写入 ${path.basename(this.file)} 失败:`, err);
      throw err;
    }
  }

  get store(): T {
    return this.read();
  }

  set store(value: T) {
    this.cache = value;
    this.write();
  }

  get(key: string): any {
    return getPath(this.read(), key);
  }

  set(keyOrValue: string | Partial<T>, value?: any): void {
    const data = this.read();
    if (typeof keyOrValue === "string") setPath(data, keyOrValue, value);
    else Object.assign(data, keyOrValue);
    this.write();
  }

  clear(): void {
    this.cache = clone(this.defaults);
    this.write();
  }

  has(key: string): boolean {
    return getPath(this.read(), key) !== undefined;
  }

  delete(key: string): void {
    const data: any = this.read();
    const parts = key.split(".");
    let cur = data;
    for (let i = 0; i < parts.length - 1; i += 1) cur = cur?.[parts[i]];
    if (cur) delete cur[parts[parts.length - 1]];
    this.write();
  }
}

/** 惰性创建 store，保证 --healthcheck 模式不会落盘 */
function lazyStore<T extends object>(name: string, defaults: () => T, encrypt = false) {
  let instance: JsonStore<T> | null = null;
  const s = (): JsonStore<T> => (instance ??= new JsonStore<T>(name, defaults(), encrypt));
  return {
    get store(): T {
      return s().store;
    },
    set store(v: T) {
      s().store = v;
    },
    get(key: string): any {
      return s().get(key);
    },
    set(k: string | Partial<T>, v?: any): void {
      s().set(k, v);
    },
    clear(): void {
      s().clear();
    },
    has(key: string): boolean {
      return s().has(key);
    },
    delete(key: string): void {
      s().delete(key);
    },
  };
}

export const appSettingsStore = lazyStore<{ appSettings: typeof defaultAppSettings }>("app-settings", () => ({
  appSettings: { ...clone(defaultAppSettings), downloadPath: getConfig().downloadDir },
}));

export const userStore = lazyStore<Record<string, any>>("user-login-info", () => ({}), true);

export const mediaDownloadsStore = lazyStore<Record<string, any>>("media-downloads", () => ({}));

export const shortcutKeyStore = lazyStore<typeof defaultShortcutSettings>("shortcut-settings", () =>
  clone(defaultShortcutSettings),
);

export const lyricsCacheStore = lazyStore<Record<string, any>>("lyrics-cache", () => ({}));

export function getStoreByName(name: string) {
  switch (name) {
    case StoreNameMap.AppSettings:
      return appSettingsStore;
    case StoreNameMap.UserLoginInfo:
      return userStore;
    case StoreNameMap.MediaDownloads:
      return mediaDownloadsStore;
    case StoreNameMap.ShortcutSettings:
      return shortcutKeyStore;
    case StoreNameMap.LyricsCache:
      return lyricsCacheStore;
    default:
      return null;
  }
}

/** GET/PUT/DELETE /api/store/:name */
export async function handleStoreRoute(ctx: RouteContext): Promise<HandlerResult | null> {
  const match = ctx.pathname.match(/^\/api\/store\/([^/]+)$/);
  if (!match) return null;
  const name = decodeURIComponent(match[1]);
  if (!ALLOWED_STORES.has(name)) {
    return { status: 400, body: { error: `未知 store: ${name}` } };
  }
  const store = getStoreByName(name)!;

  if (ctx.method === "GET") return { body: store.store };
  if (ctx.method === "PUT") {
    if (ctx.body === null || ctx.body === undefined) {
      return { status: 400, body: { error: "store 值不能为空" } };
    }
    // 前端设置页通过 setStore('app-settings') 写下载目录与 FFmpeg 路径：
    // 与 PATCH /api/settings 同等校验（v1.0.7 起 ffmpegPath 也实测验证）。
    if (name === StoreNameMap.AppSettings) {
      const incomingSettings = ctx.body?.appSettings;
      if (incomingSettings && typeof incomingSettings === "object") {
        const incomingPath = incomingSettings.downloadPath;
        if (incomingPath !== undefined && incomingPath !== "") {
          try {
            incomingSettings.downloadPath = await validateSettingsDownloadPath(String(incomingPath));
          } catch (err) {
            console.error("[store] app-settings.downloadPath 校验失败:", err);
            return { status: 400, body: { error: (err as Error).message } };
          }
        }
        const incomingFfmpeg = incomingSettings.ffmpegPath;
        if (incomingFfmpeg !== undefined) {
          const raw = String(incomingFfmpeg).trim();
          if (raw) {
            const { probeFfmpeg } = await import("./download");
            const probe = await probeFfmpeg(raw);
            if (!probe.ok) {
              console.error("[store] app-settings.ffmpegPath 校验失败:", raw, probe.error);
              return { status: 400, body: { error: `FFmpeg 路径不可用: ${probe.error}` } };
            }
          }
          if (raw !== String(store.get("appSettings.ffmpegPath") ?? "").trim()) {
            const { invalidateFfmpegResolution } = await import("./download");
            invalidateFfmpegResolution();
          }
          incomingSettings.ffmpegPath = raw;
        }
      }
    }
    store.set(ctx.body);
    return { body: { ok: true } };
  }
  if (ctx.method === "DELETE") {
    store.clear();
    return { body: { ok: true } };
  }
  return null;
}
