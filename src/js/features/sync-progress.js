const active = new Map();
const events = new EventTarget();
const desktop = window.__TAURI__;
const requested = new Set();
const queued = new Set();

function syncProgressChanged(id) {
  events.dispatchEvent(new CustomEvent("change", { detail: id }));
}

export function forgetSyncStop(runId) {
  queued.delete(runId);
}

export async function stopSyncRun(id, runId, waitForStart = false) {
  if (active.get(id)?.runId !== runId) {
    if (waitForStart) queued.add(runId);
    return;
  }
  if (requested.has(runId)) return;
  requested.add(runId);
  syncProgressChanged(id);
  try {
    const accepted = await desktop.core.invoke("stop_sync_project", { id, runId });
    if (accepted) return;
  } catch (error) {
    const progress = active.get(id);
    if (progress?.runId === runId) progress.stopError = String(error);
  }
  requested.delete(runId);
  syncProgressChanged(id);
}

if (desktop?.event) {
  void desktop.event.listen("sync-file-progress", ({ payload }) => {
    const { projectId, runId, phase } = payload;
    if (phase === "done") {
      requested.delete(runId);
      if (active.get(projectId)?.runId === runId) active.delete(projectId);
    } else {
      active.set(projectId, payload);
      if (queued.delete(runId)) void stopSyncRun(projectId, runId);
    }
    syncProgressChanged(projectId);
  }).catch((error) => console.error("[sync] 无法监听文件进度", error));
}

export function watchSyncProgress(root) {
  const update = ({ detail: id }) => {
    const slot = root.querySelector(`[data-project="${CSS.escape(id)}"] [data-file-progress]`);
    if (slot) drawSyncProgress(slot, id);
  };
  events.addEventListener("change", update);
  return () => events.removeEventListener("change", update);
}

export function watchProjectProgress(slot, id) {
  const update = ({ detail }) => { if (detail === id) drawSyncProgress(slot, id); };
  events.addEventListener("change", update);
  drawSyncProgress(slot, id);
  return () => events.removeEventListener("change", update);
}

function formatBytes(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unit = bytes ? Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024))) : 0;
  return `${(bytes / 1024 ** unit).toLocaleString("zh-CN", { maximumFractionDigits: unit ? 1 : 0 })} ${units[unit]}`;
}

const labels = {
  preparing: "正在检查文件和路径",
  scanning: "正在扫描目录和读取索引",
  checking: "正在核对文件",
  rechecking: "正在重新检查同步状态",
  readingLocal: "正在读取本地文件",
  restoring: "正在恢复文件",
  trashing: "正在移入远端回收区",
  deleting: "正在删除本地文件",
  moving: "正在移动文件",
  copying: "正在复制文件",
  checkingCopy: "正在核对已复制的文件",
  upload: "正在上传",
  download: "正在下载",
  readingRemote: "正在读取远端文件",
  finalizing: "正在保存操作结果",
};
const bytePhases = new Set(["upload", "download", "readingLocal", "readingRemote"]);
const itemPhases = new Set(["copying", "moving", "deleting"]);

export function drawSyncProgress(slot, id) {
  const progress = active.get(id);
  slot.hidden = !progress;
  if (!progress) return;
  if (!slot.firstChild) {
    slot.innerHTML = '<div class="sync-file-progress__header"><span data-progress-stage></span><ui-button variant="ghost" size="sm" data-stop-sync>停止</ui-button></div><span data-progress-count></span><ui-progress aria-label="同步进度"></ui-progress>';
    slot.querySelector("[data-stop-sync]").addEventListener("click", (event) => {
      event.stopPropagation();
      const current = active.get(id);
      if (current?.cancellable && current.phase !== "finalizing") void stopSyncRun(id, current.runId);
    });
  }
  const { runId, phase, checked, files, transferred, path, bytes, size, cancellable } = progress;
  const stopping = progress.stopping || requested.has(runId);
  const stop = slot.querySelector("[data-stop-sync]");
  stop.hidden = !cancellable || phase === "finalizing";
  stop.disabled = stopping;
  stop.querySelector("button")?.setAttribute("aria-label", "停止此项目的同步");
  const stage = slot.querySelector("[data-progress-stage]");
  const counts = slot.querySelector("[data-progress-count]");
  const bar = slot.querySelector("ui-progress");
  const file = path != null && bytePhases.has(phase);
  const label = labels[phase] ?? "正在同步";
  stage.textContent = stopping && phase !== "finalizing" ? "正在停止…"
    : path ? `${label} · ${path.split(/[\\/\\\\]/).at(-1)}` : label;
  stage.title = path ?? "";
  const verb = cancellable || phase === "checking" || phase === "readingLocal" ? "已核对" : "已处理";
  const unit = itemPhases.has(phase) ? "项" : "个文件";
  const completed = files == null ? "" : `${verb} ${checked} / ${files} ${unit}`;
  const transfers = cancellable && files != null ? `已传输 ${transferred} 个文件` : "";
  const amount = file ? `${formatBytes(bytes)}${size == null ? "" : ` / ${formatBytes(size)}`}` : "";
  counts.textContent = [progress.stopError && `无法停止：${progress.stopError}`, amount, completed, transfers].filter(Boolean).join(" · ");
  counts.hidden = !counts.textContent;
  const max = file && size > 0 ? size : files;
  bar.max = max || 100;
  bar.value = max > 0 ? (file && size > 0 ? bytes : checked) : null;
  bar.setAttribute("aria-label", file ? label : "文件操作进度");
}
