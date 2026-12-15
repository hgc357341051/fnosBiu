# Biu音乐 · Web 前端（headless 版）

源自开源项目 [wood3n/biu](https://github.com/wood3n/biu)（master 7d49920），改造为飞牛 fnOS 原生应用的 **Web 前端**。原项目是 Electron 桌面应用（React 19 + TypeScript + Rsbuild），本目录剥离 Electron 外壳，保留全部业务代码，仅替换传输层，使其可由浏览器经 fnOS 统一网关访问。

## 与原版的差异（改造点）

1. **移除 Electron 构建**
   - `rsbuild.config.ts` 删除 `pluginElectron()`（原会在 `onAfterBuild` 触发 electron-builder）。保留 `pluginReact` / `pluginSvgr`，`assetPrefix: "./"`。
   - `package.json` 删除 `electron` / `electron-builder` / `electron-updater` / `electron-is-dev` / `electron-store` 等桌面依赖，删除 `postinstall`/`prepare` 脚本；`build` 仅 `rsbuild build`。
   - `engines.node=22.17.1`、`packageManager=pnpm@10.24.0`、`.npmrc` 的 `engine-strict=true` 均保留（与 CI 工具链一致）。

2. **`window.electron` → HTTP/WS 适配层**
   - 新增 `src/common/electron-shim.ts`，导出与原 `ElectronAPI` 同签名的对象，在 `src/index.tsx` 入口赋值 `(window as any).electron = electronShim`。
   - store/cookie/download/lyrics/local-music → `fetch('/api/...')`
   - 下载进度 `syncMediaDownloadTaskList` → `WebSocket /ws`（含断线重连）。兼容后端 `{type:"download",data:[...],syncType:"full"|"update"}` 与原 `{type:"full"|"update",data:[...]}` 两种 payload：以 `syncType ?? type` 判定全量/增量，归一化后交给前端（前端消费 `payload.type`）。
   - `openExternal` → `window.open`
   - 桌面专属项（窗口控制、全局快捷键、自动更新、目录/文件对话框、平台判断等）→ no-op 或默认值。

3. **B站请求统一走后端代理（CORS 核心）**
   - 新增 `src/service/request/bili-proxy-adapter.ts`：axios 自定义 adapter，把所有 B站请求隧道化到后端 `POST /api/bili/proxy`。
   - `src/service/request/index.ts` 给所有 axios 实例挂该 adapter。**service 层 38 个文件、baseURL 均无需改动**（baseURL 仅作为目标主机信息传给后端）。
   - 职责：前端保留 WBI 签名、CSRF 注入（原拦截器不变）；后端注入匿名 Cookie（bili_ticket/buvid4）、Referer、Origin、UA 并透传结果。adapter 传 `useWbi:false,useCSRF:false` 避免后端重复签名。

4. **设置页改造**
   - `src/pages/settings/system-settings.tsx`：下载目录/FFmpeg 路径由“对话框选择”改为手填绝对路径；隐藏字体、窗口关闭、开机自启、自动更新按钮等桌面项。下载目录保存沿用原 `watch → updateSettings → setStore(app-settings) → PUT /api/store/app-settings` 链路（后端在该写入点做目录边界校验，见后端契约）。

## 构建

```bash
pnpm install --frozen-lockfile   # 需 Node 22.17.1 + pnpm 10.24.0
pnpm build                       # 产物在 dist/web/（index.html + static/）
```

CI 会将 `dist/web/` 内容清空重铺到 `app/www/`（见 `docs/ARCHITECTURE.md` §7）。

## lockfile

`pnpm-lock.yaml` 已按删减后的依赖**重新生成**，`pnpm install --frozen-lockfile` 校验通过（CI 无需改为普通 `pnpm install`）。

## 最小可运行子集（已覆盖）

- ✅ 搜索、播放、歌单、推荐、历史、稍后再看（service 层经代理，业务逻辑未动）
- ✅ 下载全流程（任务增删改、分块/断点续传/ffmpeg 由后端承接；前端 UI + WS 进度）
- ✅ 歌词（网易/LrcLib 走 /api/lyrics）
- ✅ 设置页下载目录手填与持久化
- ✅ 登录态（后端 CookieJar 持有 SESSDATA，前端只拿状态；二维码/密码登录走代理）

## 未覆盖 / 已知限制（需后端或后续支持）

- ⚠️ **后端契约依赖**：`/api/bili/proxy`、`/api/store/:name`、`/api/cookie/:name`、`/api/downloads*`、`/api/lyrics/*`、`/ws`、`/api/version` 必须按 `docs/ARCHITECTURE.md` §5 实现；代理需注入匿名 cookie 与通用请求头，且**不要重复做 WBI/CSRF 签名**。
- ⚠️ 极验（geetest）风控验证弹窗依赖桌面 webview 交互，headless 下可能失效；`response-interceptors.ts` 已保留但需实测。
- ⚠️ 字体选择、窗口/托盘/迷你播放器、全局快捷键、应用内自动更新：已裁剪（由浏览器/应用中心承担）。
- ⚠️ 目录选择对话框：改为手填路径，用户需在飞牛「应用设置 → 授权目录设置」中授权该目录。
- ⚠️ B站服务端出口 IP 风控、ffmpeg 架构兼容、网关是否支持 WebSocket 升级：需目标机实测。
- ⚠️ 许可：原项目为 PolyForm-Noncommercial-1.0.0（禁止商用），分发前由发布者自行评估合规。

## 依赖说明

`electron-log` 保留（仅用其 `/renderer` 纯浏览器入口，5 处 import：`src/common/utils/audio.ts`、`play-report.ts`、`src/layout/index.tsx`、`src/pages/music-recommend/new-music-top.tsx`、`src/store/play-list.ts`），它不是 Electron 运行时依赖，仅作 console logger。
