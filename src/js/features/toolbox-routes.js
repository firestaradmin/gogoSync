import { registerRoute } from "../core/router.js";

const tools = [
  {
    path: "toolbox",
    title: "工具箱总览",
    icon: "ri-apps-2-line",
    load: () => import("./toolbox-hub.js"),
    mount: "mountToolboxHub",
    retain: false,
    workbench: false,
  },
  {
    path: "batch-rename",
    title: "批量重命名",
    titlePrefix: "工具箱",
    icon: "ri-edit-2-line",
    load: () => import("./file-toolbox/rename.js"),
    mount: "mountRename",
    retain: false,
    workbench: true,
  },
  {
    path: "batch-organize",
    title: "批量文件整理",
    titlePrefix: "工具箱",
    icon: "ri-folder-transfer-line",
    load: () => import("./file-toolbox/organize.js"),
    mount: "mountOrganize",
    retain: false,
    workbench: true,
  },
  {
    path: "tool-images",
    title: "图片处理",
    titlePrefix: "工具箱",
    icon: "ri-image-edit-line",
    load: () => import("./tool-images.js"),
    mount: "bindEvents",
    retain: true,
    workbench: true,
  },
  {
    path: "file-verification",
    title: "文件校验",
    titlePrefix: "工具箱",
    icon: "ri-shield-check-line",
    load: () => import("./file-verification.js"),
    mount: "loadFileVerification",
    retain: true,
    workbench: true,
  },
  {
    path: "disk-usage",
    title: "磁盘占用",
    titlePrefix: "工具箱",
    icon: "ri-pie-chart-2-line",
    load: () => import("./disk-usage.js"),
    mount: "loadDiskUsage",
    retain: true,
    workbench: false,
  },
];

export function registerToolboxRoutes() {
  for (const { path, title, titlePrefix, icon, load, mount, retain, workbench } of tools) {
    let retained;
    let retainedHandle;
    const routeClass = workbench ? "utility-route utility-route--workbench" : "utility-route";

    registerRoute({
      path,
      title,
      titlePrefix,
      icon,
      navGroup: "辅助工具",
      render: () => `<div class="${routeClass}" aria-label="${title}" tabindex="-1"><p role="status">正在加载…</p></div>`,
      bindEvents() {
        const container = document.querySelector("#content-body > .utility-route");
        if (retained) {
          container.replaceWith(retained);
          retained.focus({ preventScroll: true });
          if (typeof retainedHandle?.activate === "function") retainedHandle.activate();
          return () => {
            if (typeof retainedHandle?.deactivate === "function") retainedHandle.deactivate();
          };
        }

        let disposed = false;
        let handle;
        container.focus({ preventScroll: true });
        load().then((module) => {
          if (disposed) return;
          if (module.render) container.innerHTML = module.render();
          else container.replaceChildren();
          handle = module[mount](container);
          if (retain) {
            retained = container;
            retainedHandle = handle;
          }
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
          if (retain) {
            if (typeof retainedHandle?.deactivate === "function") retainedHandle.deactivate();
          } else if (typeof handle === "function") {
            handle();
          } else if (typeof handle?.dispose === "function") {
            handle.dispose();
          }
        };
      },
    });
  }
}
