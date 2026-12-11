import { navigate } from "../../core/router.js";
import { invokeTool, pickToolPaths } from "../toolbox-dialog.js";
import { ipc } from "../../core/ipc.js";
import { retainToolboxDropBridge } from "../toolbox-drop.js";
import { formatBytes, formatCount, recordToolboxTask } from "../toolbox-history.js";
import {
  bindWorkbenchShortcuts,
  buildBatchFilterChips,
  createArrowIconNode,
  createBadgeNode,
  createDebouncedScheduler,
  createFileCellNode,
  createRecentTasksTitlebarButton,
  setTitlebarActions,
  splitPathParts,
} from "../toolbox-workbench.js";

const PAGE_SIZE = 80;

const PHASES = {
  preparing: "正在准备预览",
  ready: "预览就绪",
  running: "正在处理文件",
  finished: "处理结束",
  cancelled: "已停止",
  failed: "任务未完成",
};

function controlValue(control) {
  const tag = control.tagName;
  if (tag === "UI-SWITCH" || tag === "UI-CHECKBOX") return Boolean(control.checked);
  if (tag === "UI-STEPPER") {
    const inner = control.querySelector("input");
    return inner ? inner.value : String(control.value ?? "");
  }
  return control.value ?? "";
}

function setControlValue(control, value) {
  const tag = control.tagName;
  if (tag === "UI-SWITCH" || tag === "UI-CHECKBOX") {
    control.checked = Boolean(value);
  } else if (value != null) {
    control.value = value;
  }
}

export function createBatchView({
  tool,
  route,
  title,
  emptyState,
  fields,
  initial,
  setup,
  validate,
  buildRequest,
  canPreview,
  readyLabel,
  doneLabel,
  actionLabel,
  actionIcon,
  cancelTooltip,
  targetColumnLabel = "目标文件",
  summarizeTask,
  highlightTarget,
  onDropScope,
}) {
  const values = { ...initial };
  let id = null;
  let page = null;
  let filter = "";
  let offset = 0;
  let pending = false;
  let selecting = false;
  let dirty = false;
  let error = "";
  let refresh = null;
  let pageVersion = 0;
  let cancelPending = false;
  let lastNotifiedKey = "";
  let lastPhase = null;

  const busy = () => pending || page?.phase === "running" || page?.phase === "preparing";

  function notifyIfFinished(result) {
    if (!id || !result) return;
    const terminal = ["finished", "cancelled", "failed"].includes(result.phase);
    const key = `${id}:${result.phase}`;
    if (!terminal || lastNotifiedKey === key) return;
    if (lastPhase !== "running" && lastPhase !== "preparing") {
      lastNotifiedKey = key;
      return;
    }
    lastNotifiedKey = key;
    const counts = result.counts ?? {};
    const info = typeof summarizeTask === "function"
      ? summarizeTask(values, result)
      : { title, detail: `${formatCount(result.total)} 个文件`, summary: `${formatCount(result.total)} 个文件` };
    const badges = [];
    if (counts.done) badges.push({ tone: "success", label: `${doneLabel?.(values) ?? "完成"} ${formatCount(counts.done)}` });
    if (counts.skipped) badges.push({ tone: "warning", label: `跳过 ${formatCount(counts.skipped)}` });
    if (counts.failed) badges.push({ tone: "danger", label: `失败 ${formatCount(counts.failed)}` });
    if (counts.cancelled) badges.push({ tone: "neutral", label: `已取消 ${formatCount(counts.cancelled)}` });
    const toastType = result.phase === "failed" || counts.failed
      ? "warning"
      : result.phase === "cancelled"
        ? "info"
        : "success";
    const toastTitle = result.phase === "cancelled"
      ? `${title}已停止`
      : result.phase === "failed"
        ? `${title}未完成`
        : `已${doneLabel?.(values) ?? "处理"} ${formatCount(counts.done ?? 0)} 个文件`;
    const parts = [];
    if (counts.skipped) parts.push(`${formatCount(counts.skipped)} 项已跳过`);
    if (counts.failed) parts.push(`${formatCount(counts.failed)} 项失败`);
    if (counts.cancelled) parts.push(`${formatCount(counts.cancelled)} 项未执行`);
    const toastContent = parts.length ? `${parts.join("，")}，可在最近任务中查看` : info.detail;

    recordToolboxTask({
      tool: route,
      route,
      title: info.title,
      detail: info.detail,
      summary: info.summary,
      badges,
    }, {
      toastType,
      toastTitle,
      toastContent,
      onView: () => navigate("toolbox"),
    });
  }

  async function loadPage() {
    if (!id) return;
    const version = ++pageVersion;
    try {
      const result = await invokeTool("file_toolbox_page", { tool, id, offset, filter: filter || null });
      if (version === pageVersion) {
        const previousPhase = page?.phase ?? lastPhase;
        lastPhase = previousPhase;
        page = result;
        notifyIfFinished(result);
        lastPhase = result.phase;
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
        lastPhase = "preparing";
        dirty = false;
      } else {
        page.phase = "running";
        lastPhase = "running";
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
    const validationError = validate?.(values) ?? "";
    if (validationError) {
      error = validationError;
      page = null;
      id = null;
      dirty = false;
      refresh?.();
      return;
    }
    try {
      const { command, args } = buildRequest(values, rescan);
      return request(command, args, { preview: true });
    } catch (reason) {
      error = String(reason.message ?? reason);
      dirty = false;
      refresh?.();
    }
  }

  function statusBadgeSpec(status, phase) {
    const isPreview = phase === "ready" || phase === "preparing";
    if (status === "ready") {
      return isPreview
        ? { tone: "info", label: readyLabel?.(values) ?? "待处理" }
        : { tone: "neutral", label: "待处理" };
    }
    if (status === "done") {
      return { tone: "success", icon: "ri-check-line", label: doneLabel?.(values) ?? "已完成" };
    }
    if (status === "failed") {
      return isPreview
        ? { tone: "danger", icon: "ri-error-warning-line", label: "冲突 · 跳过" }
        : { tone: "danger", icon: "ri-close-circle-line", label: "失败" };
    }
    if (status === "skipped") {
      if (tool === "rename" && isPreview) return { tone: "neutral", label: "不变" };
      return { tone: "warning", label: "跳过" };
    }
    if (status === "cancelled") {
      return { tone: "neutral", label: "已取消" };
    }
    return { tone: "neutral", label: String(status || "") };
  }

  function buildFilterChipItems(currentPage) {
    if (!currentPage?.total) return [];
    return buildBatchFilterChips({
      total: currentPage.total,
      counts: currentPage.counts ?? {},
      phase: currentPage.phase,
      tool,
      readyLabel: readyLabel?.(values) ?? "将处理",
      doneLabel: doneLabel?.(values) ?? "已完成",
    }).map((item) => ({ ...item, count: formatCount(Number(item.count)) }));
  }

  function mount(container) {
    setTitlebarActions([createRecentTasksTitlebarButton()]);

    container.innerHTML = `<section class="gs-tool" data-workbench="${tool}" aria-label="${title}">
      <div class="gs-tool__main">
        <div class="gs-tool__rules" aria-label="范围与规则">
          ${fields}
        </div>
        <div class="gs-tool__preview" aria-label="预览与结果">
          <div class="gs-tool__preview-head" data-preview-head hidden>
            <div class="gs-step-head">
              <span class="gs-step-head__badge">3</span>
              <h3>预览</h3>
            </div>
            <ui-chip-group data-filter mode="single" value="" aria-label="按状态筛选"></ui-chip-group>
            <div class="gs-tool__preview-tools">
              <ui-icon-button data-rescan size="sm" title="重新扫描并刷新预览" aria-label="重新扫描">
                <i class="ri-refresh-line" aria-hidden="true"></i>
              </ui-icon-button>
            </div>
          </div>
          <ui-summary-bar data-summary-bar hidden></ui-summary-bar>
          <div class="gs-tool__empty-wrap" data-empty-wrap>
            <ui-empty-state
              data-empty-state
              icon="${emptyState.icon}"
              heading="${emptyState.heading}"
              desc="${emptyState.desc}"
              drop-hint="${emptyState.dropHint || ""}"
              droppable
            >
              <ui-button slot="actions" variant="primary" size="sm" data-empty-pick>
                <i slot="icon" class="${emptyState.buttonIcon}" aria-hidden="true"></i>${emptyState.buttonLabel}
              </ui-button>
            </ui-empty-state>
          </div>
          <div class="gs-tool__table-wrap" data-table-wrap hidden>
            <ui-data-table data-table empty-text="当前筛选条件下没有匹配文件" aria-label="文件预览明细"></ui-data-table>
            <div class="gs-tool__table-foot" data-pages hidden>
              <span data-range></span>
              <div class="gs-tool__pager">
                <ui-icon-button data-prev size="sm" title="上一页" aria-label="上一页"><i class="ri-arrow-left-s-line" aria-hidden="true"></i></ui-icon-button>
                <ui-icon-button data-next size="sm" title="下一页" aria-label="下一页"><i class="ri-arrow-right-s-line" aria-hidden="true"></i></ui-icon-button>
              </div>
            </div>
          </div>
        </div>
      </div>
      <ui-action-bar sticky aria-label="${title}操作栏">
        <div slot="info" class="gs-action-info">
          <ui-loader data-running-loader variant="dots" style="--ui-loader-size:14px" hidden></ui-loader>
          <i data-status-icon class="ri-information-line gs-muted" aria-hidden="true"></i>
          <span data-status role="status" aria-live="polite"></span>
        </div>
        <div slot="actions">
          <ui-button data-execute variant="primary" disabled>
            <i slot="icon" class="${actionIcon}" aria-hidden="true"></i><span data-action-label></span>
          </ui-button>
          <ui-button data-cancel hidden title="${cancelTooltip || ""}">
            <i slot="icon" class="ri-stop-circle-line" aria-hidden="true"></i><span data-cancel-label>停止后续文件</span>
          </ui-button>
        </div>
      </ui-action-bar>
    </section>`;

    const get = (name) => container.querySelector(`[data-${name}]`);
    const editable = [...container.querySelectorAll("[data-field]")];
    const pickers = [...container.querySelectorAll("[data-pick]")];
    const filterGroup = get("filter");
    const rescanButton = get("rescan");
    const summaryBar = get("summary-bar");
    const table = get("table");
    const executeButton = get("execute");
    const cancelButton = get("cancel");
    const emptyStateEl = get("empty-state");
    const emptyPickBtn = get("empty-pick");
    const cleanups = new AbortController();
    const signal = cleanups.signal;
    const connected = () => !signal.aborted;

    let pollTimer = null;
    const previewScheduler = createDebouncedScheduler((rescan) => {
      void preview(rescan);
    }, 350);
    let rowsKey = "";
    let filterKey = "";

    table.columns = [
      {
        key: "source",
        label: tool === "rename" ? "原文件名" : "源文件",
        width: "minmax(0, 1fr)",
        render: (_val, row) => createFileCellNode(row.source, {
          subText: row.size != null
            ? [splitPathParts(row.source).parent, formatBytes(row.size)].filter(Boolean).join(" · ")
            : null,
        }),
      },
      {
        key: "arrow",
        label: "",
        width: "16px",
        render: () => createArrowIconNode(),
      },
      {
        key: "target",
        label: targetColumnLabel,
        width: "minmax(0, 1.1fr)",
        render: (_val, row) => {
          const isPreview = page?.phase === "ready" || page?.phase === "preparing";
          const segments = typeof highlightTarget === "function" && row.target && row.status !== "skipped"
            ? highlightTarget(row.source, row.target, values)
            : null;
          const subTone = row.status === "failed" ? "danger" : row.status === "skipped" ? "warning" : "";
          const { parent: targetParent } = splitPathParts(row.target);
          const subText = row.message || (tool === "organize" ? targetParent : "");
          return createFileCellNode(row.target || (isPreview ? row.source : ""), {
            fallbackName: "—",
            highlightSegments: segments,
            subText: subText || "",
            subTone,
          });
        },
      },
      {
        key: "status",
        label: "状态",
        width: "110px",
        render: (status) => createBadgeNode(statusBadgeSpec(status, page?.phase)),
      },
    ];

    for (const control of editable) {
      if (values[control.dataset.field] != null) setControlValue(control, values[control.dataset.field]);
    }

    const helperContext = {
      schedulePreview(immediate = false) {
        markDirty(true, { immediate });
      },
      clearScope() {
        previewScheduler.cancel();
        id = null;
        page = null;
        filter = "";
        offset = 0;
        dirty = false;
        error = "";
        rowsKey = "";
        paint();
      },
      pick(key) {
        return handlePick(key);
      },
      applyPaths(key, paths) {
        if (!paths?.length || busy() || !connected()) return;
        const isFiles = key === "paths";
        values[key] = isFiles ? [...new Set([...(values[key] ?? []), ...paths])] : paths[0];
        const fieldEl = editable.find((item) => item.dataset.field === key);
        if (fieldEl && !isFiles) fieldEl.value = paths[0];
        markDirty(true, { immediate: true });
      },
    };

    const updateForm = setup(container, values, helperContext) ?? (() => {});

    function syncSummaryBar(locked, counts) {
      const showSummary = Boolean(page && (locked || ["finished", "cancelled", "failed"].includes(page.phase)));
      summaryBar.hidden = !showSummary;
      if (!showSummary) return;

      if (page.phase === "preparing") {
        summaryBar.state = "running";
        summaryBar.progress = null;
        summaryBar.statusText = page.examined ? `正在扫描 · 已检查 ${formatCount(page.examined)} 项` : "正在扫描文件…";
        summaryBar.items = [{ tone: "info", label: "已检查", value: formatCount(page.examined ?? 0) }];
        return;
      }

      if (page.phase === "running") {
        const totalWork = Math.max(1, (counts.ready ?? 0) + (counts.done ?? 0) + (counts.failed ?? 0) + (counts.skipped ?? 0));
        const processed = totalWork - (counts.ready ?? 0);
        const pct = Math.round((processed / totalWork) * 100);
        summaryBar.state = "running";
        summaryBar.progress = pct;
        summaryBar.statusText = `${pct}% · 已处理 ${formatCount(processed)} / ${formatCount(totalWork)} 个文件`;
        const items = [
          { tone: "success", label: doneLabel?.(values) ?? "已完成", value: formatCount(counts.done ?? 0) },
          { tone: "neutral", label: "待处理", value: formatCount(counts.ready ?? 0) },
        ];
        if (counts.skipped) items.push({ tone: "warning", label: "跳过", value: formatCount(counts.skipped) });
        if (counts.failed) items.push({ tone: "danger", label: "失败", value: formatCount(counts.failed) });
        summaryBar.items = items;
        return;
      }

      summaryBar.state = page.phase === "finished" && !counts.failed ? "done" : "idle";
      summaryBar.progress = page.phase === "finished" ? 100 : null;
      summaryBar.statusText = PHASES[page.phase] ?? "";
      const items = [];
      if (counts.done) items.push({ tone: "success", label: doneLabel?.(values) ?? "已完成", value: formatCount(counts.done) });
      if (counts.skipped) items.push({ tone: "warning", label: "跳过", value: formatCount(counts.skipped) });
      if (counts.failed) items.push({ tone: "danger", label: "失败", value: formatCount(counts.failed) });
      if (counts.cancelled) items.push({ tone: "neutral", label: "已取消", value: formatCount(counts.cancelled) });
      summaryBar.items = items;
    }

    function paint() {
      if (!connected()) return;
      const unavailable = !ipc.isDesktop();
      const locked = busy();
      const validationError = validate?.(values) ?? "";
      const activeError = error || validationError || page?.error || "";

      for (const control of editable) {
        if ("disabled" in control) control.disabled = locked;
        else control.toggleAttribute("disabled", locked);
      }
      for (const picker of pickers) {
        picker.disabled = locked || selecting || unavailable;
      }
      updateForm(values, { locked, unavailable, validationError });

      const counts = page?.counts ?? {};
      const readyCount = counts.ready ?? 0;
      const canShowPreviewArea = Boolean(canPreview(values) || page?.total || locked);

      get("empty-wrap").hidden = canShowPreviewArea;
      get("preview-head").hidden = !canShowPreviewArea;
      get("table-wrap").hidden = !canShowPreviewArea;
      emptyPickBtn.disabled = locked || selecting || unavailable;

      rescanButton.disabled = locked || selecting || unavailable || !canPreview(values) || Boolean(validationError);

      // Sync filter chips cleanly without tearing down focus unnecessarily
      const chips = buildFilterChipItems(page);
      const nextFilterKey = JSON.stringify({ chips, filter, locked });
      if (filterKey !== nextFilterKey) {
        filterKey = nextFilterKey;
        filterGroup.disabled = locked;
        filterGroup.items = chips;
        filterGroup.value = filter;
      }
      filterGroup.hidden = chips.length === 0;

      syncSummaryBar(locked, counts);

      // Action bar status text & primary button
      const statusIcon = get("status-icon");
      const loader = get("running-loader");
      loader.hidden = !locked;
      statusIcon.hidden = locked;

      let statusText = "";
      let iconClass = "ri-information-line gs-muted";
      if (unavailable) {
        statusText = "请在桌面应用中使用辅助工具。";
      } else if (activeError) {
        statusText = activeError;
        iconClass = "ri-error-warning-line gs-tone-danger";
      } else if (locked) {
        statusText = page?.phase === "preparing"
          ? `正在准备预览${page.examined ? ` · 已检查 ${formatCount(page.examined)} 项` : "…"}`
          : "切换页面不会中断，任务在后台继续";
      } else if (dirty && canPreview(values)) {
        statusText = "规则已更改，正在更新预览…";
        iconClass = "ri-time-line gs-tone-info";
      } else if (page?.phase === "ready") {
        const parts = [`预览就绪 · 将处理 ${formatCount(readyCount)} 个`];
        if (counts.failed) parts.push(`${formatCount(counts.failed)} 个冲突项会跳过`);
        if (counts.skipped) parts.push(`${formatCount(counts.skipped)} 个${tool === "rename" ? "不变" : "跳过"}`);
        statusText = parts.join("，");
        iconClass = counts.failed ? "ri-error-warning-line gs-tone-warning" : "ri-checkbox-circle-line gs-tone-success";
      } else if (page && ["finished", "cancelled", "failed"].includes(page.phase)) {
        const parts = [PHASES[page.phase]];
        if (counts.done) parts.push(`完成 ${formatCount(counts.done)}`);
        if (counts.skipped) parts.push(`跳过 ${formatCount(counts.skipped)}`);
        if (counts.failed) parts.push(`失败 ${formatCount(counts.failed)}`);
        if (counts.cancelled) parts.push(`取消 ${formatCount(counts.cancelled)}`);
        statusText = parts.join(" · ");
        iconClass = page.phase === "finished" && !counts.failed
          ? "ri-checkbox-circle-line gs-tone-success"
          : "ri-information-line gs-tone-warning";
      } else {
        statusText = emptyState.actionHint || "选择范围后将自动生成预览";
      }
      statusIcon.className = iconClass;
      if (get("status").textContent !== statusText) get("status").textContent = statusText;

      get("action-label").textContent = actionLabel(values, readyCount);
      executeButton.hidden = locked && Boolean(id);
      executeButton.disabled = unavailable || locked || selecting || dirty || Boolean(activeError) || page?.phase !== "ready" || !readyCount;

      cancelButton.hidden = !locked || !id || pending;
      cancelButton.disabled = cancelPending || Boolean(page?.cancelling);
      get("cancel-label").textContent = cancelButton.disabled ? "正在停止…" : "停止后续文件";

      // Table & pagination
      const visible = page?.visible ?? 0;
      const hasRows = Boolean(page?.total);
      get("pages").hidden = !hasRows;
      get("range").textContent = visible
        ? `显示 ${formatCount(offset + 1)}–${formatCount(Math.min(offset + PAGE_SIZE, visible))} / ${formatCount(visible)}`
        : "0 项";
      get("prev").disabled = offset === 0 || pending;
      get("next").disabled = offset + PAGE_SIZE >= visible || pending;

      const nextRows = (page?.rows ?? []).map((row, idx) => ({
        id: `${offset + idx}:${row.source ?? ""}`,
        ...row,
        tone: row.status === "failed"
          ? "danger"
          : (row.status === "skipped" && tool === "rename") || row.status === "cancelled"
            ? "muted"
            : "",
      }));
      const nextRowsKey = JSON.stringify({ phase: page?.phase, rows: page?.rows ?? [] });
      if (rowsKey !== nextRowsKey) {
        rowsKey = nextRowsKey;
        table.rows = nextRows;
      }

      clearTimeout(pollTimer);
      if (!pending && page && ["preparing", "running"].includes(page.phase)) {
        pollTimer = setTimeout(loadPage, 325);
      }
    }

    function markDirty(schedule, { immediate = false } = {}) {
      dirty = true;
      error = "";
      paint();
      previewScheduler.cancel();
      if (!schedule || busy() || !canPreview(values)) return;
      if (immediate) {
        previewScheduler.flush(true);
      } else {
        previewScheduler.schedule(false);
      }
    }

    async function handlePick(key) {
      if (selecting || busy()) return;
      selecting = true;
      paint();
      let picked = false;
      try {
        const isFiles = key === "paths";
        const paths = await pickToolPaths({ directory: !isFiles, multiple: isFiles });
        if (paths.length && connected()) {
          values[key] = isFiles ? [...new Set([...(values[key] ?? []), ...paths])] : paths[0];
          const fieldEl = editable.find((item) => item.dataset.field === key);
          if (fieldEl && !isFiles) fieldEl.value = paths[0];
          picked = true;
        }
      } catch (reason) {
        error = String(reason);
      } finally {
        selecting = false;
        if (picked && connected()) {
          markDirty(true, { immediate: true });
        } else {
          refresh?.();
        }
      }
    }

    async function handleCancel() {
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
    }

    for (const control of editable) {
      const key = control.dataset.field;
      const onChange = () => {
        const nextVal = controlValue(control);
        if (values[key] === nextVal) return;
        values[key] = nextVal;
        markDirty(true);
      };
      control.addEventListener("input", onChange, { signal });
      control.addEventListener("change", onChange, { signal });
    }

    for (const picker of pickers) {
      const key = picker.dataset.pick;
      const isPathField = picker.tagName === "UI-PATH-FIELD";
      if (isPathField) {
        picker.addEventListener("request-pick", () => void handlePick(key), { signal });
        picker.addEventListener("clear", () => {
          if (busy()) return;
          values[key] = key === "paths" ? [] : "";
          helperContext.clearScope();
        }, { signal });
        picker.addEventListener("path-drop", (event) => {
          const dropped = event.detail?.paths ?? [];
          if (!dropped.length) return;
          if (typeof onDropScope === "function") {
            onDropScope(key, dropped, values, helperContext);
          } else {
            helperContext.applyPaths(key, dropped);
          }
        }, { signal });
      } else {
        picker.addEventListener("click", () => void handlePick(key), { signal });
      }
    }

    emptyPickBtn.addEventListener("click", () => {
      void handlePick(emptyState.pickKey);
    }, { signal });

    emptyStateEl.addEventListener("path-drop", (event) => {
      const dropped = event.detail?.paths ?? [];
      if (!dropped.length) return;
      if (typeof onDropScope === "function") {
        onDropScope(emptyState.pickKey, dropped, values, helperContext);
      } else {
        helperContext.applyPaths(emptyState.pickKey, dropped);
      }
    }, { signal });

    rescanButton.addEventListener("click", () => {
      previewScheduler.flush(true);
    }, { signal });

    executeButton.addEventListener("click", () => {
      if (!executeButton.disabled && !busy() && !dirty && page?.phase === "ready") {
        void request("file_toolbox_execute", { tool, id });
      }
    }, { signal });

    cancelButton.addEventListener("click", () => void handleCancel(), { signal });

    filterGroup.addEventListener("change", (event) => {
      const next = event.detail?.value ?? filterGroup.value ?? "";
      if (filter === next) return;
      filter = next;
      offset = 0;
      void loadPage();
    }, { signal });

    get("prev").addEventListener("click", () => {
      offset = Math.max(0, offset - PAGE_SIZE);
      void loadPage();
    }, { signal });

    get("next").addEventListener("click", () => {
      if (offset + PAGE_SIZE < (page?.visible ?? 0)) {
        offset += PAGE_SIZE;
        void loadPage();
      }
    }, { signal });

    const disposeDrop = retainToolboxDropBridge();
    const disposeShortcuts = bindWorkbenchShortcuts(container, {
      onPrimary: () => {
        if (!executeButton.disabled && !executeButton.hidden) {
          executeButton.click();
          return true;
        }
        return false;
      },
      onCancel: () => void handleCancel(),
      isRunning: () => busy() && Boolean(id),
    });

    refresh = paint;
    paint();
    if (id && !pending) void loadPage();

    return () => {
      cleanups.abort();
      disposeDrop();
      disposeShortcuts();
      clearTimeout(pollTimer);
      previewScheduler.cancel();
      if (refresh === paint) refresh = null;
    };
  }

  return mount;
}

export function integer(value, label, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (String(value ?? "").trim() === "" || !Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${label}须为 ${minimum} 到 ${maximum} 之间的整数。`);
  }
  return parsed;
}
