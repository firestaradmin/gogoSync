let openDialogRef = null;
if (typeof customElements !== "undefined") {
  void import("my-tauri-ui-kit/components/dialog.js").then((mod) => {
    openDialogRef = mod.openDialog;
  });
}
import { navigate } from "../core/router.js";

/**
 * Splits a file/folder path into basename and parent directory without losing separators.
 */
export function splitPathParts(fullPath) {
  const raw = String(fullPath ?? "");
  if (!raw) return { name: "", parent: "" };
  const trimmed = raw.replace(/[\\/]+$/, "") || raw;
  const lastBackslash = trimmed.lastIndexOf("\\");
  const lastSlash = trimmed.lastIndexOf("/");
  const sep = Math.max(lastBackslash, lastSlash);
  if (sep < 0) return { name: trimmed, parent: "" };
  if (sep === 0 || (sep === 2 && /^[a-zA-Z]:/.test(trimmed))) {
    return {
      name: trimmed.slice(sep + 1) || trimmed,
      parent: trimmed.slice(0, sep + 1),
    };
  }
  return {
    name: trimmed.slice(sep + 1),
    parent: trimmed.slice(0, sep),
  };
}

/**
 * Summarizes a list of selected file paths for <ui-path-field> hint text.
 */
export function summarizeParentFolders(paths) {
  if (!Array.isArray(paths) || !paths.length) return "";
  const parents = new Set();
  for (const path of paths) {
    const { parent } = splitPathParts(path);
    if (parent) parents.add(parent);
  }
  if (!parents.size) return "";
  const first = [...parents][0];
  const { name: folderName } = splitPathParts(first);
  const label = folderName || first;
  if (parents.size === 1) return first;
  return `${label} 等 ${parents.size} 个文件夹`;
}

function normalizeForContainment(input, caseInsensitive) {
  let normalized = String(input ?? "").trim().replace(/[\\/]+/g, "/");
  if (!normalized) return "";
  // Strip trailing slash unless root ("/" or "C:/")
  if (normalized.length > 1 && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.replace(/\/+$/, "");
  }
  return caseInsensitive ? normalized.toLowerCase() : normalized;
}

/**
 * Checks whether source and target directories are identical or contain each other.
 * Returns an error message string, or "" when valid.
 */
export function checkPathContainment(
  source,
  target,
  { caseInsensitive = (typeof navigator !== "undefined" ? navigator.platform.startsWith("Win") : true) } = {},
) {
  const src = normalizeForContainment(source, caseInsensitive);
  const dst = normalizeForContainment(target, caseInsensitive);
  if (!src || !dst) return "";
  if (src === dst) return "源文件夹与目标文件夹不能相同。";
  const srcPrefix = src.endsWith("/") ? src : `${src}/`;
  const dstPrefix = dst.endsWith("/") ? dst : `${dst}/`;
  if (dst.startsWith(srcPrefix)) return "目标文件夹不能位于源文件夹内部。";
  if (src.startsWith(dstPrefix)) return "源文件夹不能位于目标文件夹内部。";
  return "";
}

function splitStemAndExtension(filename, preserveExtension) {
  if (!preserveExtension) return { stem: filename, ext: "" };
  const dot = filename.lastIndexOf(".");
  if (dot <= 0) return { stem: filename, ext: "" };
  return { stem: filename.slice(0, dot), ext: filename.slice(dot) };
}

function formatPaddedNumber(value, digits) {
  const negative = value < 0;
  const abs = String(Math.abs(value));
  const width = Math.max(1, Math.min(19, digits || 1));
  const padded = abs.padStart(width, "0");
  return negative ? `-${padded}` : padded;
}

/**
 * Pure client-side preview computation for the RenameRuleBuilder live example row.
 * Returns { before, segments: [{ text, highlight }], unchanged, error }.
 * Never produces HTML strings; callers render segments with DOM textContent.
 */
export function computeRenameExample(sampleName, values) {
  const before = String(sampleName || "IMG_2041.JPG");
  const mode = values?.mode || "insert";
  const preserveExtension = values?.preserveExtension !== false;
  const { stem, ext } = splitStemAndExtension(before, preserveExtension);
  const chars = [...stem];

  const parseIntSafe = (raw, label, min, max = Number.MAX_SAFE_INTEGER) => {
    const str = String(raw ?? "").trim();
    const num = Number(str);
    if (!str || !Number.isSafeInteger(num) || num < min || num > max) {
      return { error: `${label}须为整数` };
    }
    return { value: num };
  };

  if (mode === "insert" || mode === "number") {
    const start = parseIntSafe(values.start, "起始编号", Number.MIN_SAFE_INTEGER);
    if (start.error) return { before, segments: [{ text: before, highlight: false }], error: start.error };
    const step = parseIntSafe(values.step, "步长", Number.MIN_SAFE_INTEGER);
    if (step.error || step.value === 0) {
      return { before, segments: [{ text: before, highlight: false }], error: "步长须为非零整数" };
    }
    const digits = parseIntSafe(values.digits, "最少位数", 1, 19);
    if (digits.error) return { before, segments: [{ text: before, highlight: false }], error: "最少位数须为 1–19" };
    const token = formatPaddedNumber(start.value, digits.value);
    if (mode === "number") {
      const segments = [{ text: token, highlight: true }];
      if (ext) segments.push({ text: ext, highlight: false });
      return { before, segments, unchanged: token + ext === before, error: "" };
    }
    const position = parseIntSafe(values.position, "插入位置", 0);
    if (position.error) return { before, segments: [{ text: before, highlight: false }], error: "插入位置须为非负整数" };
    if (position.value > chars.length) {
      return { before, segments: [{ text: before, highlight: false }], error: "插入位置超出文件名长度" };
    }
    const left = chars.slice(0, position.value).join("");
    const right = chars.slice(position.value).join("") + ext;
    const segments = [];
    if (left) segments.push({ text: left, highlight: false });
    segments.push({ text: token, highlight: true });
    if (right) segments.push({ text: right, highlight: false });
    return { before, segments, unchanged: false, error: "" };
  }

  if (mode === "prefix") {
    const text = String(values.text ?? "");
    if (!text) return { before, segments: [{ text: before, highlight: false }], unchanged: true, error: "" };
    return {
      before,
      segments: [{ text, highlight: true }, { text: before, highlight: false }],
      unchanged: false,
      error: "",
    };
  }

  if (mode === "suffix") {
    const text = String(values.text ?? "");
    if (!text) return { before, segments: [{ text: before, highlight: false }], unchanged: true, error: "" };
    const segments = [{ text: stem, highlight: false }, { text, highlight: true }];
    if (ext) segments.push({ text: ext, highlight: false });
    return { before, segments, unchanged: false, error: "" };
  }

  if (mode === "replace") {
    const find = String(values.find ?? "");
    const replacement = String(values.replacement ?? "");
    if (!find || !stem.includes(find)) {
      return { before, segments: [{ text: before, highlight: false }], unchanged: true, error: "" };
    }
    const parts = stem.split(find);
    const segments = [];
    parts.forEach((part, idx) => {
      if (part) segments.push({ text: part, highlight: false });
      if (idx < parts.length - 1 && replacement) {
        segments.push({ text: replacement, highlight: true });
      }
    });
    if (ext) segments.push({ text: ext, highlight: false });
    const after = segments.map((s) => s.text).join("");
    return { before, segments: segments.length ? segments : [{ text: "(空)", highlight: true }], unchanged: after === before, error: "" };
  }

  if (mode === "remove") {
    const count = parseIntSafe(values.count, "字符数", 1);
    if (count.error) return { before, segments: [{ text: before, highlight: false }], error: "字符数须为正整数" };
    if (count.value >= chars.length && !ext) {
      return { before, segments: [{ text: before, highlight: false }], error: "移除后文件名为空" };
    }
    const remaining = values.side === "tail"
      ? chars.slice(0, Math.max(0, chars.length - count.value)).join("")
      : chars.slice(count.value).join("");
    const after = remaining + ext;
    if (!after) return { before, segments: [{ text: before, highlight: false }], error: "移除后文件名为空" };
    return {
      before,
      segments: [{ text: remaining, highlight: Boolean(remaining) }, ...(ext ? [{ text: ext, highlight: false }] : [])],
      unchanged: after === before,
      error: "",
    };
  }

  return { before, segments: [{ text: before, highlight: false }], unchanged: true, error: "" };
}

/**
 * Compares a computed hash digest against an expected hex string character-by-character.
 * Returns contiguous segments [{ text, diff }] for safe DOM <mark> rendering.
 */
export function computeHashDiffSegments(digest, expected) {
  const actual = String(digest ?? "");
  const target = String(expected ?? "").trim();
  if (!actual) return [];
  if (!target) return [{ text: actual, diff: false }];
  const actualLower = actual.toLowerCase();
  const targetLower = target.toLowerCase();
  const segments = [];
  for (let i = 0; i < actual.length; i += 1) {
    const diff = i >= targetLower.length || actualLower[i] !== targetLower[i];
    const prev = segments.at(-1);
    if (prev && prev.diff === diff) prev.text += actual[i];
    else segments.push({ text: actual[i], diff });
  }
  return segments;
}

/**
 * Renders an array of { text, highlight } or { text, diff } segments safely into a parent element.
 */
export function appendSafeHighlightedSegments(parent, segments, { markTag = "span", markClass = "gs-hl", key = "highlight" } = {}) {
  for (const seg of segments) {
    if (!seg.text) continue;
    if (seg[key]) {
      const node = document.createElement(markTag);
      if (markClass) node.className = markClass;
      node.textContent = seg.text;
      parent.appendChild(node);
    } else {
      parent.appendChild(document.createTextNode(seg.text));
    }
  }
}

/**
 * Builds <ui-breadcrumb> items from disk-usage navigation trail.
 */
export function buildDiskBreadcrumbItems(trail) {
  if (!Array.isArray(trail) || !trail.length) return [];
  return trail.map((entry, idx) => ({
    value: String(entry.directoryId),
    label: idx === 0 ? entry.label : (entry.name || entry.label),
    icon: idx === 0 ? "ri-hard-drive-2-line" : "",
  }));
}

/**
 * Creates a safe DOM node for a two-line file cell inside <ui-data-table>.
 */
export function createFileCellNode(fullPath, {
  fallbackName = "",
  highlightSegments = null,
  subText = null,
  subTone = "",
} = {}) {
  const wrap = document.createElement("span");
  wrap.className = "gs-cell-file";
  if (fullPath) wrap.title = fullPath;

  const { name, parent } = splitPathParts(fullPath);
  const titleEl = document.createElement("b");
  if (Array.isArray(highlightSegments) && highlightSegments.length) {
    appendSafeHighlightedSegments(titleEl, highlightSegments, { markTag: "span", markClass: "gs-hl", key: "highlight" });
  } else {
    titleEl.textContent = name || fallbackName || fullPath || "—";
  }
  wrap.appendChild(titleEl);

  const secondary = subText !== null ? subText : parent;
  if (secondary) {
    const sub = document.createElement("span");
    sub.textContent = secondary;
    if (subTone) sub.className = `gs-tone-${subTone}`;
    wrap.appendChild(sub);
  }
  return wrap;
}

export function createBadgeNode({ tone = "neutral", label = "", icon = "", count = "", size = "sm", quiet = false }) {
  const badge = document.createElement("ui-status-badge");
  badge.setAttribute("tone", tone);
  if (size) badge.setAttribute("size", size);
  if (icon) badge.setAttribute("icon", icon);
  if (count !== "" && count != null) badge.setAttribute("count", String(count));
  if (label) badge.setAttribute("label", label);
  if (quiet) badge.setAttribute("quiet", "");
  return badge;
}

export function createArrowIconNode() {
  const icon = document.createElement("i");
  icon.className = "ri-arrow-right-line gs-arrow";
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

/**
 * Renders elements into #titlebar-actions and refreshes ui-titlebar-keen no-drag regions.
 */
export function setTitlebarActions(elements = []) {
  const container = document.getElementById("titlebar-actions");
  if (!container) return;
  container.replaceChildren(...elements);
  document.getElementById("titlebar")?.refreshNoDrag?.();
}

export function createRecentTasksTitlebarButton() {
  const btn = document.createElement("ui-button");
  btn.setAttribute("variant", "ghost");
  btn.setAttribute("size", "sm");
  btn.dataset.toolboxHistoryLink = "";
  const icon = document.createElement("i");
  icon.slot = "icon";
  icon.className = "ri-history-line";
  icon.setAttribute("aria-hidden", "true");
  btn.append(icon, document.createTextNode("最近任务"));
  btn.addEventListener("click", () => navigate("toolbox"));
  return btn;
}

/**
 * Creates a reusable debounced scheduler for ToolWorkbench auto-preview (350ms default).
 */
export function createDebouncedScheduler(callback, delayMs = 350) {
  let timer = null;
  return {
    schedule(...args) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        callback(...args);
      }, delayMs);
    },
    flush(...args) {
      clearTimeout(timer);
      timer = null;
      callback(...args);
    },
    cancel() {
      clearTimeout(timer);
      timer = null;
    },
    get pending() {
      return timer !== null;
    },
  };
}

/**
 * Computes summary-as-filter chip definitions for ToolWorkbench preview/execution phases.
 */
export function buildBatchFilterChips({ total = 0, counts = {}, phase = "ready", tool = "rename", readyLabel = "将处理", doneLabel = "已完成" }) {
  if (!total) return [];
  const isPreview = phase === "ready" || phase === "preparing";
  const items = [{ value: "", label: "全部", count: String(total) }];
  if (isPreview) {
    if (counts.ready) items.push({ value: "ready", label: readyLabel, count: String(counts.ready) });
    if (counts.failed) {
      items.push({
        value: "failed",
        label: "冲突",
        icon: "ri-error-warning-line",
        tone: "danger",
        count: String(counts.failed),
      });
    }
    if (counts.skipped) {
      items.push({
        value: "skipped",
        label: tool === "rename" ? "不变" : "跳过",
        tone: tool === "rename" ? undefined : "warning",
        count: String(counts.skipped),
      });
    }
    return items;
  }
  if (counts.done) items.push({ value: "done", label: doneLabel, tone: "success", count: String(counts.done) });
  if (counts.ready) items.push({ value: "ready", label: "待处理", count: String(counts.ready) });
  if (counts.skipped) items.push({ value: "skipped", label: "跳过", tone: "warning", count: String(counts.skipped) });
  if (counts.failed) items.push({ value: "failed", label: "失败", icon: "ri-error-warning-line", tone: "danger", count: String(counts.failed) });
  if (counts.cancelled) items.push({ value: "cancelled", label: "已取消", count: String(counts.cancelled) });
  return items;
}

/**
 * Keyboard shortcuts for ToolWorkbench pages:
 * - Ctrl+Enter / Cmd+Enter: invoke primary action when enabled
 * - Escape: when running, open a confirmation dialog before stopping
 */
export function bindWorkbenchShortcuts(container, { onPrimary, onCancel, isRunning }) {
  let confirmOpen = false;
  const onKeyDown = (event) => {
    if (!container.isConnected) return;
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      if (typeof onPrimary === "function") {
        const handled = onPrimary();
        if (handled) event.preventDefault();
      }
      return;
    }
    if (event.key === "Escape" && typeof isRunning === "function" && isRunning() && !confirmOpen) {
      if (document.querySelector("ui-dialog[open], .modal-root")) return;
      event.preventDefault();
      confirmOpen = true;
      const body = document.createElement("p");
      body.textContent = "任务正在执行，确定停止处理后续文件吗？已开始写入的当前文件会安全完成或回退。";
      const footer = document.createElement("div");
      footer.className = "gs-modal-actions";
      const keepBtn = document.createElement("ui-button");
      keepBtn.setAttribute("variant", "ghost");
      keepBtn.textContent = "继续运行";
      const stopBtn = document.createElement("ui-button");
      stopBtn.setAttribute("variant", "danger");
      stopBtn.textContent = "停止后续文件";
      footer.append(keepBtn, stopBtn);

      const launch = (openDialog) => {
        const modal = openDialog({
          title: "停止当前任务",
          size: "sm",
          body,
          footer,
          onClose: () => { confirmOpen = false; },
        });
        keepBtn.addEventListener("click", () => modal.close());
        stopBtn.addEventListener("click", () => {
          modal.close();
          onCancel?.();
        });
      };
      if (openDialogRef) launch(openDialogRef);
      else void import("my-tauri-ui-kit/components/dialog.js").then(({ openDialog }) => launch(openDialog));
    }
  };
  document.addEventListener("keydown", onKeyDown);
  return () => document.removeEventListener("keydown", onKeyDown);
}
