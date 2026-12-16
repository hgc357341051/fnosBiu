import { defineConfig } from "@rsbuild/core";
import { pluginReact } from "@rsbuild/plugin-react";
import { pluginSvgr } from "@rsbuild/plugin-svgr";

// fnOS headless Web 版：已移除 pluginElectron（原会在 onAfterBuild 触发 electron-builder）
// 生产构建固定挂在统一网关 /app/wood3n_biu 下，资源引用必须绝对路径（可用 BIU_ASSET_PREFIX 覆盖）；
// 相对路径 "./" 在页面 URL /app/wood3n_biu（无尾斜杠）下会被解析到 /app/* 导致 404。
const assetPrefix = process.env.BIU_ASSET_PREFIX ?? "/app/wood3n_biu/";

export default defineConfig({
  output: {
    distPath: {
      root: "./dist/web",
    },
    assetPrefix,
    cleanDistPath: true,
  },
  performance: {
    removeMomentLocale: true,
  },
  html: {
    template: "./src/index.html",
  },
  plugins: [
    pluginReact(),
    pluginSvgr({
      svgrOptions: {
        exportType: "named",
        // Enable SVGO to optimize inline SVGs
        svgo: true,
        svgoConfig: {
          plugins: [
            {
              name: "preset-default",
              params: { overrides: { removeViewBox: false } },
            },
          ],
        },
      },
    }),
  ],
  dev: {
    writeToDisk: true,
    lazyCompilation: false,
    cliShortcuts: false,
    // 开发环境相对路径，保证通过 file:// 加载时静态资源能正确引用
    assetPrefix: "./",
  },
  server: {
    port: 5678,
    strictPort: false,
    printUrls: false,
    open: false,
    compress: false,
  },
});
