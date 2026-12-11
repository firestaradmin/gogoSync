import { openDialog } from "my-tauri-ui-kit/global";
import { ipc } from "../core/ipc.js";

const metrics = [
  { count: "uploaded", action: "upload", label: "上传", icon: "ri-upload-cloud-2-line", description: "从这台电脑传到 NAS 的文件数。" },
  { count: "downloaded", action: "download", label: "下载", icon: "ri-download-cloud-2-line", description: "从 NAS 传到这台电脑的文件数。" },
  { count: "conflicts", action: "conflict", label: "冲突", icon: "ri-error-warning-line", description: "两端的同名文件内容不同，且无法安全判断应采用哪一份。两端文件都会保留。" },
  { count: "skipped", action: "missing", label: "缺失", icon: "ri-file-warning-line", description: "以前同步过、现在只在一端存在的文件数。本轮保留现有文件。" },
  { count: "deleted", action: "delete_remote", label: "远端删除", icon: "ri-delete-bin-line", description: "手动确认后，从远端目录移入回收区的文件数。" },
  { count: "moved", action: "move_remote", label: "远端移动", icon: "ri-folder-transfer-line", description: "根据项目内的本地移动更新远端路径的文件数。" },
];
const dates = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const logDates = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "medium" });

export function formatSyncDate(timestamp, seconds = false) {
  return (seconds ? logDates : dates).format(timestamp * 1000);
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function icon(className) {
  const node = element("i", "", className);
  node.setAttribute("aria-hidden", "true");
  return node;
}

function protocolFor(report) {
  if (report.protocol === "本地目录") {
    return { label: report.protocol, icon: "ri-folder-3-line", description: "本轮访问同一台电脑上的目标目录。" };
  }
  return report.protocol === "SMB"
    ? { label: "SMB", icon: "ri-server-line", description: "本轮通过 SMB 共享目录访问 NAS。" }
    : { label: "WebDAV", icon: "ri-global-line", description: "本轮通过 WebDAV（HTTPS）访问 NAS。" };
}

function summaryFor(report, preview, error) {
  if (error) return { tone: "failure", label: preview ? "检查失败" : "同步失败", icon: "ri-error-warning-line" };
  if (!report) return { tone: "neutral", label: "暂无同步日志", icon: "ri-history-line" };
  if (report.cancelled) return { tone: "neutral", label: "同步已停止", icon: "ri-stop-circle-line" };
  if (report.conflicts || report.skipped) return { tone: "attention", label: "有文件需要留意", icon: "ri-alert-line" };
  if (report.deleted) return { tone: "success", label: "远端文件已移入回收区", icon: "ri-delete-bin-line" };
  if (report.uploaded || report.downloaded || report.moved) {
    return preview
      ? { tone: "neutral", label: "有文件待同步", icon: "ri-folder-transfer-line" }
      : { tone: "success", label: "本轮同步已完成", icon: "ri-checkbox-circle-line" };
  }
  return { tone: "success", label: "两端文件一致", icon: "ri-checkbox-circle-line" };
}

function renderSummary(report, preview, error) {
  const summary = summaryFor(report, preview, error);
  const region = element("div", "", "sync-report__summary");
  region.dataset.tone = summary.tone;
  region.append(icon(`${summary.icon} sync-report__summary-icon`), element("h4", summary.label));
  return region;
}

function renderStats(report) {
  const stats = element("ul", "", "sync-report__stats");
  stats.setAttribute("role", "list");
  stats.setAttribute("aria-label", "同步统计");
  for (const metric of metrics) {
    const value = report[metric.count] ?? 0;
    if (["deleted", "moved"].includes(metric.count) && !value) continue;
    const stat = element("li", "", "sync-report__stat");
    if (value > 0) stat.dataset.action = metric.action;
    stat.title = metric.description;
    stat.tabIndex = 0;
    const label = element("span", "", "sync-report__stat-label");
    label.append(icon(metric.icon), element("span", metric.label));
    stat.append(label, element("strong", String(value)));
    stats.append(stat);
  }
  return stats;
}

function renderConnection(report) {
  const protocol = protocolFor(report);
  const connection = element("div", "", "sync-report__connection");
  const type = element("span", "", "sync-report__protocol");
  type.title = protocol.description;
  type.append(icon(protocol.icon), element("span", protocol.label));
  connection.append(element("span", "远端入口", "sync-report__label"), type);
  if (report.endpoint) connection.append(element("span", report.endpoint, "sync-report__endpoint"));
  return connection;
}

function renderItems(items) {
  const section = element("section", "", "sync-report__files");
  const heading = element("header", "", "sync-report__files-header");
  heading.append(element("h4", "文件明细"), element("span", `${items.length} 项`));
  section.append(heading);

  const order = ["conflict", "missing", "move_remote", "upload", "download", "delete_remote"];
  const sorted = [...items].sort((a, b) => order.indexOf(a.action) - order.indexOf(b.action));
  const list = element("ul", "", "sync-report__list");
  list.setAttribute("role", "list");
  const limit = 200;
  for (const item of sorted.slice(0, limit)) {
    const metric = metrics.find(({ action }) => action === item.action);
    const row = element("li", "", "sync-report__file");
    const path = element("div", "", "sync-report__file-path");
    const separator = item.path.lastIndexOf("/");
    path.append(element("strong", item.path.slice(separator + 1)));
    if (separator >= 0) path.append(element("span", item.path.slice(0, separator + 1)));
    if (item.from) path.append(element("span", `原位置 · ${item.from}`));
    const action = element("span", "", "sync-report__action");
    action.dataset.action = item.action;
    action.append(icon(metric?.icon ?? "ri-file-3-line"), element("span", metric?.label ?? "变更"));
    row.append(action, path);
    list.append(row);
  }
  section.append(list);
  if (items.length > limit) section.append(element("p", `显示前 ${limit} 项，共 ${items.length} 项。`, "sync-report__list-note"));
  return section;
}

function openReportModal(title, project, body, { files, attempt } = {}) {
  const { panel } = openDialog({
    title, body, size: "sm",
    onOpen({ panel }) {
      panel.classList.add("sync-report-modal");
      if (files) panel.classList.add("sync-report-modal--files");
      panel.style.removeProperty("width");
      panel.style.removeProperty("max-height");
      const subtitle = element("div", "", "sync-report__subtitle");
      subtitle.append(element("span", project.name));
      if (attempt != null) subtitle.append(element("time", formatSyncDate(attempt, true)));
      panel.querySelector(".ui-dialog__title")?.after(subtitle);
    },
  });
  panel.querySelector(".ui-dialog__close")?.focus({ preventScroll: true });
  return panel;
}

export function openSyncReport(project, { preview = false, report, error, attempt = project.lastAttempt, title } = {}) {
  const body = element("div", "", "sync-report");
  body.append(renderSummary(report, preview, error));
  if (error) body.append(element("p", error, "sync-report__error"));
  if (report) {
    if (error) body.append(element("h4", "此前完成的同步", "sync-report__previous"));
    if (report.protocol) body.append(renderConnection(report));
    body.append(renderStats(report));
    if (report.indexWarning) {
      body.append(element("p", `共享索引提示 · ${report.indexWarning}`, "sync-report__error"));
    }
    if (report.trashPath) body.append(element("p", `远端回收位置 ${report.trashPath}`));
    for (const failure of report.resolutionErrors ?? []) {
      body.append(element("p", `${failure.path} · ${failure.error}`, "sync-report__error"));
    }
    if (report.fallback) {
      const details = element("details", "", "sync-report__fallback");
      const toggle = element("summary", "已切换到备用入口");
      toggle.tabIndex = 0;
      details.append(toggle, element("p", report.fallback));
      body.append(details);
    }
    if (report.items.length) body.append(renderItems(report.items));
  }
  openReportModal(title ?? (preview ? "检查结果" : "同步日志"), project, body, {
    files: report?.items.length,
    attempt: preview ? null : attempt,
  });
}

export function openSyncHistory(project) {
  const body = element("div", "", "sync-report sync-history");
  const status = element("p", "正在读取同步日志…", "sync-history__status");
  status.setAttribute("role", "status");
  const list = element("ol", "", "sync-history__list");
  list.setAttribute("role", "list");
  const more = element("ui-button", "加载更早的日志");
  more.setAttribute("variant", "secondary");
  more.hidden = true;
  body.append(status, list, more);

  const panel = openReportModal("同步日志", project, body);

  const invoke = (command, args) => ipc.invoke(command, { projectId: project.id, ...args });
  let beforeId = null;
  let detailLoading = false;

  function renderEntry(entry) {
    const row = document.createElement("li");
    const button = element("ui-button", "", "sync-history__entry");
    button.setAttribute("variant", "ghost");
    const result = summaryFor(entry, false, entry.failed);
    const symbol = icon(`${result.icon} sync-history__icon`);
    symbol.setAttribute("slot", "icon");
    symbol.dataset.tone = result.tone;
    const content = element("span", "", "sync-history__entry-content");
    const label = element("strong", result.label);
    content.append(label, element("time", entry.attempt == null ? "时间未记录" : formatSyncDate(entry.attempt, true)));
    if (entry.protocol) content.append(element("span", entry.protocol, "sync-history__protocol"));
    button.append(symbol, content, icon("ri-arrow-right-s-line"));
    button.addEventListener("click", async () => {
      if (detailLoading) return;
      detailLoading = true;
      button.setAttribute("aria-busy", "true");
      try {
        const detail = await invoke("get_sync_log", { id: entry.id });
        if (panel.isConnected) openSyncReport(project, detail);
      } catch (error) {
        if (panel.isConnected) {
          status.textContent = String(error);
          status.hidden = false;
        }
      } finally {
        detailLoading = false;
        button.removeAttribute("aria-busy");
      }
    });
    row.append(button);
    return row;
  }

  async function load() {
    more.disabled = true;
    try {
      const page = await invoke("list_sync_logs", { beforeId });
      if (!panel.isConnected) return;
      list.append(...page.entries.map(renderEntry));
      beforeId = page.nextBeforeId;
      more.hidden = beforeId == null;
      status.hidden = list.children.length > 0;
      status.textContent = status.hidden ? "" : "暂无同步日志。";
    } catch (error) {
      if (panel.isConnected) {
        status.textContent = String(error);
        status.hidden = false;
      }
    } finally {
      more.disabled = false;
    }
  }
  more.addEventListener("click", load);
  load();
}
