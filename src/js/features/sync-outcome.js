import { UiToast } from "my-tauri-ui-kit";
import { config } from "../core/config.js";

export function syncOutcome(report, failed = false) {
  if (failed) return { label: "同步失败", icon: "ri-error-warning-line", tone: "error" };
  if (!report) return { label: "尚未同步", icon: "ri-time-line", tone: "info" };
  if (report.cancelled) return { label: "同步已停止", icon: "ri-stop-circle-line", tone: "info" };
  if (report.conflicts || report.skipped) {
    return { label: "有冲突或缺失文件", icon: "ri-alert-line", tone: "warning" };
  }
  if ((report.uploaded || report.moved) && report.downloaded) {
    return { label: "两端均已更新", icon: "ri-arrow-left-right-line", tone: "success" };
  }
  if (report.uploaded) return { label: "远端已更新", icon: "ri-upload-cloud-2-line", tone: "success" };
  if (report.moved) return { label: "远端文件已移动", icon: "ri-folder-transfer-line", tone: "success" };
  if (report.downloaded) return { label: "本地已更新", icon: "ri-download-cloud-2-line", tone: "success" };
  return { label: "两端文件一致", icon: "ri-checkbox-circle-line", tone: "success" };
}

export function notifySyncOutcome(name, report, failed) {
  const { syncNotifications, syncSounds } = config.get();
  if (!syncNotifications && !syncSounds) return;
  const { label, tone } = syncOutcome(report, failed);
  if (syncNotifications) {
    const content = document.createElement("span");
    content.textContent = name;
    UiToast.show({ title: label, content, type: tone, position: "top-right", sound: syncSounds, closable: true });
  } else {
    UiToast.playSound(tone === "success" ? "success" : "alert");
  }
}

export function initSyncNotifications() {
  window.__TAURI__?.event.listen("scheduled-sync-finished", ({ payload }) => {
    notifySyncOutcome(payload.name, payload.report, payload.failed);
  }).catch((error) => console.error("[sync] 无法监听自动同步结果", error));
}
