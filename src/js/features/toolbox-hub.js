import { openDialog } from "my-tauri-ui-kit/global";
import { ipc } from "../core/ipc.js";
import { navigate } from "../core/router.js";
import { invokeTool } from "./toolbox-dialog.js";
import {
  clearRecentTasks,
  formatCount,
  formatRelativeTime,
  getLastToolUsage,
  loadRecentTasks,
  TOOL_META,
} from "./toolbox-history.js";
import { createArrowIconNode, createBadgeNode, createFileCellNode } from "./toolbox-workbench.js";

const TOOL_ORDER = ["batch-rename", "batch-organize", "tool-images", "file-verification", "disk-usage"];

const RECOVERY_OUTCOMES = {
  ready: { label: "待核对", tone: "warning" },
  done: { label: "已恢复", tone: "success" },
  skipped: { label: "已跳过", tone: "warning" },
  failed: { label: "需手动处理", tone: "danger" },
  cancelled: { label: "已取消", tone: "neutral" },
};

function openRecoveryModal(recovery) {
  const wrap = document.createElement("div");
  wrap.className = "gs-tool__section";

  const info = document.createElement("p");
  info.className = "gs-muted gs-sm";
  info.textContent = recovery.more
    ? `仅展示前 80 条中断记录。完整记录文件位于：${recovery.directory}`
    : `中断记录文件位于：${recovery.directory}（核对文件状态无误后，可手动清理该目录中的记录文件）`;

  const table = document.createElement("ui-data-table");
  table.setAttribute("max-height", "360px");
  table.setAttribute("aria-label", "待核对的中断记录");
  table.columns = [
    {
      key: "source",
      label: "源文件",
      width: "minmax(0, 1fr)",
      render: (_val, row) => createFileCellNode(row.source),
    },
    {
      key: "arrow",
      label: "",
      width: "18px",
      render: () => createArrowIconNode(),
    },
    {
      key: "target",
      label: "目标路径 / 说明",
      width: "minmax(0, 1.1fr)",
      render: (_val, row) => createFileCellNode(row.target, {
        fallbackName: "—",
        subText: row.message || null,
        subTone: row.status === "failed" ? "danger" : row.status === "skipped" ? "warning" : "",
      }),
    },
    {
      key: "status",
      label: "状态",
      width: "96px",
      render: (status) => {
        const meta = RECOVERY_OUTCOMES[status] ?? { label: String(status || "未知"), tone: "neutral" };
        return createBadgeNode({ tone: meta.tone, label: meta.label, size: "sm" });
      },
    },
  ];
  table.rows = (recovery.entries ?? []).map((entry, idx) => ({
    id: `${idx}:${entry.source ?? ""}`,
    ...entry,
    tone: entry.status === "failed" ? "danger" : "",
  }));

  wrap.append(info, table);

  const footer = document.createElement("div");
  footer.className = "gs-modal-actions";
  const closeBtn = document.createElement("ui-button");
  closeBtn.setAttribute("variant", "primary");
  closeBtn.textContent = "我知道了";
  footer.append(closeBtn);

  const modal = openDialog({
    title: `待核对的中断记录（${formatCount(recovery.entries?.length ?? 0)}${recovery.more ? "+" : ""} 条）`,
    size: "lg",
    body: wrap,
    footer,
  });
  closeBtn.addEventListener("click", () => modal.close());
}

export function mountToolboxHub(container) {
  const page = document.createElement("section");
  page.className = "gs-hub-page";
  page.setAttribute("aria-label", "工具箱总览");

  const grid = document.createElement("div");
  grid.className = "gs-hub-grid";
  grid.dataset.hubGrid = "";

  const historyPanel = document.createElement("ui-panel");
  historyPanel.setAttribute("variant", "flat");
  historyPanel.setAttribute("heading", "最近任务");

  const clearBtn = document.createElement("ui-button");
  clearBtn.slot = "heading-actions";
  clearBtn.setAttribute("variant", "ghost");
  clearBtn.setAttribute("size", "sm");
  clearBtn.dataset.clearHistory = "";
  clearBtn.textContent = "清除记录";
  historyPanel.appendChild(clearBtn);

  const taskList = document.createElement("div");
  taskList.className = "gs-task-list";
  taskList.dataset.recentTasks = "";

  const emptyHistory = document.createElement("ui-empty-state");
  emptyHistory.setAttribute("size", "sm");
  emptyHistory.setAttribute("icon", "ri-history-line");
  emptyHistory.setAttribute("heading", "暂无最近任务");
  emptyHistory.setAttribute("desc", "在任一辅助工具完成处理后，这里会自动保留最近 20 条结果记录");
  emptyHistory.hidden = true;

  historyPanel.append(taskList, emptyHistory);
  page.append(grid, historyPanel);
  container.replaceChildren(page);

  let disposed = false;
  let recoveryState = { loading: false, data: null, error: "" };

  function renderGrid() {
    const tasks = loadRecentTasks();
    const tiles = [];

    for (const toolKey of TOOL_ORDER) {
      const meta = TOOL_META[toolKey];
      const last = getLastToolUsage(toolKey, tasks);
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "gs-hub-tile";
      tile.dataset.toolTile = toolKey;

      const iconBox = document.createElement("span");
      iconBox.className = "gs-hub-tile__icon";
      iconBox.setAttribute("aria-hidden", "true");
      const icon = document.createElement("i");
      icon.className = meta.icon;
      iconBox.appendChild(icon);

      const title = document.createElement("span");
      title.className = "gs-hub-tile__title";
      title.textContent = meta.title;

      const desc = document.createElement("p");
      desc.className = "gs-hub-tile__desc";
      desc.textContent = meta.desc;

      const small = document.createElement("span");
      small.className = "gs-hub-tile__meta";
      const clock = document.createElement("i");
      clock.className = "ri-history-line";
      clock.setAttribute("aria-hidden", "true");
      const usageText = last
        ? [formatRelativeTime(last.timestamp), last.summary].filter(Boolean).join(" · ")
        : "尚未运行";
      small.append(clock, document.createTextNode(usageText));

      tile.append(iconBox, title, desc, small);
      tile.addEventListener("click", () => navigate(meta.route));
      tiles.push(tile);
    }

    if (recoveryState.data?.entries?.length) {
      const count = recoveryState.data.entries.length;
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "gs-hub-tile gs-hub-tile--warning";
      tile.dataset.recoveryCard = "";

      const iconBox = document.createElement("span");
      iconBox.className = "gs-hub-tile__icon";
      iconBox.setAttribute("aria-hidden", "true");
      const icon = document.createElement("i");
      icon.className = "ri-error-warning-line";
      iconBox.appendChild(icon);

      const title = document.createElement("span");
      title.className = "gs-hub-tile__title";
      title.textContent = `${formatCount(count)}${recoveryState.data.more ? "+" : ""} 条中断记录待核对`;

      const desc = document.createElement("p");
      desc.className = "gs-hub-tile__desc";
      desc.textContent = "上次批量重命名或整理在写入途中退出，点击查看记录并核对文件状态。";

      const metaRow = document.createElement("span");
      metaRow.className = "gs-hub-tile__meta gs-tone-warning";
      const linkIcon = document.createElement("i");
      linkIcon.className = "ri-search-eye-line";
      linkIcon.setAttribute("aria-hidden", "true");
      metaRow.append(linkIcon, document.createTextNode("去核对"));

      tile.append(iconBox, title, desc, metaRow);
      tile.addEventListener("click", () => openRecoveryModal(recoveryState.data));
      tiles.push(tile);
    } else if (recoveryState.error) {
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "gs-hub-tile gs-hub-tile--warning";
      tile.dataset.recoveryError = "";

      const iconBox = document.createElement("span");
      iconBox.className = "gs-hub-tile__icon";
      iconBox.setAttribute("aria-hidden", "true");
      const icon = document.createElement("i");
      icon.className = "ri-alert-line";
      iconBox.appendChild(icon);

      const title = document.createElement("span");
      title.className = "gs-hub-tile__title";
      title.textContent = "无法读取中断记录";

      const desc = document.createElement("p");
      desc.className = "gs-hub-tile__desc";
      desc.textContent = recoveryState.error;

      const metaRow = document.createElement("span");
      metaRow.className = "gs-hub-tile__meta";
      metaRow.textContent = "点击重试";

      tile.append(iconBox, title, desc, metaRow);
      tile.addEventListener("click", () => void refreshRecovery());
      tiles.push(tile);
    }

    grid.replaceChildren(...tiles);
  }

  function renderHistory() {
    const tasks = loadRecentTasks();
    clearBtn.disabled = tasks.length === 0;
    emptyHistory.hidden = tasks.length > 0;
    taskList.hidden = tasks.length === 0;
    if (!tasks.length) {
      taskList.replaceChildren();
      return;
    }

    const fragment = document.createDocumentFragment();
    for (const task of tasks) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "gs-task-row";
      row.dataset.taskId = task.id;

      const iconWrap = document.createElement("span");
      iconWrap.className = "gs-task-row__icon";
      iconWrap.setAttribute("aria-hidden", "true");
      const icon = document.createElement("i");
      icon.className = task.icon;
      iconWrap.appendChild(icon);

      const main = document.createElement("span");
      main.className = "gs-task-row__main";
      const title = document.createElement("b");
      title.textContent = task.title;
      const detail = document.createElement("span");
      detail.textContent = task.detail || task.summary;
      main.append(title, detail);

      const badges = document.createElement("span");
      badges.className = "gs-task-row__badges";
      for (const b of task.badges) {
        badges.appendChild(createBadgeNode({ tone: b.tone, label: b.label, size: "sm" }));
      }

      const time = document.createElement("time");
      time.className = "gs-task-row__time";
      time.textContent = formatRelativeTime(task.timestamp);

      row.append(iconWrap, main, badges, time);
      row.addEventListener("click", () => {
        if (task.route && task.route !== "toolbox") navigate(task.route);
      });
      fragment.appendChild(row);
    }
    taskList.replaceChildren(fragment);
  }

  async function refreshRecovery() {
    if (!ipc.isDesktop()) return;
    recoveryState = { loading: true, data: recoveryState.data, error: "" };
    try {
      const data = await invokeTool("file_toolbox_recovery");
      if (disposed) return;
      recoveryState = { loading: false, data, error: "" };
    } catch (error) {
      if (disposed) return;
      recoveryState = { loading: false, data: null, error: String(error) };
    }
    renderGrid();
  }

  clearBtn.addEventListener("click", () => {
    clearRecentTasks();
    renderGrid();
    renderHistory();
  });

  const onHistoryChange = () => {
    if (disposed) return;
    renderGrid();
    renderHistory();
  };
  window.addEventListener("gogosync:toolbox-history-change", onHistoryChange);

  renderGrid();
  renderHistory();
  void refreshRecovery();

  return () => {
    disposed = true;
    window.removeEventListener("gogosync:toolbox-history-change", onHistoryChange);
  };
}
