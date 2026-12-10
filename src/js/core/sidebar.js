import { initSidebarLayout } from "my-tauri-ui-kit/src/utils/sidebar-layout.js";
import { config } from "./config.js";

const NARROW_QUERY = "(max-width: 900px)";

export function initSidebar() {
  let suppressSave = false;
  const guardedConfig = {
    get: () => config.get(),
    set(key, value, options) {
      if (suppressSave && key === "sidebarLayout") return;
      return config.set(key, value, options);
    },
    flush: () => config.flush(),
  };

  initSidebarLayout(guardedConfig, "gogosync:sidebar-state");

  const sidebar = document.getElementById("sidebar-keen");
  if (!sidebar || typeof window.matchMedia !== "function") return;

  const media = window.matchMedia(NARROW_QUERY);
  let autoCollapsedToRail = false;

  sidebar.addEventListener("toggle", (event) => {
    if (event.target !== sidebar || suppressSave) return;
    // 用户在窄窗下手动展开/收起时尊重用户选择，不再强行覆盖
    autoCollapsedToRail = false;
  });

  function applyNarrowRail(narrow) {
    if (narrow) {
      if (!sidebar.collapsed) {
        autoCollapsedToRail = true;
        suppressSave = true;
        try {
          sidebar.collapse("rail");
        } finally {
          suppressSave = false;
        }
      }
    } else if (autoCollapsedToRail && sidebar.collapsedForm === "rail") {
      autoCollapsedToRail = false;
      suppressSave = true;
      try {
        sidebar.expand();
      } finally {
        suppressSave = false;
      }
    }
  }

  applyNarrowRail(media.matches);
  media.addEventListener("change", (event) => applyNarrowRail(event.matches));
}
