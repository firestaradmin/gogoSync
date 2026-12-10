export const TOOLBOX_HISTORY_KEY = "gogosync:toolbox-recent-tasks";
export const MAX_RECENT_TASKS = 20;

const byteUnits = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
const integerFmt = new Intl.NumberFormat("zh-CN");
const fractionalFmt = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

export const TOOL_META = {
  "batch-rename": {
    route: "batch-rename",
    title: "批量重命名",
    icon: "ri-edit-2-line",
    desc: "编号、前后缀、替换与删除字符，改名前逐项预览",
  },
  "batch-organize": {
    route: "batch-organize",
    title: "批量文件整理",
    icon: "ri-folder-transfer-line",
    desc: "按类型、扩展名和大小把文件复制或移动到新位置",
  },
  "tool-images": {
    route: "tool-images",
    title: "图片处理",
    icon: "ri-image-edit-line",
    desc: "压缩、缩放、裁剪与 ICO 制作，生成新文件不覆盖原图",
  },
  "file-verification": {
    route: "file-verification",
    title: "文件校验",
    icon: "ri-shield-check-line",
    desc: "计算 SHA-256 / SHA-512 哈希并与期望值比对，附 Base64 转换",
  },
  "disk-usage": {
    route: "disk-usage",
    title: "磁盘占用",
    icon: "ri-pie-chart-2-line",
    desc: "像 Steam 存储页一样用色块查看文件夹占用并逐层下钻",
  },
};

export function formatCount(value) {
  const n = Number(value);
  return Number.isFinite(n) ? integerFmt.format(n) : "0";
}

export function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const unit = Math.min(byteUnits.length - 1, Math.floor(Math.log2(n) / 10));
  return `${fractionalFmt.format(n / 1024 ** unit)} ${byteUnits[unit]}`;
}

export function formatRelativeTime(timestamp, now = Date.now()) {
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const diffMs = Math.max(0, now - ts);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return "刚刚";
  if (diffMin < 60) return `${diffMin} 分钟前`;

  const date = new Date(ts);
  const current = new Date(now);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const startOfToday = new Date(current.getFullYear(), current.getMonth(), current.getDate()).getTime();
  const startOfYesterday = startOfToday - 86_400_000;
  if (ts >= startOfToday) return `今天 ${hh}:${mm}`;
  if (ts >= startOfYesterday) return `昨天 ${hh}:${mm}`;
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${month}-${day} ${hh}:${mm}`;
}

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function normalizeBadges(badges) {
  if (!Array.isArray(badges)) return [];
  const allowed = new Set(["success", "info", "warning", "danger", "neutral"]);
  return badges
    .filter((b) => b && typeof b.label === "string" && b.label.trim())
    .slice(0, 4)
    .map((b) => ({
      tone: allowed.has(b.tone) ? b.tone : "neutral",
      label: String(b.label).slice(0, 60),
    }));
}

const VALID_ICON_CLASS = /^ri-[a-z0-9-]+$/;

function sanitizeIconClass(rawIcon, fallback) {
  if (typeof rawIcon === "string") {
    const trimmed = rawIcon.trim();
    if (VALID_ICON_CLASS.test(trimmed)) return trimmed;
  }
  return fallback;
}

function normalizeTask(raw) {
  if (!raw || typeof raw !== "object") return null;
  const tool = typeof raw.tool === "string" ? raw.tool : "";
  const meta = TOOL_META[tool];
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : meta?.title ?? "工具任务";
  const detail = typeof raw.detail === "string" ? raw.detail.trim() : "";
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  const timestamp = Number(raw.timestamp);
  const icon = meta?.icon ?? sanitizeIconClass(raw.icon, "ri-tools-line");
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : `${tool || "task"}-${Number.isFinite(timestamp) ? timestamp : Date.now()}`,
    tool,
    route: typeof raw.route === "string" && raw.route ? raw.route : (meta?.route ?? "toolbox"),
    icon,
    title: title.slice(0, 120),
    detail: detail.slice(0, 240),
    summary: summary.slice(0, 80),
    badges: normalizeBadges(raw.badges),
    timestamp: Number.isFinite(timestamp) && timestamp > 0 ? timestamp : Date.now(),
  };
}

export function loadRecentTasks(storage = defaultStorage()) {
  if (!storage) return [];
  try {
    const raw = storage.getItem(TOOLBOX_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeTask).filter(Boolean).slice(0, MAX_RECENT_TASKS);
  } catch {
    return [];
  }
}

function saveRecentTasks(tasks, storage = defaultStorage()) {
  if (!storage) return;
  try {
    storage.setItem(TOOLBOX_HISTORY_KEY, JSON.stringify(tasks.slice(0, MAX_RECENT_TASKS)));
  } catch {
    // Ignore quota/storage restrictions in private contexts.
  }
}

function emitHistoryChange() {
  if (typeof globalThis.dispatchEvent === "function" && typeof CustomEvent === "function") {
    globalThis.dispatchEvent(new CustomEvent("gogosync:toolbox-history-change"));
  }
}

export function recordToolboxTask(entry, {
  storage = defaultStorage(),
  notify = true,
  toastType = "success",
  toastTitle,
  toastContent,
  onView,
  toastShow,
} = {}) {
  const normalized = normalizeTask({
    ...entry,
    id: entry?.id ?? `${entry?.tool || "task"}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: entry?.timestamp ?? Date.now(),
  });
  if (!normalized) return null;
  const existing = loadRecentTasks(storage).filter((item) => item.id !== normalized.id);
  const next = [normalized, ...existing].slice(0, MAX_RECENT_TASKS);
  saveRecentTasks(next, storage);
  emitHistoryChange();

  if (notify && typeof document !== "undefined") {
    const contentNode = document.createElement("span");
    contentNode.textContent = String(toastContent || normalized.detail || "");
    const payload = {
      type: toastType,
      title: toastTitle || normalized.title,
      content: contentNode,
      position: "top-right",
      duration: 4500,
      closable: true,
      actions: typeof onView === "function" ? [{ label: "查看", onClick: onView }] : [],
    };
    if (typeof toastShow === "function") {
      toastShow(payload);
    } else {
      void import("my-tauri-ui-kit/src/components/toast.js").then(({ UiToast }) => {
        UiToast?.show?.(payload);
      }).catch(() => {});
    }
  }
  return normalized;
}

export function clearRecentTasks(storage = defaultStorage()) {
  if (storage) {
    try {
      storage.removeItem(TOOLBOX_HISTORY_KEY);
    } catch {
      // Ignore storage errors.
    }
  }
  emitHistoryChange();
}

export function getLastToolUsage(tool, tasks = loadRecentTasks()) {
  return tasks.find((item) => item.tool === tool) ?? null;
}
