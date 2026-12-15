import { createRoot } from "react-dom/client";
import { HashRouter } from "react-router";

import electronShim from "./common/electron-shim";
import { App } from "./app";

// fnOS headless Web 版：用 HTTP/WS 适配层替换 Electron IPC（需在 App 挂载前注入）
(window as any).electron = electronShim;

const root = createRoot(document.getElementById("root") as Element);
root.render(
  <HashRouter>
    <App />
  </HashRouter>,
);
