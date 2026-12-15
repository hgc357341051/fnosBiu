/** PATCH /api/settings：校验后更新 app-settings（核心是 downloadPath 的授权边界校验）。 */
import { validateSettingsDownloadPath, type HandlerResult, type RouteContext } from "./config";
import { appSettingsStore } from "./store";

export function handleSettingsRoute(ctx: RouteContext): HandlerResult | null {
  if (ctx.method !== "PATCH" || ctx.pathname !== "/api/settings") return null;

  const incoming = ctx.body?.appSettings ?? ctx.body ?? {};
  if (typeof incoming !== "object" || Array.isArray(incoming)) {
    return { status: 400, body: { error: "settings 必须是对象" } };
  }

  const current = (appSettingsStore.get("appSettings") ?? {}) as Record<string, any>;
  const next: Record<string, any> = { ...current };

  if (incoming.downloadPath !== undefined) {
    try {
      next.downloadPath = validateSettingsDownloadPath(String(incoming.downloadPath));
    } catch (err) {
      console.error("[settings] downloadPath 校验失败:", err);
      return { status: 400, body: { error: (err as Error).message } };
    }
  }

  // 仅接受白名单字段，避免前端任意写服务端配置
  const allowed = ["downloadPath", "audioQuality", "themeMode", "displayMode", "primaryColor", "showSearchHistory"];
  for (const key of allowed) {
    if (key !== "downloadPath" && incoming[key] !== undefined) next[key] = incoming[key];
  }

  appSettingsStore.set("appSettings", next);
  return { body: { ok: true, appSettings: next } };
}
