/**
 * PATCH /api/settings：校验后更新 app-settings。
 * - downloadPath：授权边界校验（validateSettingsDownloadPath）。
 * - ffmpegPath：非空时实测 `ffmpeg -version` 验证，失败返回 400 + 原因；
 *   保存成功后使服务端 ffmpeg 解析缓存失效（v1.0.7）。
 */
import { validateSettingsDownloadPath, type HandlerResult, type RouteContext } from "./config";
import { invalidateFfmpegResolution, probeFfmpeg } from "./download";
import { appSettingsStore } from "./store";

const ALLOWED_FIELDS = [
  "audioQuality",
  "themeMode",
  "displayMode",
  "primaryColor",
  "showSearchHistory",
] as const;

export async function handleSettingsRoute(ctx: RouteContext): Promise<HandlerResult | null> {
  if (ctx.method !== "PATCH" || ctx.pathname !== "/api/settings") return null;

  const incoming = ctx.body?.appSettings ?? ctx.body ?? {};
  if (typeof incoming !== "object" || Array.isArray(incoming)) {
    return { status: 400, body: { error: "settings 必须是对象" } };
  }

  const current = (appSettingsStore.get("appSettings") ?? {}) as Record<string, any>;
  const next: Record<string, any> = { ...current };
  let ffmpegChanged = false;

  if (incoming.downloadPath !== undefined) {
    try {
      next.downloadPath = await validateSettingsDownloadPath(String(incoming.downloadPath));
    } catch (err) {
      console.error("[settings] downloadPath 校验失败:", err);
      return { status: 400, body: { error: (err as Error).message } };
    }
  }

  if (incoming.ffmpegPath !== undefined) {
    const raw = String(incoming.ffmpegPath).trim();
    if (raw) {
      // fail-fast：保存前实测该路径可执行，避免下载到一半才发现 ffmpeg 不可用
      const probe = await probeFfmpeg(raw);
      if (!probe.ok) {
        console.error("[settings] ffmpegPath 校验失败:", raw, probe.error);
        return { status: 400, body: { error: `FFmpeg 路径不可用: ${probe.error}` } };
      }
    }
    if (raw !== String(current.ffmpegPath ?? "").trim()) ffmpegChanged = true;
    next.ffmpegPath = raw;
  }

  // 仅接受白名单字段，避免前端任意写服务端配置
  for (const key of ALLOWED_FIELDS) {
    if (incoming[key] !== undefined) next[key] = incoming[key];
  }

  appSettingsStore.set("appSettings", next);
  if (ffmpegChanged) invalidateFfmpegResolution();
  return { body: { ok: true, appSettings: next } };
}
