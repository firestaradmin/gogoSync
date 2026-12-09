
import "../../css/features/file-inspection.css";

export const field = (root, name) => root.querySelector("[data-" + name + "]");
export const desktop = () => window.__TAURI__?.core;
export const invoke = (command, args) => desktop().invoke(command, args);

export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function button(label, action, { icon, variant = "ghost" } = {}) {
  const node = element("ui-button", label);
  node.setAttribute("variant", variant);
  node.setAttribute("size", "sm");
  if (icon) {
    const image = element("i", null, icon);
    image.slot = "icon";
    image.setAttribute("aria-hidden", "true");
    node.prepend(image);
  }
  node.addEventListener("click", action);
  return node;
}

export function segmented(control, options) {
  control.options = options.map(([value, label]) => ({ value, label }));
  return control;
}

const byteUnits = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
export const integer = new Intl.NumberFormat("zh-CN");
const fractional = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });

export function formatBytes(bytes) {
  const unit = bytes ? Math.min(byteUnits.length - 1, Math.floor(Math.log2(bytes) / 10)) : 0;
  return fractional.format(bytes / 1024 ** unit) + " " + byteUnits[unit];
}

export function percentage(bytes, total) {
  const ratio = total ? bytes / total * 100 : 0;
  return ratio > 0 && ratio < 0.1 ? "< 0.1%" : fractional.format(ratio) + "%";
}

export const progressMarkup = '<div class="inspection-progress" data-progress hidden>'
  + '<span data-progress-text></span><ui-button variant="ghost" size="sm" data-cancel>取消</ui-button>'
  + '<ui-progress aria-label="后台处理进度"></ui-progress></div>';

export function createInspectionRunner(root, progressText, setBusy) {
  const box = field(root, "progress");
  const label = field(root, "progress-text");
  const stop = field(root, "cancel");
  const bar = box.querySelector("ui-progress");
  let active;
  let disposed = false;

  async function requestCancel(job) {
    if (!job.ready || job.sending || job.finishing) return;
    job.sending = true;
    try {
      await invoke("inspect_cancel", { jobId: job.id });
    } catch (error) {
      if (active === job && !disposed && !job.finishing) {
        job.cancelling = false;
        stop.disabled = false;
        label.textContent = "无法取消：" + String(error);
      }
    } finally {
      job.sending = false;
    }
  }

  function cancel() {
    if (!active || active.cancelling || active.finishing) return;
    active.cancelling = true;
    stop.disabled = true;
    label.textContent = "正在取消，等待当前读取结束…";
    void requestCancel(active);
  }
  stop.addEventListener("click", cancel);

  return {
    get busy() { return Boolean(active); },
    get disposed() { return disposed; },
    async run(command, args, startLabel) {
      const job = { id: crypto.randomUUID(), ready: false };
      const channel = new (desktop().Channel)();
      channel.onmessage = (data) => {
        if (active !== job) return;
        if (!job.ready) {
          job.ready = true;
          if (job.cancelling) void requestCancel(job);
        }
        job.finishing = data.finishing;
        if (disposed) return;
        if (data.finishing) {
          label.textContent = "正在保存结果…";
          stop.disabled = true;
        } else if (!job.cancelling) {
          label.textContent = progressText(data) || startLabel;
        }
        bar.max = data.totalBytes || 100;
        bar.value = data.totalBytes ? Math.min(data.totalBytes, data.bytes) : null;
      };
      active = job;
      label.textContent = startLabel;
      stop.disabled = false;
      bar.value = null;
      box.hidden = false;
      setBusy(true);
      try {
        return await invoke(command, { ...args, jobId: job.id, progress: channel });
      } finally {
        active = null;
        channel.onmessage = () => {};
        if (!disposed) {
          box.hidden = true;
          setBusy(false);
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
