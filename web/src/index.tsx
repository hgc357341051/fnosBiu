import { createRoot } from "react-dom/client";
import { HashRouter } from "react-router";

// 必须最先执行：注入 window.electron 适配层（副作用模块，先于所有业务模块求值）
import "./common/install-electron-shim";
import { App } from "./app";

const root = createRoot(document.getElementById("root") as Element);
root.render(
  <HashRouter>
    <App />
  </HashRouter>,
);
