# Biu音乐 headless Node 服务

纯 Node 22 服务（HTTP + WebSocket，仅监听 Unix Socket），承接原 Electron 主进程的 store / cookie / 下载 / 歌词 / B站 API 代理能力。前端经 fnOS 统一网关访问。

## 启动

由 `cmd/main` 注入环境变量后运行打包好的单文件：

```sh
WWW_DIR=/path/to/app/www \
SOCKET_PATH=/path/to/app.sock \
GATEWAY_PREFIX=/app/biu \
TRIM_PKGVAR=/path/to/pkgvar \
TRIM_DATA_SHARE_PATHS=/vol1/1000/biu/music \
wizard_download_dir=/vol1/1000/music/Biu音乐 \
BIU_ENCRYPT_KEY=<random> \
node app/server/biu-server.mjs
```

探活（连一次 socket 请求 `/health`，成功退出 0，失败退出 1）：

```sh
node app/server/biu-server.mjs --healthcheck /path/to/app.sock
```

`SIGTERM` / `SIGINT` 会 abort 下载任务、按暂停态持久化、关闭 WS 与 socket 后退出。

## 环境变量

| 变量 | 说明 |
|---|---|
| `TRIM_PKGVAR` | store / cookies.json / 加密密钥落盘目录（必须可写） |
| `TRIM_DATA_SHARE_PATHS` | fnOS 授权的 data-share 路径，冒号/分号/换行分隔；首个作为下载目录兜底 |
| `wizard_download_dir` | 安装向导填写的下载目录；严格校验 `/vol*`、拒绝 `..` 与符号链接逃逸，且必须落在授权目录内 |
| `WWW_DIR` | 前端静态资源目录（含 `index.html`） |
| `SOCKET_PATH` | Unix Socket 路径（不监听 TCP） |
| `GATEWAY_PREFIX` | 网关前缀，默认 `/app/biu`；网关保留或剥离前缀均可识别 |
| `BIU_ENCRYPT_KEY` | `user-login-info` 的 AES-256-GCM 主密钥，务必注入随机值 |
| `BIU_FFMPEG_PATH` | ffmpeg 路径（最高优先级）。完整优先级：本变量 > 设置页 `ffmpegPath`（保存实测验证）> 系统 PATH（含 `/usr/local/bin` `/usr/bin` `/bin` `/opt/bin`）> 内置 `app/server/ffmpeg-<arch>`（amd64/arm64，按 `TRIM_SYS_ARCH`）> 旧名 `ffmpeg-linux` |

下载目录优先级：`wizard_download_dir` > `TRIM_DATA_SHARE_PATHS` 首个 > 报错退出（`process.exit(1)`）。

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | `{ok:true,version}` |
| GET | `/api/version` | `{version}` |
| GET/PUT/DELETE | `/api/store/:name` | 5 个 JSON store 的读写 |
| GET | `/api/cookie/:name` | 仅返回非敏感 cookie（bili_jct/buvid3/buvid4 等），**SESSDATA 不暴露** |
| PUT | `/api/cookie` | `{name,value,expirationDate?}` 写入服务端 jar |
| GET | `/api/downloads` | 任务列表 |
| POST | `/api/downloads` | 新增任务 `MediaDownloadInfo`，返回 `{id}` |
| POST | `/api/downloads/batch` | 批量新增，返回 `{ids}` |
| POST | `/api/downloads/:id/:action` | `pause`/`resume`/`cancel`/`retry` |
| DELETE | `/api/downloads` | 清空任务 |
| GET | `/api/lyrics/netease/search?q=`、`/api/lyrics/netease?id=`、`/api/lyrics/lrclib?...` | 第三方歌词 |
| PATCH | `/api/settings` | 校验后写 `appSettings`（downloadPath 边界校验；ffmpegPath 保存前实测 `ffmpeg -version`） |
| GET | `/api/system/ffmpeg` | 当前生效的 ffmpeg：`{ok, path, source, version}` 或 `{ok:false, error}` |
| POST | `/api/bili/proxy` | 通用 B站代理 `{method,url,params,data,useWbi,useCSRF,useFormData}`，仅允许 B站 https 域，返回上游原始响应 |
| WS | `/ws` | 下载进度 `{type:"download", data:[...], syncType:"full"\|"update"}` |

所有路径同时兼容带 `GATEWAY_PREFIX` 与不带前缀两种形式。

## 构建

```sh
npm install
npm run build   # esbuild 打包到 ../app/server/biu-server.mjs
npm run check   # 校验可打包（输出 /tmp/biu-check.mjs）
```

依赖均为纯 JS（tough-cookie / ws / es-toolkit / p-queue）。HTTP 客户端用 Node 22 原生 `fetch`、ffmpeg 转换用 `child_process.spawn` 直接调用二进制——避免 got/http2-wrapper 与 fluent-ffmpeg 的 CJS 动态 `require` 在 ESM 单文件中触发 `Dynamic require ... is not supported`。Web 服务用 Node 原生 http，无 express、无原生模块，esbuild 可直接 bundle 成单文件而无需额外 banner。
