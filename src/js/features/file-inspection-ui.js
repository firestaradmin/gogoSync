import { ipc } from "../core/ipc.js";
import { formatBytes as sharedFormatBytes, formatCount } from "./toolbox-history.js";

export const field = (root, name) => root.querySelector(`[data-${name}]`);
export const desktop = () => (ipc.isDesktop() ? window.__TAURI__?.core : null);
export const invoke = (command, args) => ipc.invoke(command, args);
export const integer = new Intl.NumberFormat("zh-CN");
const fractional = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

export const formatBytes = sharedFormatBytes;
export { formatCount };

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function percentage(bytes, total) {
  const ratio = total ? (bytes / total) * 100 : 0;
  return ratio > 0 && ratio < 0.1 ? "< 0.1%" : `${fractional.format(ratio)}%`;
}

/**
 * Shared cancellation-safe inspection runner driving a <ui-summary-bar>.
 */
export function createInspectionRunner({ summaryBar, cancelButton, formatProgress, onBusyChange }) {
  const resolveBar = () => (typeof summaryBar === "function" ? summaryBar() : summaryBar);
  let active = null;
  let disposed = false;

  async function requestCancel(job) {
    if (!job.ready || job.sending || job.finishing) return;
    job.sending = true;
    try {
      await invoke("inspect_cancel", { jobId: job.id });
    } catch (error) {
      if (active === job && !disposed && !job.finishing) {
        job.cancelling = false;
        if (cancelButton) cancelButton.disabled = false;
        const bar = resolveBar();
        if (bar) bar.statusText = `无法取消：${String(error)}`;
      }
    } finally {
      job.sending = false;
    }
  }

  function cancel() {
    if (!active || active.cancelling || active.finishing) return;
    active.cancelling = true;
    if (cancelButton) cancelButton.disabled = true;
    const bar = resolveBar();
    if (bar) bar.statusText = "正在取消，等待当前读取结束…";
    void requestCancel(active);
  }

  if (cancelButton) {
    cancelButton.addEventListener("click", cancel);
  }

  return {
    get busy() { return Boolean(active); },
    get disposed() { return disposed; },
    cancel,
    async run(command, args, startLabel) {
      const job = { id: crypto.randomUUID(), ready: false, cancelling: false, finishing: false, sending: false };
      const channel = new (desktop().Channel)();
      const bar = resolveBar();
      channel.onmessage = (data) => {
        if (active !== job) return;
        if (!job.ready) {
          job.ready = true;
          if (job.cancelling) void requestCancel(job);
        }
        job.finishing = Boolean(data.finishing);
        if (disposed) return;
        const currentBar = resolveBar();
        if (currentBar) {
          currentBar.state = "running";
          if (data.finishing) {
            currentBar.statusText = "正在保存结果…";
            currentBar.progress = 100;
            if (cancelButton) cancelButton.disabled = true;
          } else {
            const info = formatProgress?.(data) ?? {};
            if (!job.cancelling) currentBar.statusText = info.statusText || startLabel;
            if (Array.isArray(info.items)) currentBar.items = info.items;
            currentBar.progress = data.totalBytes
              ? Math.round((Math.min(data.totalBytes, data.bytes) / data.totalBytes) * 100)
              : null;
          }
        }
      };
      active = job;
      if (bar) {
        bar.hidden = false;
        bar.state = "running";
        bar.progress = null;
        bar.statusText = startLabel;
        bar.items = [];
      }
      if (cancelButton) {
        cancelButton.hidden = false;
        cancelButton.disabled = false;
      }
      onBusyChange?.(true);
      try {
        return await invoke(command, { ...args, jobId: job.id, progress: channel });
      } finally {
        active = null;
        channel.onmessage = () => {};
        if (!disposed) {
          const endBar = resolveBar();
          if (endBar) endBar.hidden = true;
          if (bar && bar !== endBar) bar.hidden = true;
          if (cancelButton) cancelButton.hidden = true;
          onBusyChange?.(false);
        }
      }
    },
    dispose() {
      disposed = true;
      cancel();
    },
  };
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const previous = document.activeElement;
    const input = element("textarea", null, "inspection-copy-buffer");
    input.style.cssText = "position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none;";
    input.value = text;
    document.body.append(input);
    input.select();
    try {
      if (!document.execCommand("copy")) throw new Error("无法写入剪贴板。");
    } finally {
      input.remove();
      previous?.focus({ preventScroll: true });
    }
  }
}
