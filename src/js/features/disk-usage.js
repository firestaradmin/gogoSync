import { navigate } from "../core/router.js";
import {
  createInspectionRunner,
  desktop,
  element,
  field,
  formatBytes,
  formatCount,
  invoke,
  percentage,
} from "./file-inspection-ui.js";
import { retainToolboxDropBridge } from "./toolbox-drop.js";
import { formatRelativeTime, recordToolboxTask } from "./toolbox-history.js";
import {
  buildDiskBreadcrumbItems,
  createBadgeNode,
  setTitlebarActions,
  splitPathParts,
} from "./toolbox-workbench.js";

const TOP_BUCKETS = 5;

const markup = `
  <section class="gs-disk-page" data-workbench="disk-usage" aria-label="磁盘占用">
    <ui-summary-bar data-progress hidden>
      <ui-button slot="actions" size="sm" data-cancel>
        <i slot="icon" class="ri-stop-circle-line" aria-hidden="true"></i>停止扫描
      </ui-button>
    </ui-summary-bar>

    <div data-empty-wrap>
      <ui-panel variant="flat">
        <ui-empty-state
          data-empty-state
          icon="ri-pie-chart-2-line"
          heading="看看空间都去哪了"
          desc="选择一个文件夹，按大小逐层查看子目录占用分布"
          drop-hint="可直接拖入一个文件夹"
          droppable
        >
          <ui-button slot="actions" variant="primary" size="sm" data-empty-choose>
            <i slot="icon" class="ri-folder-open-line" aria-hidden="true"></i>选择目录
          </ui-button>
        </ui-empty-state>
      </ui-panel>
    </div>

    <div class="gs-disk-page" data-result hidden>
      <div class="gs-disk-bar-top">
        <ui-breadcrumb data-breadcrumb max="5" aria-label="目录路径"></ui-breadcrumb>
        <button type="button" class="gs-disk-errors-trigger" data-errors-trigger hidden aria-expanded="false">
          <ui-status-badge data-errors-badge tone="warning" size="sm" icon="ri-error-warning-line"></ui-status-badge>
        </button>
        <span class="gs-muted gs-xs" data-scan-time></span>
      </div>

      <ui-panel variant="flat" data-errors-panel heading="读取失败明细" hidden>
        <ul class="gs-disk-errors-list" data-error-list></ul>
      </ui-panel>

      <ui-panel variant="flat">
        <div class="gs-tool__section">
          <div class="gs-disk-stats">
            <ui-stat data-stat-total label="当前文件夹" value="—"></ui-stat>
            <ui-stat data-stat-dirs label="文件夹" value="—"></ui-stat>
            <ui-stat data-stat-files label="文件" value="—"></ui-stat>
            <ui-stat data-stat-largest label="最大子目录" value="—"></ui-stat>
          </div>
          <div class="gs-disk-chart-wrap" data-chart-wrap>
            <div class="gs-disk-hover-tip" data-hover-tip aria-live="polite"></div>
            <div class="gs-diskbar" data-chart role="group" aria-label="当前目录的空间分布"></div>
            <div class="gs-disk-legend" data-legend role="group" aria-label="空间分布图例"></div>
          </div>
          <p class="gs-muted gs-sm" data-empty-note hidden></p>
        </div>
      </ui-panel>

      <ui-panel variant="flat" heading="本层明细" class="gs-disk-table">
        <ui-button slot="heading-actions" variant="ghost" size="sm" data-toggle-other hidden>收起其他子目录</ui-button>
        <ui-data-table data-rows selectable empty-text="本层没有可列出的文件或子目录" aria-label="本层目录与文件占用明细"></ui-data-table>
        <div class="gs-tool__table-foot" data-pages hidden>
          <span data-range></span>
          <div class="gs-tool__pager">
            <ui-icon-button data-prev size="sm" title="上一页" aria-label="上一页"><i class="ri-arrow-left-s-line" aria-hidden="true"></i></ui-icon-button>
            <ui-icon-button data-next size="sm" title="下一页" aria-label="下一页"><i class="ri-arrow-right-s-line" aria-hidden="true"></i></ui-icon-button>
          </div>
        </div>
      </ui-panel>

      <p class="gs-muted gs-xs" data-status role="status">
        <i class="ri-information-line" aria-hidden="true"></i>
        按普通文件的逻辑大小统计，子目录含其下各层；跳过符号链接、重解析点与特殊文件。
      </p>
    </div>

    <p class="gs-muted gs-sm" data-error-status role="alert" hidden></p>
  </section>
`;

function colorClassFor(colorKey) {
  if (colorKey === "files") return "gs-disk-cfiles";
  if (colorKey === "other") return "gs-disk-cother";
  const idx = Number(colorKey);
  if (Number.isInteger(idx) && idx >= 0 && idx < TOP_BUCKETS) return `gs-disk-c${idx}`;
  return "gs-disk-cother";
}

export function loadDiskUsage(container) {
  container.innerHTML = markup;
  const root = container.querySelector('[data-workbench="disk-usage"]');
  const get = (name) => field(root, name);

  // Titlebar actions
  const refreshBtn = document.createElement("ui-button");
  refreshBtn.setAttribute("variant", "ghost");
  refreshBtn.setAttribute("size", "sm");
  refreshBtn.dataset.refresh = "";
  const refreshIcon = element("i", null, "ri-refresh-line");
  refreshIcon.slot = "icon";
  refreshIcon.setAttribute("aria-hidden", "true");
  refreshBtn.append(refreshIcon, document.createTextNode("重新扫描"));

  const chooseBtn = document.createElement("ui-button");
  chooseBtn.setAttribute("variant", "primary");
  chooseBtn.setAttribute("size", "sm");
  chooseBtn.dataset.choose = "";
  const chooseIcon = element("i", null, "ri-folder-open-line");
  chooseIcon.slot = "icon";
  chooseIcon.setAttribute("aria-hidden", "true");
  chooseBtn.append(chooseIcon, document.createTextNode("选择目录"));

  const breadcrumb = get("breadcrumb");
  const chart = get("chart");
  const legend = get("legend");
  const hoverTip = get("hover-tip");
  const table = get("rows");
  const errorsTrigger = get("errors-trigger");
  const errorsPanel = get("errors-panel");
  const toggleOtherBtn = get("toggle-other");
  const errorStatus = get("error-status");

  const supported = Boolean(desktop());
  let rootPath = "";
  let scannedAt = 0;
  let page = null;
  let trail = []; // [{ directoryId, name, label, offset }]
  let reading = false;
  let choosing = false;
  let hoveredBucket = null;
  let selectedBucket = null;
  let otherExpanded = false;
  let disposeDrop = null;
  let keydownHandler = null;

  const runner = createInspectionRunner({
    summaryBar: get("progress"),
    cancelButton: get("cancel"),
    formatProgress({ files, directories, bytes, errors, finishing }) {
      if (finishing || !(files || directories || errors)) return {};
      const items = [
        { tone: "info", label: "子目录", value: formatCount(directories) },
        { tone: "neutral", label: "文件", value: formatCount(files) },
        { tone: "success", label: "累计大小", value: formatBytes(bytes) },
      ];
      if (errors) items.push({ tone: "warning", label: "读取失败", value: formatCount(errors) });
      return {
        statusText: `正在扫描 · 已统计 ${formatBytes(bytes)}`,
        items,
      };
    },
    onBusyChange() {
      setControls();
    },
  });

  table.columns = [
    {
      key: "name",
      label: "名称",
      width: "minmax(0, 1.4fr)",
      render: (_val, row) => {
        const wrap = element("span", null, "gs-disk-cell-name");
        const sw = element("span", null, `gs-disk-swatch ${colorClassFor(row.color)}`);
        sw.setAttribute("aria-hidden", "true");
        const glyph = element("i", null, row.icon);
        glyph.setAttribute("aria-hidden", "true");
        const label = element("b", row.label);
        label.title = row.label;
        wrap.append(sw, glyph, label);
        if (row.errorCount) {
          wrap.append(createBadgeNode({ tone: "warning", size: "sm", label: `${formatCount(row.errorCount)} 项读取失败` }));
        }
        return wrap;
      },
    },
    {
      key: "bar",
      label: "占比",
      width: "110px",
      render: (_val, row) => {
        const track = element("span", null, "gs-disk-cell-bar");
        const fill = element("span", null, colorClassFor(row.color));
        const pct = page?.usage?.bytes ? Math.min(100, Math.max(row.bytes > 0 ? 1 : 0, (row.bytes / page.usage.bytes) * 100)) : 0;
        fill.style.width = `${pct}%`;
        track.appendChild(fill);
        return track;
      },
    },
    {
      key: "bytes",
      label: "大小",
      width: "88px",
      align: "end",
      render: (bytes) => formatBytes(bytes),
    },
    {
      key: "pct",
      label: "",
      width: "68px",
      align: "end",
      render: (_val, row) => {
        const wrap = element("span", null, "gs-disk-cell-pct");
        wrap.append(document.createTextNode(percentage(row.bytes, page?.usage?.bytes ?? 0)));
        if (row.kind === "dir") {
          const arrow = element("i", null, "ri-arrow-right-s-line");
          arrow.setAttribute("aria-hidden", "true");
          wrap.append(arrow);
        } else if (row.kind === "other-group") {
          const arrow = element("i", null, "ri-arrow-down-s-line");
          arrow.setAttribute("aria-hidden", "true");
          wrap.append(arrow);
        }
        return wrap;
      },
    },
  ];

  function locked() {
    return !supported || runner.busy || choosing || reading;
  }

  function showError(msg) {
    errorStatus.textContent = msg || "";
    errorStatus.hidden = !msg;
  }

  function setControls() {
    const disabled = locked();
    chooseBtn.disabled = disabled;
    get("empty-choose").disabled = disabled;
    refreshBtn.disabled = disabled || !rootPath;
    toggleOtherBtn.disabled = disabled;
    get("prev").disabled = disabled || page?.previousOffset == null;
    get("next").disabled = disabled || page?.nextOffset == null;
  }

  async function chooseDirectory() {
    if (locked()) return;
    let path;
    choosing = true;
    setControls();
    try {
      path = await invoke("plugin:dialog|open", { options: { directory: true, multiple: false } });
    } catch (error) {
      if (!runner.disposed) showError(String(error));
    } finally {
      choosing = false;
      if (!runner.disposed) setControls();
    }
    if (path && !runner.disposed) {
      await scan(Array.isArray(path) ? path[0] : path);
    }
  }

  async function scan(path) {
    if (locked() || !path) return;
    showError("");
    try {
      const result = await runner.run("inspect_disk_scan", { path }, "正在打开目录…");
      if (runner.disposed) return;
      rootPath = path;
      scannedAt = Date.now();
      refreshBtn.title = path;
      trail = [{
        directoryId: result.directoryId,
        name: splitPathParts(result.path).name || result.path,
        label: result.path,
        offset: 0,
      }];
      otherExpanded = false;
      errorsPanel.hidden = true;
      errorsTrigger.setAttribute("aria-expanded", "false");
      showPage(result);

      recordToolboxTask({
        tool: "disk-usage",
        route: "disk-usage",
        title: `磁盘占用 · ${splitPathParts(result.path).name || result.path}`,
        detail: `${formatCount(result.usage.directories)} 个目录 · ${formatCount(result.usage.files)} 个文件 · 共 ${formatBytes(result.usage.bytes)}`,
        summary: result.path,
        badges: [
          { tone: "info", label: formatBytes(result.usage.bytes) },
          ...(result.usage.errors ? [{ tone: "warning", label: `${formatCount(result.usage.errors)} 项未读` }] : []),
        ],
      }, {
        toastType: result.usage.errors ? "warning" : "success",
        toastTitle: "磁盘占用扫描完成",
        toastContent: `${result.path} 共 ${formatBytes(result.usage.bytes)}`,
        onView: () => navigate("toolbox"),
      });
    } catch (error) {
      if (!runner.disposed) {
        const note = page ? "（当前仍显示上次扫描结果）" : "";
        showError(`${String(error)}${note}`);
      }
    }
  }

  async function load(directoryId, offset, onLoaded) {
    if (locked() || !page) return;
    reading = true;
    setControls();
    showError("");
    try {
      const result = await invoke("inspect_disk_page", { scanId: page.scanId, directoryId, offset });
      if (runner.disposed) return;
      reading = false;
      onLoaded(result);
    } catch (error) {
      if (!runner.disposed) showError(String(error));
    } finally {
      reading = false;
      if (!runner.disposed) setControls();
    }
  }

  function drillInto(child) {
    if (trail.length) trail[trail.length - 1].offset = page.offset;
    void load(child.id, 0, (result) => {
      trail.push({
        directoryId: child.id,
        name: child.name,
        label: child.name,
        offset: 0,
      });
      otherExpanded = false;
      showPage(result);
    });
  }

  function navigateTrailTo(index) {
    if (index < 0 || index >= trail.length - 1) return;
    const target = trail[index];
    void load(target.directoryId, target.offset ?? 0, (result) => {
      trail = trail.slice(0, index + 1);
      otherExpanded = (target.offset ?? 0) > 0;
      showPage(result);
    });
  }

  function computeBuckets(current) {
    const topChildren = current.chart.slice(0, TOP_BUCKETS);
    const items = topChildren.map((child, idx) => ({
      key: String(child.id),
      color: idx,
      label: child.name,
      bytes: child.usage.bytes,
      child,
      kind: "dir",
    }));
    const topBytes = items.reduce((sum, item) => sum + item.bytes, 0);
    if (current.directFiles) {
      items.push({
        key: "files",
        color: "files",
        label: `本层文件（${formatCount(current.directFiles)} 个）`,
        shortLabel: "本层文件",
        bytes: current.directBytes,
        kind: "files",
      });
    }
    const otherCount = Math.max(0, current.childCount - topChildren.length);
    const otherBytes = Math.max(0, current.usage.bytes - topBytes - current.directBytes);
    if (otherCount > 0) {
      items.push({
        key: "other",
        color: "other",
        label: `其他 ${formatCount(otherCount)} 个子目录`,
        bytes: otherBytes,
        otherCount,
        kind: "other",
      });
    }
    return items;
  }

  function updateHighlight() {
    const active = hoveredBucket ?? selectedBucket;
    const items = page ? computeBuckets(page) : [];
    const activeItem = items.find((i) => i.key === active);
    if (activeItem && page?.usage?.bytes) {
      hoverTip.replaceChildren();
      const b = element("b", activeItem.label);
      const sep1 = document.createTextNode(` · ${formatBytes(activeItem.bytes)} · ${percentage(activeItem.bytes, page.usage.bytes)}`);
      hoverTip.append(b, sep1);
      if (activeItem.kind === "dir") {
        const hint = element("span", " · 点击进入", "gs-muted");
        hoverTip.append(hint);
      } else if (activeItem.kind === "other") {
        const hint = element("span", otherExpanded ? " · 已展开" : " · 点击展开", "gs-muted");
        hoverTip.append(hint);
      }
    } else if (items.length) {
      hoverTip.textContent = "悬停色条或明细行可联动高亮，点击子目录逐层下钻（Backspace 返回上一级）";
    } else {
      hoverTip.textContent = "";
    }

    for (const seg of chart.querySelectorAll("[data-bucket]")) {
      seg.classList.toggle("is-hl", seg.dataset.bucket === active);
    }
    for (const item of legend.querySelectorAll("[data-bucket]")) {
      item.classList.toggle("is-hl", item.dataset.bucket === active);
    }
    for (const rowEl of table.querySelectorAll(".ui-data-table__row")) {
      const rowBucket = rowEl.dataset.rowId?.split(":")[0] ?? "";
      rowEl.classList.toggle("is-disk-hl", Boolean(active) && rowBucket === active);
    }
  }

  function drawDistribution() {
    const items = computeBuckets(page);
    const total = page.usage.bytes;
    get("chart-wrap").hidden = !total;
    const emptyNote = get("empty-note");
    emptyNote.hidden = Boolean(total);
    emptyNote.textContent = page.usage.files ? "已统计文件的逻辑大小为 0 B。" : "此目录下没有统计到普通文件。";

    chart.replaceChildren(
      ...items.filter((item) => item.bytes > 0).map((item) => {
        const seg = element("button", null, `gs-diskbar__seg ${colorClassFor(item.color)}`);
        seg.type = "button";
        seg.dataset.bucket = item.key;
        seg.style.flexGrow = String(item.bytes);
        seg.title = `${item.label} · ${formatBytes(item.bytes)} · ${percentage(item.bytes, total)}`;
        seg.setAttribute("aria-label", seg.title);
        seg.addEventListener("pointerenter", () => { hoveredBucket = item.key; updateHighlight(); });
        seg.addEventListener("pointerleave", () => { hoveredBucket = null; updateHighlight(); });
        seg.addEventListener("focus", () => { hoveredBucket = item.key; updateHighlight(); });
        seg.addEventListener("blur", () => { hoveredBucket = null; updateHighlight(); });
        seg.addEventListener("click", () => handleBucketClick(item));
        return seg;
      }),
    );

    legend.replaceChildren(
      ...items.map((item) => {
        const btn = element("button", null, "gs-disk-legend__item");
        btn.type = "button";
        btn.dataset.bucket = item.key;
        const sw = element("i", null, `gs-disk-swatch ${colorClassFor(item.color)}`);
        sw.setAttribute("aria-hidden", "true");
        btn.append(sw, document.createTextNode(`${item.shortLabel || item.label} ${formatBytes(item.bytes)}`));
        btn.addEventListener("pointerenter", () => { hoveredBucket = item.key; updateHighlight(); });
        btn.addEventListener("pointerleave", () => { hoveredBucket = null; updateHighlight(); });
        btn.addEventListener("click", () => handleBucketClick(item));
        return btn;
      }),
    );
  }

  function handleBucketClick(item) {
    selectedBucket = item.key;
    if (item.kind === "dir" && item.child) {
      drillInto(item.child);
      return;
    }
    if (item.kind === "other") {
      otherExpanded = !otherExpanded;
      drawRows();
      updateHighlight();
      return;
    }
    updateHighlight();
  }

  function drawRows() {
    const topIds = new Set(page.chart.slice(0, TOP_BUCKETS).map((c) => c.id));
    const otherCount = Math.max(0, page.childCount - Math.min(TOP_BUCKETS, page.chart.length));
    const showCollapsedOther = otherCount > 0 && !otherExpanded && page.offset === 0;
    toggleOtherBtn.hidden = !(otherCount > 0 && otherExpanded);

    const rows = [];
    const visibleChildren = showCollapsedOther ? page.children.slice(0, TOP_BUCKETS) : page.children;

    for (const child of visibleChildren) {
      const inTop = topIds.has(child.id);
      const bucket = inTop ? String(child.id) : "other";
      rows.push({
        id: `${bucket}:dir:${child.id}`,
        bucket,
        kind: "dir",
        child,
        label: child.name,
        bytes: child.usage.bytes,
        errorCount: child.usage.errors || 0,
        color: inTop ? child.rank : "other",
        icon: "ri-folder-3-line",
      });
    }

    if (page.directFiles && page.offset === 0) {
      rows.push({
        id: "files:direct",
        bucket: "files",
        kind: "files",
        label: `本层文件（${formatCount(page.directFiles)} 个）`,
        bytes: page.directBytes,
        errorCount: 0,
        color: "files",
        icon: "ri-file-list-3-line",
      });
    }

    if (showCollapsedOther) {
      const topBytes = page.chart.slice(0, TOP_BUCKETS).reduce((s, c) => s + c.usage.bytes, 0);
      const otherBytes = Math.max(0, page.usage.bytes - topBytes - page.directBytes);
      rows.push({
        id: "other:group",
        bucket: "other",
        kind: "other-group",
        label: `其他 ${formatCount(otherCount)} 个子目录`,
        bytes: otherBytes,
        errorCount: 0,
        color: "other",
        icon: "ri-stack-line",
      });
    }

    table.rows = rows;

    // Bind hover highlight on rendered table rows
    for (const rowEl of table.querySelectorAll(".ui-data-table__row")) {
      const bucket = rowEl.dataset.rowId?.split(":")[0] ?? "";
      rowEl.addEventListener("pointerenter", () => { hoveredBucket = bucket; updateHighlight(); });
      rowEl.addEventListener("pointerleave", () => { hoveredBucket = null; updateHighlight(); });
    }

    const showPager = !showCollapsedOther && (page.previousOffset != null || page.nextOffset != null);
    get("pages").hidden = !showPager;
    if (showPager) {
      get("range").textContent = `子目录 ${formatCount(page.offset + 1)}–${formatCount(page.offset + page.children.length)} / ${formatCount(page.childCount)}`;
    }
    setControls();
  }

  function showPage(next) {
    page = next;
    hoveredBucket = null;
    selectedBucket = null;

    get("empty-wrap").hidden = true;
    get("result").hidden = false;

    breadcrumb.items = buildDiskBreadcrumbItems(trail);

    const { usage } = page;
    const totalStat = get("stat-total");
    totalStat.value = formatBytes(usage.bytes);
    totalStat.title = `${formatCount(usage.bytes)} 字节`;
    get("stat-dirs").value = formatCount(usage.directories);
    get("stat-files").value = formatCount(usage.files);
    const largest = page.chart[0];
    const largestStat = get("stat-largest");
    largestStat.value = largest ? largest.name : (page.directFiles ? "本层文件" : "—");
    largestStat.title = largest ? `${largest.name} (${formatBytes(largest.usage.bytes)})` : "";

    get("scan-time").textContent = scannedAt ? `扫描于 ${formatRelativeTime(scannedAt)}` : "";

    const issueCount = usage.errors || page.issues.length;
    errorsTrigger.hidden = !issueCount;
    if (issueCount) {
      get("errors-badge").label = `${formatCount(issueCount)} 项无法读取`;
      get("error-list").replaceChildren(
        ...page.issues.map(({ path, message }) => element("li", `${path} · ${message}`)),
      );
      if (!page.issues.length) {
        get("error-list").append(element("li", `共 ${formatCount(usage.errors)} 项权限受限或无法读取，结果为部分统计。`));
      }
    } else {
      errorsPanel.hidden = true;
    }

    drawDistribution();
    drawRows();
    updateHighlight();
  }

  refreshBtn.addEventListener("click", () => {
    if (rootPath) void scan(rootPath);
  });
  chooseBtn.addEventListener("click", chooseDirectory);
  get("empty-choose").addEventListener("click", chooseDirectory);

  get("empty-state").addEventListener("path-drop", (event) => {
    if (locked()) return;
    const dropped = event.detail?.paths ?? [];
    if (dropped.length) void scan(dropped[0]);
  });

  breadcrumb.addEventListener("select", (event) => {
    const idx = event.detail?.index;
    if (Number.isInteger(idx)) navigateTrailTo(idx);
  });

  errorsTrigger.addEventListener("click", () => {
    const nextOpen = errorsPanel.hidden;
    errorsPanel.hidden = !nextOpen;
    errorsTrigger.setAttribute("aria-expanded", String(nextOpen));
  });

  toggleOtherBtn.addEventListener("click", () => {
    if (page?.offset > 0) {
      void load(page.directoryId, 0, (result) => {
        otherExpanded = false;
        showPage(result);
      });
    } else {
      otherExpanded = false;
      drawRows();
      updateHighlight();
    }
  });

  table.addEventListener("row-select", (event) => {
    const row = event.detail?.row;
    if (!row || locked()) return;
    if (row.kind === "dir" && row.child) {
      drillInto(row.child);
    } else if (row.kind === "other-group") {
      otherExpanded = true;
      drawRows();
      updateHighlight();
    } else {
      selectedBucket = row.bucket;
      updateHighlight();
    }
  });

  get("prev").addEventListener("click", () => {
    if (page?.previousOffset != null) {
      void load(page.directoryId, page.previousOffset, (result) => {
        otherExpanded = true;
        showPage(result);
      });
    }
  });

  get("next").addEventListener("click", () => {
    if (page?.nextOffset != null) {
      void load(page.directoryId, page.nextOffset, (result) => {
        otherExpanded = true;
        showPage(result);
      });
    }
  });

  function activate() {
    setTitlebarActions([refreshBtn, chooseBtn]);
    disposeDrop?.();
    disposeDrop = retainToolboxDropBridge();
    if (keydownHandler) document.removeEventListener("keydown", keydownHandler);
    keydownHandler = (event) => {
      if (!root.isConnected || locked()) return;
      if (event.key !== "Backspace" || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, select, [contenteditable='true']")) return;
      if (trail.length > 1) {
        event.preventDefault();
        navigateTrailTo(trail.length - 2);
      }
    };
    document.addEventListener("keydown", keydownHandler);
  }

  function deactivate() {
    disposeDrop?.();
    disposeDrop = null;
    if (keydownHandler) {
      document.removeEventListener("keydown", keydownHandler);
      keydownHandler = null;
    }
  }

  setControls();
  if (!supported) showError("请在桌面应用中扫描目录。");
  activate();

  return {
    activate,
    deactivate,
    dispose() {
      deactivate();
      runner.dispose();
    },
  };
}
