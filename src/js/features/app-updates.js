import { version } from "../../../package.json";
import { createAppUpdates } from "my-tauri-ui-kit/src/utils/app-updates.js";
import { config } from "../core/config.js";
import { hasPendingEdits, navigate } from "../core/router.js";
import { projectBatch } from "./project-batch.js";

export const { initUpdates, render, bindEvents } = createAppUpdates({
  appName: "gogoSync",
  version,
  config,
  openAbout: () => navigate("about"),
  hasPendingEdits: () => projectBatch?.running || hasPendingEdits() ||
    Boolean(document.querySelector(".file-browser__inline-editor, [data-tag-editor]:not([hidden])")),
});
