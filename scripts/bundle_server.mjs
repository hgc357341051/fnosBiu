#!/usr/bin/env node
/**
 * 把 headless Node 服务源码 bundle 成单文件，供 fnpack 随包分发。
 *
 * 布局契约：package/ 是干净的 fnpack 包目录，仓库根仅为源码仓库。
 *   input : server/src/main.ts        （仓库根，源码）
 *   output: package/app/server/biu-server.mjs （包目录）
 *
 * 为什么 bundle：随包只带一个 .mjs + Node 运行时，避免把 node_modules 整个打进包，
 * 也避免 fnOS 上的依赖解析/原生模块编译问题。headless 服务应保持纯 JS 依赖
 * （bili-proxy 用 got、store 用 JSON 文件等），不引入需要 node-gyp 编译的原生模块。
 *
 * 关键：必须注入 createRequire banner。bundle 成 ESM 后，CJS 依赖（如 fluent-ffmpeg）
 * 里的 `require("path")` 会以 ESM 方式执行并抛
 *   Error: Dynamic require of "path" is not supported
 * 导致服务一启动就崩。banner 用 node:module 的 createRequire 在顶层定义 require，
 * 把 CJS 动态 require 桥接回 Node，装机后服务才能正常启动。
 *
 * esbuild 解析：pnpm 严格隔离，从仓库根 `import "esbuild"` 找不到依赖。
 * 依次尝试 web/node_modules → server/node_modules（CI 在 release.yml 中把 esbuild
 * 装为 web 的直接依赖；本地也可用 server 的 esbuild）。
 *
 * 运行：node scripts/bundle_server.mjs
 */
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "server", "src", "main.ts");
const outfile = path.join(root, "package", "app", "server", "biu-server.mjs");

// 依次从 web、server 的 package.json 解析 esbuild（两者 node_modules 由 CI/本地安装）。
let esbuild;
let resolvedFrom = "";
for (const anchor of ["web", "server"]) {
  try {
    esbuild = createRequire(path.join(root, anchor, "package.json"))("esbuild");
    resolvedFrom = anchor;
    break;
  } catch {
    // 尝试下一个位置
  }
}
if (!esbuild) {
  console.error(
    "FAIL 无法从 web/node_modules 或 server/node_modules 解析 esbuild。请执行：\n" +
    "  pnpm --dir web add -D esbuild@0.25.10\n" +
    "或： pnpm --dir server add -D esbuild@0.25.10",
  );
  process.exit(1);
}
console.log(`esbuild resolved from: ${resolvedFrom}/node_modules`);

await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  outfile,
  // 第一行 shebang 便于 cmd/main 直接执行；随后注入 createRequire 桥接 CJS 动态 require。
  // 变量名用 _biuCreateRequire 避免与 bundle 内已有标识符冲突；暴露的 require 名字不可改
  // （CJS 依赖里的 require("path") 等需要这个绑定）。
  banner: {
    js:
      "#!/usr/bin/env node\n" +
      'import { createRequire as _biuCreateRequire } from "node:module";\n' +
      "const require = _biuCreateRequire(import.meta.url);\n",
  },
  logLevel: "info",
});

console.log(`bundled: ${path.relative(root, outfile)}`);
