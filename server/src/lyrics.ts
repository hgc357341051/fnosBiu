/** 网易云 / LRCLIB 歌词代理（纯 got，零 Electron 依赖）。 */
import { requestJson, UserAgent, type HandlerResult, type RouteContext } from "./config";

function queryObject(url: URL): Record<string, string> {
  return Object.fromEntries(url.searchParams.entries());
}

export async function handleLyricsRoute(ctx: RouteContext): Promise<HandlerResult | null> {
  if (ctx.method !== "GET") return null;
  const params = queryObject(ctx.url);
  const headers = {
    Referer: "https://music.163.com/",
    origin: "https://music.163.com",
    "user-agent": UserAgent,
  };

  try {
    if (ctx.pathname === "/api/lyrics/netease/search") {
      const body = await requestJson("https://interface.music.163.com/api/search/get", {
        searchParams: params,
        timeoutMs: 10_000,
        retries: 3,
        headers,
      });
      return { body };
    }
    if (ctx.pathname === "/api/lyrics/netease") {
      const body = await requestJson("https://interface.music.163.com/api/song/lyric", {
        searchParams: { ...params, tv: -1, lv: -1, rv: -1, kv: -1, _nmclfl: 1 },
        timeoutMs: 10_000,
        retries: 3,
        headers,
      });
      return { body };
    }
    if (ctx.pathname === "/api/lyrics/lrclib") {
      const body = await requestJson("https://lrclib.net/api/search", {
        searchParams: params,
        timeoutMs: 10_000,
        retries: 3,
        headers: { "user-agent": UserAgent },
      });
      return { body };
    }
  } catch (err) {
    console.error(`[lyrics] 请求第三方歌词失败 ${ctx.pathname}:`, err);
    return { status: 502, body: { error: "歌词服务请求失败" } };
  }
  return null;
}
