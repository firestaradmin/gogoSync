import { createDesktopCatalog } from "my-tauri-ui-kit/src/examples/desktop-catalog.js";
import { openModal } from "../components/modal.js";

export const { render, bindEvents, titlebarActions } = createDesktopCatalog(openModal, {
  excluded: [
    "ui-sidebar",
    "ui-resize-divider",
    "ui-titlebar",
    "ui-titlebar-keen",
    "ui-float-toolbar",
  ],
});
