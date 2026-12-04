import { isRemotePathError, missingDirectoryMessage } from "./sync-status.js";
import { forgetSyncStop, stopSyncRun } from "./sync-progress.js";

export const projectBatchEvents = new EventTarget();
export let projectBatch;
let traySyncRunning = false;

export function isBatchPending(id) {
  return projectBatch?.running === true && projectBatch.pending.has(id);
}

const hasChanges = (report) => report.uploaded || report.downloaded || report.moved || report.deleted;
const needsAttention = (report) => report.conflicts || report.skipped || report.localMissing?.length;

export function summarizeProjectBatch({ refreshed, synced, equal, attention, skipped, failed, cancelled, unstarted }) {
  return [
    [refreshed, "已刷新"], [synced, "已同步"], [equal, "无需同步"],
    [attention, "待处理"], [skipped, "已跳过"], [failed, "失败"], [cancelled, "已停止"], [unstarted, "未执行"],
  ].filter(([count]) => count).map(([count, label]) => `${label} ${count} 项`).join(" · ");
}

export function stopProjectBatch() {
  const state = projectBatch;
  if (!state?.running || state.mode !== "sync" || state.stopping) return;
  state.stopping = true;
  projectBatchEvents.dispatchEvent(new Event("progress"));
  if (state.runId) void stopSyncRun(state.currentId, state.runId, true);
}

export async function runProjectBatch(projects, mode, invoke) {
  if (projectBatch?.running || !projects.length) return;
  const state = projectBatch = {
    mode, running: true, stopping: false, total: projects.length, current: "",
    cancelled: 0, unstarted: 0, currentId: null, runId: null,
    pending: new Set(projects.map(({ id }) => id)),
    refreshed: 0, synced: 0, equal: 0, attention: 0, skipped: 0, failed: 0,
    issues: [],
  };
  const emit = (phase) => projectBatchEvents.dispatchEvent(new Event(phase));
  emit("start");
  for (const project of projects) {
    if (state.stopping) break;
    state.current = project.name;
    state.currentId = project.id;
    emit("progress");
    const issue = (kind, text) => {
      state[kind]++;
      state.issues.push({ name: project.name, text });
    };
    try {
      if (mode === "refresh") {
        await invoke("refresh_sync_project_status", { id: project.id });
        state.refreshed++;
        continue;
      }
      const runId = state.runId = crypto.randomUUID();
      const report = await invoke("run_sync_project", { id: project.id, preview: false, endpointId: null, runId });
      if (report.cancelled) issue("cancelled", "同步已停止");
      else if (needsAttention(report)) issue("attention", "有冲突或缺失文件");
      else if (report.indexWarning) issue("attention", report.indexWarning);
      else if (hasChanges(report)) state.synced++;
      else state.equal++;
    } catch (error) {
      const reason = String(error);
      if (reason === missingDirectoryMessage || isRemotePathError(reason)) issue("attention", reason.split("\n")[0]);
      else if (reason === "项目正在执行，请稍后重试") issue("skipped", "项目正在执行其他操作");
      else issue("failed", reason);
    } finally {
      if (state.runId) forgetSyncStop(state.runId);
      state.runId = null;
      state.pending.delete(project.id);
    }
  }
  state.unstarted = state.pending.size;
  state.pending.clear();
  state.running = false;
  emit("finish");
  return state;
}

export async function runTraySync() {
  const core = window.__TAURI__?.core;
  if (!core || traySyncRunning || projectBatch?.running) return;

  traySyncRunning = true;
  const invoke = (command, args) => core.invoke(command, args);
  try {
    let body;
    try {
      const projects = await invoke("list_sync_projects");
      if (projects.length) {
        const result = await runProjectBatch(projects, "sync", invoke);
        if (!result) return;
        body = `${result.stopping ? "已停止批量同步" : "同步完成"} · ${summarizeProjectBatch(result)}`;
      } else {
        body = "暂无同步项目。";
      }
    } catch (error) {
      console.error("[tray] 无法完成批量同步", error);
      body = "未能完成批量同步。";
    }
    await invoke("notify_tray_sync_result", { body });
  } catch (error) {
    console.error("[tray] 无法发送同步结果通知", error);
  } finally {
    traySyncRunning = false;
  }
}

export async function initTrayProjectActions() {
  const desktop = window.__TAURI__;
  if (!desktop?.event) return;

  function publish() {
    const batch = projectBatch;
    const status = !batch ? "" : batch.running
      ? `${batch.stopping ? "正在停止" : batch.mode === "refresh" ? "正在刷新" : "正在同步"} · ${batch.total - batch.pending.size} / ${batch.total}`
      : summarizeProjectBatch(batch);
    const pending = batch?.running ? [...batch.pending] : [];
    void desktop.event.emitTo("tray-popup", "tray-popup-batch-state", { status, pending, canStop: batch?.running && batch.mode === "sync", stopping: batch?.stopping })
      .catch((error) => console.error("[tray]", error));
  }

  for (const event of ["start", "progress", "finish"]) projectBatchEvents.addEventListener(event, publish);
  await Promise.all([
    desktop.event.listen("tray-popup-request-state", publish),
    desktop.event.listen("tray-popup-stop-batch", stopProjectBatch),
    desktop.event.listen("tray-popup-refresh-all", async () => {
      const invoke = (command, args) => desktop.core.invoke(command, args);
      try {
        if (!projectBatch?.running) await runProjectBatch(await invoke("list_sync_projects"), "refresh", invoke);
      } catch (error) {
        console.error("[tray] 无法刷新项目状态", error);
        void desktop.event.emitTo("tray-popup", "tray-popup-batch-state", {
          status: "无法刷新项目状态",
          pending: [],
        }).catch(() => {});
      }
    }),
  ]);
}
