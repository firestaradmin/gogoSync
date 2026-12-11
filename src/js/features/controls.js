import "my-tauri-ui-kit/showcase";
import { createDesktopCatalog } from "my-tauri-ui-kit/examples/desktop-catalog.js";

export const { render, bindEvents, titlebarActions } = createDesktopCatalog(undefined, {
  excluded: [
    "ui-sidebar",
    "ui-resize-divider",
    "ui-titlebar",
    "ui-titlebar-keen",
    "ui-float-toolbar",
  ],
});
