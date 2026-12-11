import { UiToast, openDialog } from "my-tauri-ui-kit/global";
import { formatIpcError, ipc } from "../core/ipc.js";
import { projectBatch, runProjectBatch } from "./project-batch.js";

let dialog;
let loading = false;

export async function confirmSyncAll() {
  if (!ipc.isDesktop() || projectBatch?.running || loading || dialog) return;

  loading = true;
  const invoke = (command, args) => ipc.invoke(command, args);
  try {
    const targets = await invoke("list_sync_projects");
    if (!targets.length) {
      UiToast.info("请先添加同步项目。", { title: "暂无同步项目", position: "top-right" });
      return;
    }
    if (projectBatch?.running) return;
    dialog = openDialog({
      title: "同步所有项目",
      size: "sm",
      body: `<div class="project-batch-confirm">
        <p>将依次同步全部 ${targets.length} 个项目，包括筛选后隐藏的项目。</p>
        <p class="project-batch-confirm__hint">可安全传输的文件会正常同步，冲突或缺失文件留待手动处理。</p>
      </div>`,
      html: true,
      footer: '<ui-button data-cancel>取消</ui-button><ui-button variant="primary" data-confirm>开始同步</ui-button>',
      onOpen({ footerEl, close }) {
        footerEl.querySelector("[data-cancel]").addEventListener("click", close);
        footerEl.querySelector("[data-confirm]").addEventListener("click", () => {
          close();
          void runProjectBatch(targets, "sync", invoke);
        });
      },
      onClose() { dialog = null; },
    });
  } catch (error) {
    UiToast.error(formatIpcError(error), { title: "无法读取同步项目", position: "top-right" });
  } finally {
    loading = false;
  }
}
