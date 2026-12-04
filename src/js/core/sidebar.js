import { initSidebarLayout } from "my-tauri-ui-kit/src/utils/sidebar-layout.js";
import { config } from "./config.js";

export function initSidebar() {
  initSidebarLayout(config, "gogosync:sidebar-state");
}
