import { config } from "../core/config.js";

export function initSyncStatusRefresh() {
  const core = window.__TAURI__?.core;
  if (!core) return;
  let timer;
  let running = false;

  function schedule(immediate = false) {
    clearTimeout(timer);
    const { autoRefreshSyncStatus, syncStatusIntervalMinutes } = config.get();
    if (autoRefreshSyncStatus && !running) {
      timer = setTimeout(poll, immediate ? 0 : syncStatusIntervalMinutes * 60_000);
    }
  }

  async function poll() {
    running = true;
    try {
      await core.invoke("poll_sync_statuses");
    } catch (error) {
      console.error("[sync] 自动检查状态失败", error);
    } finally {
      running = false;
      schedule();
    }
  }

  config.subscribe((key) => {
    if (key === "autoRefreshSyncStatus") schedule(true);
    if (key === "syncStatusIntervalMinutes") schedule();
  });
  schedule();
}

const checks = {
  equal: { label: "两端文件一致", icon: "ri-checkbox-circle-line", tone: "success" },
  localChanged: { label: "本地有变更", icon: "ri-upload-cloud-2-line", tone: "warning" },
  remoteChanged: { label: "远端有变更", icon: "ri-download-cloud-2-line", tone: "warning" },
  bothChanged: { label: "两端均有变更", icon: "ri-arrow-left-right-line", tone: "warning" },
  needsAttention: { label: "有冲突或缺失文件", icon: "ri-alert-line", tone: "warning" },
  different: { label: "两端文件清单有差异", icon: "ri-file-list-3-line", tone: "warning" },
  unverified: { label: "目录已检查，内容待核对", icon: "ri-file-search-line", tone: "info" },
  unchanged: { label: "目录元数据未变", icon: "ri-file-search-line", tone: "info" },
  failed: { label: "状态检查失败", icon: "ri-error-warning-line", tone: "error" },
};

export function fileStatusOutcome(summary) {
  const outcome = checks[summary.state];
  return summary.metadataOnly && summary.state === "equal"
    ? { ...outcome, label: "目录未变 · 上次核对一致" }
    : outcome;
}
