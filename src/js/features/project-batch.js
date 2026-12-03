import { missingDirectoryMessage } from "./sync-status.js";

export const projectBatchEvents = new EventTarget();
export let projectBatch;
let traySyncRunning = false;

export function isBatchPending(id) {
  return projectBatch?.running === true && projectBatch.pending.has(id);
}

const hasChanges = (report) => report.uploaded || report.downloaded || report.moved || report.deleted;
const needsAttention = (report) => report.conflicts || report.skipped || report.localMissing?.length;

export function summarizeProjectBatch({ refreshed, synced, equal, attention, skipped, failed }) {
  return [
    [refreshed, "已刷新"], [synced, "已同步"], [equal, "无需同步"],
    [attention, "待处理"], [skipped, "已跳过"], [failed, "失败"],
  ].filter(([count]) => count).map(([count, label]) => `${label} ${count} 项`).join(" · ");
}

export async function runProjectBatch(projects, mode, invoke) {
  if (projectBatch?.running || !projects.length) return;
  const state = projectBatch = {
    mode, running: true, total: projects.length, current: "",
    pending: new Set(projects.map(({ id }) => id)),
    refreshed: 0, synced: 0, equal: 0, attention: 0, skipped: 0, failed: 0,
    issues: [],
  };
  const emit = (phase) => projectBatchEvents.dispatchEvent(new Event(phase));
  emit("start");
  for (const project of projects) {
    state.current = project.name;
    emit("progress");
    const issue = (kind, text) => {
      state[kind]++;
      state.issues.push({ name: project.name, text });
    };
    try {
      const run = (preview) => invoke("run_sync_project", { id: project.id, preview, endpointId: null });
      const preview = mode === "sync" ? null : await run(true);
      if (mode === "refresh") {
        if (needsAttention(preview)) issue("attention", "有冲突或缺失文件");
        else if (preview.indexWarning) issue("attention", preview.indexWarning);
        else state.refreshed++;
      } else if (preview && needsAttention(preview) && (mode === "check-clean" || !hasChanges(preview))) {
        issue("attention", "有冲突或缺失文件");
      } else if (preview && !hasChanges(preview)) {
        if (preview.indexWarning) issue("attention", preview.indexWarning);
        else state.equal++;
      } else {
        const report = await run(false);
        if (needsAttention(report)) issue("attention", "有冲突或缺失文件");
        else if (report.indexWarning) issue("attention", report.indexWarning);
        else if (hasChanges(report)) state.synced++;
        else state.equal++;
      }
    } catch (error) {
      const reason = String(error);
      if (reason === missingDirectoryMessage) issue("attention", reason);
      else if (reason === "项目正在执行，请稍后重试") issue("skipped", "项目正在执行其他操作");
      else issue("failed", reason);
    } finally {
      state.pending.delete(project.id);
    }
  }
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
        const result = await runProjectBatch(projects, "check-clean", invoke);
        if (!result) return;
        body = `同步完成 · ${summarizeProjectBatch(result)}`;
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
      ? `${batch.mode === "refresh" ? "正在刷新" : "正在同步"} · ${batch.total - batch.pending.size} / ${batch.total}`
      : summarizeProjectBatch(batch);
    const pending = batch?.running ? [...batch.pending] : [];
    void desktop.event.emitTo("tray-popup", "tray-popup-batch-state", { status, pending })
      .catch((error) => console.error("[tray]", error));
  }

  for (const event of ["start", "progress", "finish"]) projectBatchEvents.addEventListener(event, publish);
  await Promise.all([
    desktop.event.listen("tray-popup-request-state", publish),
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
