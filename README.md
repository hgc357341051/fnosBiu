# Biu音乐 · 飞牛 fnOS 应用

> 把 B 站音乐作为资源库，自动下载到你指定的飞牛文件保存目录。

- **上游项目**：[wood3n/biu](https://github.com/wood3n/biu)（开发者 wood3n）
- **本适配项目**：[hgc357341051/fnosBiu](https://github.com/hgc357341051/fnosBiu)（发布者 高富帅）
- **应用版本**：1.0.0　**运行方式**：原生应用（headless Node Web 服务 + 统一网关）
- **许可提醒**：上游为 PolyForm-Noncommercial-1.0.0（禁止商用），上架分发前请发布者自行评估合规风险。

## 它是什么

上游 biu 是一个 Electron 桌面音乐客户端。本仓库把它改造为可在飞牛 fnOS 上运行的原生应用：

- 去掉 Electron/GUI，改为纯 Node 服务，监听 Unix Socket，经飞牛统一网关（`/app/wood3n-biu`）访问；
- 保留搜索、播放、歌单、歌词等业务前端，浏览器请求经后端代理转发到 B 站（解决 CORS 与 Cookie 注入）；
- 下载目录支持三种方式（可组合）：安装向导填写 `/vol*` 绝对路径；**推荐**在「应用设置 → 可访问文件」中添加自己的文件夹并授予读写（系统经 `TRIM_DATA_ACCESSIBLE_PATHS` 注入）；或直接使用系统共享目录 `biu/music`。也可在应用 Web 设置页随时修改。下载走上游的分块并发 + 断点续传 + ffmpeg 转封装逻辑。

## 安装与使用

1. 从 Releases 下载 `biu-all-<version>.fpk`（正式签名包）。
2. 在飞牛「应用中心 → 手动安装」上传，或用 `appcenter-cli install-fpk biu-all-1.0.0.fpk`。
3. 安装向导「音乐下载目录」**建议留空**（默认使用共享目录 `biu/music`）。
4. 如需保存到自己的目录（如 `/vol2/1000/video/music`）：打开 应用设置 → 可访问文件 → 点「+ 添加」选择该文件夹并授予**读写**，然后重启应用。
5. 在应用内搜索/播放，选择下载即可自动保存到所选目录；也可在应用 Web 设置页随时修改下载目录。

> 向导中填写的路径若尚未在「可访问文件」中授权，应用会自动回退到系统目录并在日志中提示，不会导致启动失败。

## 目录结构

`package/` 是干净的 fnpack 应用包目录（`fnpack build -d package`），仓库根其余部分是源码，不会进包。

| 路径 | 说明 |
| --- | --- |
| `package/manifest`、`package/config/`、`package/cmd/` | fnOS 应用包元数据、权限、生命周期脚本（v1.0.9 起无向导：下载目录由 Web 设置页管理） |
| `package/ICON.PNG` / `package/ICON_256.PNG` | 应用图标（64×64 / 256×256） |
| `package/app/ui/` | 桌面入口配置与图标 |
| `package/app/www/` | Web 前端产物（CI 从 `web/dist/web` 重铺，不入 git） |
| `package/app/server/` | headless 服务 bundle 与随包 Node 运行时（CI 生成，不入 git） |
| `web/` | 改造后的 biu 前端源码（移除 Electron，新增 bridge shim） |
| `server/` | headless Node 服务源码 |
| `scripts/` | CI 版本注入、产物校验、服务打包脚本 |
| `.github/workflows/release.yml` | 自动打包发布工作流 |
| `assets/sponsor-qr.png` | 赞赏码 |

## 本地调试

```bash
# 1) 前端
cd web
ELECTRON_SKIP_BINARY_DOWNLOAD=1 pnpm install --frozen-lockfile
pnpm build                       # → web/dist/web

# 2) Node 服务打包（需 esbuild）
cd ..
npm install -g esbuild
node scripts/bundle_server.mjs   # → app/server/biu-server.mjs

# 3) 手动把 web/dist/web 拷到 package/app/www，Node 运行时放到 package/app/server/runtime 后：
fnpack build --nosign -d package  # 仅本地调试，不能上架
appcenter-cli install-fpk wood3n-biu.fpk
```

`--nosign` 包仅用于本地调试，官方开发者平台拒收。正式包走 CI 签名流程。

## 自动打包发布

触发方式：推送 `v*` tag（如 `v1.0.0`），或在 Actions 页手动触发 `workflow_dispatch`。

流程：Node 22.17.1 + pnpm 10.24.0 → 前端构建 → 重铺 `app/www` → esbuild 打包服务 → 下载 amd64/arm64 Node 运行时 → 还原签名材料 → `fnpack build --key --cert` → 校验产物 → 上传 GitHub Release。

需要在仓库 **Settings → Secrets and variables → Actions** 配置：

| Secret | 内容 | 生成方式 |
| --- | --- | --- |
| `FNPACK_KEY_B64` | 开发者私钥 `developer.key` 的单行 base64 | `base64 -w0 developer.key` |
| `FNPACK_CERT_B64` | 官方签发证书 `developer.crt` 的单行 base64 | `base64 -w0 developer.crt` |

> 私钥只在本地 `.signing/`（已 gitignore）与 GitHub Secrets 两处，绝不入库；缺失时工作流直接失败，不会回退到未签名包。证书需先在飞牛开发者中心用 CSR 申请签发。

## 待实测 / 待确认

详见 `.workbuddy/research/ARCHITECTURE.md` 第 8 节。要点：目标机 fnOS 真实版本、`platform=all` 双架构能否过审、网关是否支持 WebSocket 升级、ffmpeg 在各架构的动态库兼容、B 站服务端出口 IP 风控。

## 打赏一下

如果这个项目帮到了你，可以扫码赞赏（赞赏码同时嵌在应用描述中）：

![赞赏码](assets/sponsor-qr.png)

> 为碎银几两~ 你的支持是持续维护的动力。
