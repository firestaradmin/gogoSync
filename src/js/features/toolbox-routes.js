import { registerRoute } from "../core/router.js";

const tools = [
  ["batch-rename", "批量重命名", "ri-edit-2-line", () => import("./file-toolbox/rename.js"), "mountRename"],
  ["batch-organize", "批量文件整理", "ri-folder-transfer-line", () => import("./file-toolbox/organize.js"), "mountOrganize"],
  ["tool-images", "图片处理", "ri-image-edit-line", () => import("./tool-images.js"), "bindEvents", true],
  ["file-verification", "文件校验", "ri-shield-check-line", () => import("./file-verification.js"), "loadFileVerification", true],
  ["disk-usage", "磁盘占用", "ri-pie-chart-2-line", () => import("./disk-usage.js"), "loadDiskUsage", true],
];

export function registerToolboxRoutes() {
  for (const [path, title, icon, load, mount, retain] of tools) {
    let retained;
    registerRoute({
      path, title, icon,
      navGroup: "辅助工具",
      render: () => `<div class="utility-route" aria-label="${title}" tabindex="-1"><p role="status">正在加载…</p></div>`,
      bindEvents() {
        let container = document.querySelector("#content-body > .utility-route");
        if (retained) {
          container.replaceWith(retained);
          retained.focus({ preventScroll: true });
          return;
        }
        let disposed = false;
        let cleanup;
        container.focus({ preventScroll: true });
        load().then((module) => {
          if (disposed) return;
          if (module.render) container.innerHTML = module.render();
          else container.replaceChildren();
          cleanup = module[mount](container);
          if (retain) retained = container;
        }).catch((error) => {
          if (disposed) return;
          console.error(`[toolbox] ${path}`, error);
          const message = document.createElement("p");
          message.setAttribute("role", "alert");
          message.textContent = "无法加载工具，请切换页面后重试。";
          container.replaceChildren(message);
        });
        return () => {
          disposed = true;
          if (!retain && typeof cleanup === "function") cleanup();
        };
      },
    });
  }
}
