/**
 * fnOS headless Web 版：window.electron 适配层。
 *
 * 原 Electron 版通过 preload 暴露 window.electron（IPC）。本文件用同签名对象替换它，
 * 把 store/cookie/download/lyrics/local-music 转为对后端 /api/* 的 fetch 调用，
 * 把下载进度广播转为 WebSocket /ws，其余桌面专属能力（窗口/快捷键/更新/目录对话框）降级为 no-op。
 *
 * 后端 API 契约见 fnos-biu/docs/ARCHITECTURE.md 第 5 节。
 */

// 网关前缀兼容：后端可挂在根路径或 /app/biu 下。相对路径交给浏览器按当前 location 解析，
// 由统一网关转发；这里统一使用以 / 开头的绝对路径（网关会保留/剥离前缀）。
const API_BASE = ""; // 例如部署在非根路径时可设为 "/app/biu"

const apiUrl = (path: string) => `${API_BASE}${path}`;

async function http<T = any>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const res = await fetch(apiUrl(path), {
    credentials: "include",
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    let msg = `${res.status} ${res.statusText}`;
    try {
      const data = await res.json();
      if (data?.error || data?.message) msg = data.error || data.message;
    } catch {
      /* ignore */
    }
    throw new Error(`[electron-shim] ${init?.method || "GET"} ${path} failed: ${msg}`);
  }
  const text = await res.text();
  return (text ? JSON.parse(text) : undefined) as T;
}

const noop = () => {};
const noopAsync = async () => {};
const noopVoidFn = () => noop;

// ---- WebSocket 下载进度订阅（单例，支持多订阅者 + 断线重连）----
type DownloadListener = (payload: MediaDownloadBroadcastPayload) => void;
const downloadListeners = new Set<DownloadListener>();
let downloadWs: WebSocket | null = null;
let wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
let wsClosedByUser = false;

function ensureDownloadSocket() {
  if (downloadWs && (downloadWs.readyState === WebSocket.OPEN || downloadWs.readyState === WebSocket.CONNECTING)) {
    return;
  }
  wsClosedByUser = false;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  try {
    const ws = new WebSocket(`${scheme}://${location.host}${apiUrl("/ws")}`);
    downloadWs = ws;
    ws.onmessage = event => {
      try {
        const payload = JSON.parse(event.data);
        // 后端推送 progress：{type:"download", data:[...], syncType:"full"|"update"}（ARCHITECTURE §5）；
        // 也兼容 {type:"full"|"update", data:[...]}。full 表示全量替换，update 表示增量合并。
        if (payload?.type === "download" || payload?.type === "full" || payload?.type === "update" || payload?.data) {
          // syncType 为显式语义字段，优先采用；否则回退到 type
          const kind = payload?.syncType ?? payload?.type;
          const normalized: MediaDownloadBroadcastPayload = {
            type: kind === "full" ? "full" : "update",
            data: Array.isArray(payload.data) ? payload.data : [],
          };
          downloadListeners.forEach(cb => {
            try {
              cb(normalized);
            } catch (e) {
              console.error("[electron-shim] download listener error", e);
            }
          });
        }
      } catch (e) {
        console.error("[electron-shim] bad ws message", e);
      }
    };
    ws.onclose = () => {
      downloadWs = null;
      if (!wsClosedByUser && downloadListeners.size > 0) {
        if (wsReconnectTimer) clearTimeout(wsReconnectTimer);
        wsReconnectTimer = setTimeout(ensureDownloadSocket, 2000);
      }
    };
    ws.onerror = () => {
      try {
        ws.close();
      } catch {
        /* ignore */
      }
    };
  } catch (e) {
    console.error("[electron-shim] ws init failed", e);
  }
}

function subscribeDownloads(cb: DownloadListener): VoidFunction {
  downloadListeners.add(cb);
  ensureDownloadSocket();
  return () => {
    downloadListeners.delete(cb);
    if (downloadListeners.size === 0) {
      wsClosedByUser = true;
      if (wsReconnectTimer) {
        clearTimeout(wsReconnectTimer);
        wsReconnectTimer = null;
      }
      if (downloadWs) {
        try {
          downloadWs.close();
        } catch {
          /* ignore */
        }
        downloadWs = null;
      }
    }
  };
}

const electronShim = {
  // ---------- store ----------
  getStore: <N extends StoreName>(name: N) =>
    http<StoreDataMap[N]>(`/api/store/${encodeURIComponent(name)}`),
  setStore: <N extends StoreName>(name: N, value: StoreDataMap[N]) =>
    http<void>(`/api/store/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify(value),
    }),
  clearStore: (name: StoreName) =>
    http<void>(`/api/store/${encodeURIComponent(name)}`, { method: "DELETE" }),

  // ---------- cookie ----------
  getCookie: async (key: string) => {
    const data = await http<{ value?: string }>(`/api/cookie/${encodeURIComponent(key)}`);
    return data?.value;
  },
  setCookie: (name: string, value: string, _expirationDate?: number) =>
    http<void>(`/api/cookie/${encodeURIComponent(name)}`, {
      method: "PUT",
      body: JSON.stringify({ value }),
    }),

  // ---------- download ----------
  getMediaDownloadTaskList: () => http<MediaDownloadTask[]>("/api/downloads"),
  addMediaDownloadTask: (media: MediaDownloadInfo) =>
    http<void>("/api/downloads", { method: "POST", body: JSON.stringify(media) }),
  addMediaDownloadTaskList: (mediaList: MediaDownloadInfo[]) =>
    http<void>("/api/downloads/batch", { method: "POST", body: JSON.stringify(mediaList) }),
  pauseMediaDownloadTask: (id: string) =>
    http<void>(`/api/downloads/${encodeURIComponent(id)}/pause`, { method: "POST" }),
  resumeMediaDownloadTask: (id: string) =>
    http<void>(`/api/downloads/${encodeURIComponent(id)}/resume`, { method: "POST" }),
  cancelMediaDownloadTask: (id: string) =>
    http<void>(`/api/downloads/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  retryMediaDownloadTask: (id: string) =>
    http<void>(`/api/downloads/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  clearMediaDownloadTaskList: () => http<void>("/api/downloads", { method: "DELETE" }),
  syncMediaDownloadTaskList: subscribeDownloads,

  // ---------- lyrics ----------
  searchNeteaseSongs: (params: SearchSongByNeteaseParams) =>
    http<SearchSongByNeteaseResponse>(
      `/api/lyrics/netease/search?q=${encodeURIComponent((params as any).keyword ?? (params as any).query ?? "")}`,
      {},
    ).catch(() => ({ code: 0, songs: [] } as any)),
  getNeteaseLyrics: (params: GetLyricsByNeteaseParams) =>
    http<GetLyricsByNeteaseResponse>(
      `/api/lyrics/netease?id=${encodeURIComponent(String((params as any).id ?? ""))}`,
    ).catch(() => ({} as any)),
  searchLrclibLyrics: (params: SearchSongByLrclibParams) =>
    http<SearchSongByLrclibResponse[]>(
      `/api/lyrics/lrclib?${new URLSearchParams(params as any).toString()}`,
    ).catch(() => []),

  // ---------- local music ----------
  scanLocalMusic: (dirs: string[]) =>
    http<LocalMusicItem[]>("/api/local-music/scan", {
      method: "POST",
      body: JSON.stringify(dirs),
    }).catch(() => []),
  deleteLocalMusicFile: (filePath: string) =>
    http<boolean>("/api/local-music", {
      method: "DELETE",
      body: JSON.stringify({ filePath }),
    }).catch(() => false),

  // ---------- 设置/代理 ----------
  setProxySettings: (_proxySettings: ProxySettings) => noopAsync(), // 代理在服务端配置
  getAppVersion: async () => {
    try {
      const data = await http<{ version: string }>("/api/version");
      return data?.version ?? "1.0.0";
    } catch {
      return "1.0.0";
    }
  },
  isDev: async () => false,

  // ---------- 裁剪类：桌面专属，Web 无意义 ----------
  openExternal: async (url: string) => {
    try {
      window.open(url, "_blank", "noopener,noreferrer");
      return true;
    } catch {
      return false;
    }
  },
  selectDirectory: async () => null,
  selectFile: async () => null,
  showFileInFolder: async () => false,
  openDirectory: async () => false,
  getFonts: async () => [],
  getPlatform: () => "linux" as AppPlatForm,
  updatePlaybackState: noop,

  navigate: noopVoidFn,
  onShortcutCommand: noopVoidFn,
  registerShortcut: async () => false,
  unregisterShortcut: noopAsync,
  registerAllShortcuts: noopAsync,
  unregisterAllShortcuts: noopAsync,
  onPlayerCommand: noopVoidFn,

  isSupportAutoUpdate: () => false,
  checkAppUpdate: async () => ({ isUpdateAvailable: false } as any),
  onUpdateAvailable: noopVoidFn,
  downloadAppUpdate: noopAsync,
  onDownloadAppProgress: noopVoidFn,
  quitAndInstall: noopAsync,

  toggleMiniPlayer: noopAsync,
  minimizeWindow: noop,
  toggleMaximizeWindow: noop,
  closeWindow: noop,
  isMaximized: async () => false,
  onWindowMaximizeChange: noopVoidFn,
  isFullScreen: async () => false,
  onWindowFullScreenChange: noopVoidFn,
  toggleDevTools: noop,
};

export default electronShim;
