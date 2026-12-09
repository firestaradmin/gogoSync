import { invokeTool, pickToolPaths } from "../toolbox-dialog.js";
import "../../../css/features/file-toolbox.css";

const PAGE_SIZE = 80;
const phases = {
  preparing: "正在准备预览",
  ready: "预览就绪",
  running: "正在处理文件",
  finished: "处理结束",
  cancelled: "已停止",
  failed: "任务未完成",
};
const outcomes = { ready: "待处理", done: "已完成", skipped: "已跳过", failed: "失败", cancelled: "已取消" };
const number = new Intl.NumberFormat("zh-CN");

export const textField = (key, label, attributes = "") =>
  `<label class="file-toolbox__field">${label}<ui-input data-field="${key}" ${attributes}></ui-input></label>`;

export function segment(node, options, value) {
  node.options = options.map(([value, label]) => ({ value, label }));
  node.value = value;
}

export function directoryPicker(key, label) {
  return `<div class="file-toolbox__field"><label for="tool-${key}">${label}</label>
    <div class="file-toolbox__picker">
      <ui-input data-field="${key}" id="tool-${key}" readonly placeholder="请选择文件夹"></ui-input>
      <ui-button data-pick="${key}" icon="ri-folder-open-line">浏览</ui-button>
    </div>
  </div>`;
}

function formatSize(value) {
  if (value == null) return "";
  let amount = value;
  for (const unit of ["B", "KiB", "MiB", "GiB", "TiB"]) {
    if (amount < 1024 || unit === "TiB") return `${number.format(Math.round(amount * 10) / 10)} ${unit}`;
    amount /= 1024;
  }
}

function cell(text, className) {
  const node = document.createElement("span");
  node.className = className;
  node.textContent = text;
  return node;
}

function pathCell(path) {
  const node = document.createElement("span");
  if (!path) return node;
  const split = path.lastIndexOf(path.includes("\\") && navigator.platform.startsWith("Win") ? "\\" : "/");
  node.title = path;
  node.append(
    cell(path.slice(split + 1), "file-toolbox__name"),
    cell(path.slice(0, split + 1), "file-toolbox__parent"),
  );
  return node;
}

function renderRows(container, rows) {
  const fragment = document.createDocumentFragment();
  for (const { source, target, size, status, message } of rows) {
    const row = document.createElement("li");
    const result = document.createElement("span");
    result.dataset.status = status;
    result.append(cell(outcomes[status], "file-toolbox__outcome"));
    if (size != null) result.append(cell(formatSize(size), "file-toolbox__size"));
    if (message) result.append(cell(message, "file-toolbox__message"));
    row.append(pathCell(source), pathCell(target), result);
    fragment.append(row);
  }
  container.replaceChildren(fragment);
}

export function createBatchView({ tool, fields, initial, setup, buildRequest, canPreview, actionLabel, guidance, empty }) {
  const values = { ...initial };
  let id;
  let page;
  let filter = "";
  let offset = 0;
  let pending = false;
  let selecting = false;
  let dirty = false;
  let autoPreview = false;
  let error = "";
  let refresh;
  let pageVersion = 0;
  let cancelPending = false;
  const busy = () => pending || page?.phase === "running" || page?.phase === "preparing";

  async function loadPage() {
    if (!id) return;
    const version = ++pageVersion;
    try {
      const result = await invokeTool("file_toolbox_page", { tool, id, offset, filter: filter || null });
      if (version === pageVersion) {
        page = result;
        if (offset > 0 && offset >= result.visible && !busy()) {
          offset = Math.max(0, Math.floor((result.visible - 1) / PAGE_SIZE) * PAGE_SIZE);
          return loadPage();
        }
      }
    } catch (reason) {
      if (version === pageVersion) {
        error = String(reason);
        page = null;
        id = null;
      }
    } finally {
      refresh?.();
    }
  }

  async function request(command, args, { preview = false } = {}) {
    pending = true;
    error = "";
    ++pageVersion;
    refresh?.();
    try {
      const result = await invokeTool(command, args);
      if (preview) {
        id = result;
        offset = 0;
        filter = "";
        page = { phase: "preparing", counts: {}, rows: [], total: 0, visible: 0 };
        dirty = false;
        autoPreview = true;
      } else {
        page.phase = "running";
      }
      await loadPage();
    } catch (reason) {
      error = String(reason);
    } finally {
      pending = false;
      refresh?.();
    }
  }

  function preview(rescan) {
    if (busy() || selecting || !canPreview(values)) return;
    try {
      const { command, args } = buildRequest(values, rescan);
      return request(command, args, { preview: true });
    } catch (reason) {
      error = String(reason.message ?? reason);
      refresh?.();
    }
  }

  function mount(container) {
    container.innerHTML = `<div class="file-toolbox">
      <section class="file-toolbox__setup" aria-label="批量操作设置">
        ${fields}
        <p class="file-toolbox__hint">${guidance}</p>
        <div class="file-toolbox__actions">
          <ui-button data-preview><i slot="icon" class="ri-list-check" aria-hidden="true"></i>生成预览</ui-button>
          <ui-button data-execute variant="primary"><span data-action-label></span></ui-button>
          <ui-button data-cancel hidden><span data-cancel-label>停止</span></ui-button>
        </div>
      </section>
      <section class="file-toolbox__results" aria-label="预览和处理结果">
        <p class="file-toolbox__error" data-error role="alert"></p>
        <p class="file-toolbox__status" data-status role="status"></p>
        <progress data-progress hidden></progress>
        <div class="file-toolbox__pages" data-pages hidden>
          <label>显示
            <select data-filter aria-label="按处理状态筛选">
              <option value="">全部</option>
              ${Object.entries(outcomes).map(([key, label]) => `<option value="${key}">${label}</option>`).join("")}
            </select>
          </label>
          <div class="file-toolbox__pager">
            <ui-button data-prev>上一页</ui-button>
            <span data-range></span>
            <ui-button data-next>下一页</ui-button>
          </div>
        </div>
        <div class="file-toolbox__table" data-table hidden>
          <div class="file-toolbox__heading" aria-hidden="true"><span>源文件</span><span>目标文件</span><span>状态</span></div>
          <ul class="file-toolbox__rows" data-rows aria-label="文件明细"></ul>
        </div>
      </section>
      <details class="file-toolbox__results" data-recovery hidden>
        <summary>待核对的中断记录</summary>
        <p class="file-toolbox__hint" data-recovery-location></p>
        <ul class="file-toolbox__rows" data-recovery-rows aria-label="中断记录"></ul>
      </details>
    </div>`;
    const get = (name) => container.querySelector(`[data-${name}]`);
    const editable = [...container.querySelectorAll("[data-field]")];
    const pickers = [...container.querySelectorAll("[data-pick]")];
    const outputFilter = get("filter");
    const previewButton = get("preview");
    const executeButton = get("execute");
    const cancelButton = get("cancel");
    const progress = get("progress");
    const cleanups = new AbortController();
    const options = { signal: cleanups.signal };
    const connected = () => !cleanups.signal.aborted;
    let pollTimer;
    let debounce;
    let rowsKey;
    let recoveryVersion;

    for (const control of editable) {
      if (values[control.dataset.field] != null) control.value = values[control.dataset.field];
    }
    const updateForm = setup(container, values) ?? (() => {});

    function paint() {
      if (!connected()) return;
      const unavailable = !window.__TAURI__?.core?.invoke;
      const locked = busy();
      for (const control of editable) {
        if ("disabled" in control) control.disabled = locked;
        else control.toggleAttribute("disabled", locked);
      }
      for (const picker of pickers) picker.disabled = locked || selecting || unavailable;
      updateForm(values);
      previewButton.disabled = locked || selecting || unavailable || !canPreview(values);
      get("action-label").textContent = actionLabel(values);
      executeButton.disabled = unavailable || locked || selecting || dirty || page?.phase !== "ready" || !page.counts.ready;
      cancelButton.hidden = !locked || !id || pending;
      cancelButton.disabled = cancelPending || Boolean(page?.cancelling);
      get("cancel-label").textContent = cancelButton.disabled ? "正在停止…" : "停止";
      outputFilter.value = filter;
      outputFilter.disabled = locked;
      get("error").textContent = error || page?.error || "";
      const counts = page?.counts ?? {};
      const summary = Object.entries(outcomes).filter(([key]) => counts[key])
        .map(([key, label]) => `${label} ${number.format(counts[key])}`).join(" · ");
      const examined = page?.examined ? `已检查 ${number.format(page.examined)} 项` : "";
      const detail = dirty && !locked ? "设置已变更，请更新预览" :
        [phases[page?.phase], page?.phase === "preparing" ? examined : "", summary].filter(Boolean).join(" · ");
      const status = unavailable ? "请在桌面应用中使用辅助工具。" :
        detail || (locked ? "正在启动任务…" : empty);
      if (get("status").textContent !== status) get("status").textContent = status;
      progress.hidden = !locked;
      if (page?.phase === "running") {
        progress.max = Math.max(1, (counts.ready ?? 0) + (counts.done ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0));
        progress.value = progress.max - (counts.ready ?? 0);
      } else progress.removeAttribute("value");
      const hasRows = Boolean(page?.total);
      get("pages").hidden = !hasRows;
      get("table").hidden = !hasRows;
      const visible = page?.visible ?? 0;
      get("range").textContent = visible ? `${number.format(offset + 1)}–${number.format(Math.min(offset + PAGE_SIZE, visible))} / ${number.format(visible)}` : "0 项";
      get("prev").disabled = offset === 0 || pending;
      get("next").disabled = offset + PAGE_SIZE >= visible || pending;
      const key = JSON.stringify(page?.rows ?? []);
      if (rowsKey !== key) {
        rowsKey = key;
        renderRows(get("rows"), page?.rows ?? []);
      }
      clearTimeout(pollTimer);
      if (!pending && page && ["preparing", "running"].includes(page.phase)) {
        pollTimer = setTimeout(loadPage, 325);
      }
      const recoveryKey = !locked && !unavailable ? `${id ?? ""}:${page?.phase ?? ""}` : null;
      if (recoveryKey != null && recoveryVersion !== recoveryKey) {
        recoveryVersion = recoveryKey;
        void invokeTool("file_toolbox_recovery").then(({ directory, entries, more }) => {
          if (!connected() || recoveryVersion !== recoveryKey) return;
          get("recovery").hidden = !entries.length;
          get("recovery-location").textContent = more ? `显示前 80 条。完整记录位于 ${directory}` : `记录位于 ${directory}`;
          renderRows(get("recovery-rows"), entries);
        }).catch((reason) => {
          if (connected() && recoveryVersion === recoveryKey) {
            get("recovery").hidden = false;
            get("recovery-location").textContent = `无法读取中断记录：${reason}`;
          }
        });
      }
    }

    function markDirty(schedule) {
      dirty = true;
      error = "";
      paint();
      clearTimeout(debounce);
      if (schedule && autoPreview && !busy()) debounce = setTimeout(() => preview(false), 350);
    }

    for (const control of editable) {
      const key = control.dataset.field;
      const change = () => {
        const value = control.type === "checkbox" ? control.checked : control.value;
        if (values[key] === value) return;
        values[key] = value;
        markDirty(true);
      };
      control.addEventListener("input", change, options);
      control.addEventListener("change", change, options);
    }
    for (const picker of pickers) {
      picker.addEventListener("click", async () => {
        if (selecting || busy()) return;
        selecting = true;
        paint();
        try {
          const key = picker.dataset.pick;
          const isFiles = key === "paths";
          const paths = await pickToolPaths({ directory: !isFiles, multiple: isFiles });
          if (paths.length && connected()) {
            values[key] = isFiles ? paths : paths[0];
            if (!isFiles) editable.find((input) => input.dataset.field === key).value = paths[0];
            autoPreview = false;
            markDirty(false);
          }
        } catch (reason) {
          error = String(reason);
        } finally {
          selecting = false;
          refresh?.();
        }
      }, options);
    }
    previewButton.addEventListener("click", () => {
      clearTimeout(debounce);
      void preview(true);
    }, options);
    executeButton.addEventListener("click", () => {
      if (!busy() && !dirty && page?.phase === "ready") {
        void request("file_toolbox_execute", { tool, id });
      }
    }, options);
    cancelButton.addEventListener("click", async () => {
      if (!id || cancelPending || !busy()) return;
      cancelPending = true;
      paint();
      try {
        await invokeTool("file_toolbox_cancel", { tool, id });
        await loadPage();
      } catch (reason) {
        error = String(reason);
      } finally {
        cancelPending = false;
        refresh?.();
      }
    }, options);
    outputFilter.addEventListener("change", () => {
      filter = outputFilter.value;
      offset = 0;
      void loadPage();
    }, options);
    get("prev").addEventListener("click", () => {
      offset = Math.max(0, offset - PAGE_SIZE);
      void loadPage();
    }, options);
    get("next").addEventListener("click", () => {
      if (offset + PAGE_SIZE < page?.visible) {
        offset += PAGE_SIZE;
        void loadPage();
      }
    }, options);
    refresh = paint;
    paint();
    if (id && !pending) void loadPage();
    return () => {
      cleanups.abort();
      clearTimeout(pollTimer);
      clearTimeout(debounce);
      if (refresh === paint) refresh = null;
    };
  }

  return mount;
}

export function integer(value, label, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (String(value).trim() === "" || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${label}须为 ${minimum} 到 ${maximum} 之间的整数。`);
  }
  return parsed;
}
