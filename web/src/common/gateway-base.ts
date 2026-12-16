/**
 * 统一网关挂载基路径。
 *
 * 生产包固定挂在 /app/wood3n-biu 下（与 app/ui/config 的 gatewayPrefix 一致）。
 * 前端所有 API/WS 调用必须用绝对路径（以 / 开头）拼上该前缀：
 * 若页面 URL 是 /app/wood3n-biu（无尾斜杠），相对路径会被浏览器解析到 /app/*，
 * 而统一网关只路由 /app/wood3n-biu/*，导致 404。
 * 本地 dev server（rsbuild dev）挂在根路径，无需前缀。
 */
const GATEWAY_PREFIX = "/app/wood3n-biu";

export const API_BASE: string =
  typeof import.meta.env !== "undefined" && import.meta.env.DEV ? "" : GATEWAY_PREFIX;
