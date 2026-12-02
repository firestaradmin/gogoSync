import { config } from "../core/config.js";
import { getActiveRoute } from "../core/router.js";

export function initSyncStatusRefresh() {
  const core = window.__TAURI__?.core;
  if (!core) return;
  let timer;
  let running = false;

  function scheduleInterval() {
    clearTimeout(timer);
    const { syncStatusRefreshEnabled, syncStatusRefreshTriggers, syncStatusIntervalMinutes } = config.get();
    if (syncStatusRefreshEnabled && syncStatusRefreshTriggers.includes("interval") && !running) {
      timer = setTimeout(() => poll("interval"), syncStatusIntervalMinutes * 60_000);
    }
  }

  async function poll(trigger) {
    const { syncStatusRefreshEnabled, syncStatusRefreshTriggers } = config.get();
    if (running || !syncStatusRefreshEnabled || !syncStatusRefreshTriggers.includes(trigger)) return;
    clearTimeout(timer);
    running = true;
    try {
      await core.invoke("poll_sync_statuses");
    } catch (error) {
      console.error("[sync] 自动检查状态失败", error);
    } finally {
      running = false;
      scheduleInterval();
    }
  }

  config.subscribe((key) => {
    if (["syncStatusRefreshEnabled", "syncStatusRefreshTriggers", "syncStatusIntervalMinutes"].includes(key)) scheduleInterval();
  });
  let previousRoute = getActiveRoute();
  document.addEventListener("routechange", ({ detail }) => {
    const returningHome = detail.path === "home" && previousRoute !== "home";
    previousRoute = detail.path;
    if (returningHome) void poll("home");
  });
  scheduleInterval();
  void poll("startup");
}

const pending = { label: "待确认", icon: "ri-question-line", tone: "info", action: "文件状态尚未确认，也可以直接点击「立即同步」。" };
const changed = { label: "发现变更", icon: "ri-arrow-left-right-line", tone: "info" };
const failed = { label: "操作失败", icon: "ri-error-warning-line", tone: "error" };
export const missingDirectoryMessage = "找不到本地项目目录";

export function isLocalDirectoryMissing(project) {
  return project.fileStatus?.state === "localDirectoryMissing"
    || (!project.fileStatus && project.lastError === missingDirectoryMessage);
}

const checks = new Map(Object.entries({
  equal: { label: "两端文件一致", icon: "ri-checkbox-circle-line", tone: "success", action: "目前无需同步。" },
  localChanged: { ...changed, icon: "ri-arrow-up-line", action: "本地有变更。点击「立即同步」处理。" },
  remoteChanged: { ...changed, icon: "ri-arrow-down-line", action: "远端有变更。点击「立即同步」处理。" },
  bothChanged: { ...changed, action: "两端都有变更。点击「立即同步」处理。" },
  different: { ...changed, action: "两端文件有差异。点击「立即同步」处理。" },
  needsAttention: { label: "有文件待处理", icon: "ri-alert-line", tone: "warning", action: "发现冲突或缺失文件。可在「更多操作 → 同步预览」查看明细。" },
  failed: { ...failed, action: "状态检查失败。点击状态重试。" },
  syncFailed: { ...failed, action: "同步失败。查看日志，或点击「立即同步」重试。" },
}));

export function projectStatusOutcome(project, busyLabel) {
  if (busyLabel || project.running) {
    return {
      label: busyLabel ?? (project.checkingStatus ? "正在检查…" : "正在同步…"),
      icon: "ri-loader-4-line ui-spin",
      tone: "info",
      action: "请等待当前操作完成。",
    };
  }
  if (isLocalDirectoryMissing(project)) {
    return { label: "本地目录缺失", icon: "ri-folder-warning-line", tone: "warning", action: "点击选择恢复方式。" };
  }
  return checks.get(project.fileStatus?.state) ?? pending;
}
