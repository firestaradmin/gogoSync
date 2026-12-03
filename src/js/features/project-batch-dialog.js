import { UiToast } from "my-tauri-ui-kit";
import { openModal } from "../components/modal.js";
import { projectBatch, runProjectBatch } from "./project-batch.js";

let dialog;
let loading = false;

export async function confirmSyncAll() {
  const core = window.__TAURI__?.core;
  if (!core || projectBatch?.running || loading || dialog) return;

  loading = true;
  const invoke = (command, args) => core.invoke(command, args);
  try {
    const targets = await invoke("list_sync_projects");
    if (!targets.length) {
      UiToast.info("请先添加同步项目。", { title: "暂无同步项目", position: "top-right" });
      return;
    }
    if (projectBatch?.running) return;
    dialog = openModal({
      title: "同步所有项目",
      size: "sm",
      body: `<div class="project-batch-confirm">
        <p>将依次核对全部 ${targets.length} 个项目，按各项目的远端入口顺序同步有变化的文件。</p>
        <div>
          <strong>遇到冲突或缺失文件时</strong>
          <ui-segmented-control data-batch-mode aria-label="遇到冲突或缺失文件时" value="check-clean"></ui-segmented-control>
          <p class="project-batch-confirm__hint" data-batch-hint></p>
        </div>
      </div>`,
      footer: '<ui-button data-cancel>取消</ui-button><ui-button variant="primary" data-confirm>检查并同步</ui-button>',
      onOpen({ bodyEl, footerEl, close }) {
        const mode = bodyEl.querySelector("[data-batch-mode]");
        const hint = bodyEl.querySelector("[data-batch-hint]");
        mode.options = [
          { value: "check-clean", label: "跳过待处理项目" },
          { value: "check-partial", label: "同步可处理的文件" },
        ];
        const updateHint = () => {
          hint.textContent = mode.value === "check-clean"
            ? "核对时发现冲突或缺失文件，就跳过该项目，继续检查其他项目。"
            : "继续传输可安全同步的文件，冲突和缺失项留待手动处理。";
        };
        updateHint();
        mode.addEventListener("change", updateHint);
        footerEl.querySelector("[data-cancel]").addEventListener("click", close);
        footerEl.querySelector("[data-confirm]").addEventListener("click", () => {
          close();
          void runProjectBatch(targets, mode.value, invoke);
        });
      },
      onClose() { dialog = null; },
    });
  } catch (error) {
    UiToast.error(document.createTextNode(String(error)), { title: "无法读取同步项目", position: "top-right" });
  } finally {
    loading = false;
  }
}
