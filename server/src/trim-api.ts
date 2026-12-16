/**
 * fnOS 开放 API 后端调用（统一网关 Unix Socket）。
 *
 * 规范来源：https://developer.fnnas.com/api/calling/
 *   POST /api/v1/trimapp
 *   Unix Socket: /var/run/trim_open_gateway_apiscope.socket
 *   Authorization: Bearer <TRIM_API_TOKEN>
 *   body: { reqId, req, appName, data }
 *
 * 规范要点：
 * - 后端 API 只能由应用服务端通过 Unix Socket 调用，禁止在前端调用或暴露 token。
 * - TRIM_API_TOKEN 可能在重装/重新注册后变化，每次调用都从当前进程环境读取，不持久化。
 *
 * 本模块用于补齐环境变量覆盖不到的授权来源：管理员在「应用设置 → 授权目录」
 * 添加的应用共享授权路径不会写入 TRIM_DATA_SHARE_PATHS（该变量只来自
 * config/resource 静态声明），必须通过 trim.file.getSharedAccessibleFolders 查询。
 */
import http from "node:http";

const DEFAULT_API_SOCKET = "/var/run/trim_open_gateway_apiscope.socket";
const API_PATH = "/api/v1/trimapp";

export interface TrimApiEnvelope<T = any> {
  reqId: string;
  code: number;
  msg: string;
  data: T;
}

let seq = 0;

/** 调用开放 API。失败时抛错，由调用方决定降级策略。 */
export function callTrimApi<T = any>(req: string, data: Record<string, any> = {}): Promise<TrimApiEnvelope<T>> {
  const token = process.env.TRIM_API_TOKEN ?? "";
  if (!token) return Promise.reject(new Error("TRIM_API_TOKEN 未注入到服务进程"));

  const socketPath = process.env.TRIM_API_SOCKET?.trim() || DEFAULT_API_SOCKET;
  const appName = process.env.TRIM_APPNAME?.trim() || "wood3n-biu";
  const reqId = `${Date.now()}-${++seq}`;
  const payload = JSON.stringify({ reqId, req, appName, data });

  return new Promise<TrimApiEnvelope<T>>((resolve, reject) => {
    const upstream = http.request(
      {
        socketPath,
        path: API_PATH,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: 5_000,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body) as TrimApiEnvelope<T>;
            if (parsed.code !== 0) {
              reject(new Error(`${req} 返回 code=${parsed.code} msg=${parsed.msg || "无错误信息"}`));
              return;
            }
            resolve(parsed);
          } catch (err) {
            reject(new Error(`${req} 返回非 JSON: ${body.slice(0, 200)} (${(err as Error).message})`));
          }
        });
      },
    );
    upstream.on("timeout", () => upstream.destroy(new Error(`${req} 调用超时 (${socketPath})`)));
    upstream.on("error", reject);
    upstream.write(payload);
    upstream.end();
  });
}

let sharedFoldersCache: { at: number; paths: string[] } | null = null;
const CACHE_MS = 3_000;

/**
 * 查询管理员授权给本应用的所有共享目录。
 * 结果做 3 秒短缓存：避免每次设置保存都打 socket，同时保证授权变更后能快速生效。
 */
export async function getSharedAccessibleFolders(): Promise<string[]> {
  if (sharedFoldersCache && Date.now() - sharedFoldersCache.at < CACHE_MS) {
    return sharedFoldersCache.paths;
  }
  const res = await callTrimApi<{ paths?: string[] }>("trim.file.getSharedAccessibleFolders");
  const paths = Array.isArray(res.data?.paths)
    ? res.data.paths.filter((p): p is string => typeof p === "string" && p.startsWith("/"))
    : [];
  sharedFoldersCache = { at: Date.now(), paths };
  return paths;
}

/** 授权被移除后立刻让缓存失效，避免 3 秒内仍放行旧目录。 */
export function invalidateSharedFoldersCache(): void {
  sharedFoldersCache = null;
}
