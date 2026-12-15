/**
 * fnOS headless Web 版：window.electron 注入。
 *
 * 必须作为入口的第一个 import（副作用模块）：ESM 打包会提升所有 import，
 * app/layout 等模块存在顶层 window.electron 求值（如 getPlatform），
 * 若注入晚于它们求值会直接 TypeError。
 */
import electronShim from "./electron-shim";

(window as any).electron = electronShim;
