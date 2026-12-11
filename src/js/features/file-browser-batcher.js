/**
 * file-browser-batcher.js — 文件浏览器大目录分批增量渲染与全量选择控制器（G-07 / P1-2）
 * 纯数据与 DOM 协调逻辑（无浏览器全局组件依赖，便于 Node 单元测试）。
 */

export const DEFAULT_ENTRY_BATCH_SIZE = 200;

/**
 * 大目录分批增量渲染控制器：
 * - 首次仅挂载首批 batchSize 条目，滚动到底部或点击「加载更多」时追加后续批次，不破坏已挂载节点；
 * - 提供 getItems() 与 ensureIndexRendered(index)，供全选、范围选择与 F2 跨批重命名使用。
 */
export function createFileEntryBatcher({
  entriesEl,
  renderRow,
  createHeader,
  onBatchChange,
  batchSize = DEFAULT_ENTRY_BATCH_SIZE,
} = {}) {
  let ordered = [];
  let renderedCount = 0;
  const pageLimit = Math.max(1, Number(batchSize) || DEFAULT_ENTRY_BATCH_SIZE);

  function notify() {
    onBatchChange?.({
      rendered: renderedCount,
      total: ordered.length,
      hasMore: renderedCount < ordered.length,
    });
  }

  function appendNextBatch(count = pageLimit) {
    if (renderedCount >= ordered.length) {
      notify();
      return 0;
    }
    const end = Math.min(ordered.length, renderedCount + Math.max(1, count));
    const fragment = document.createDocumentFragment();
    for (let i = renderedCount; i < end; i += 1) {
      fragment.append(renderRow(ordered[i]));
    }
    entriesEl.append(fragment);
    const added = end - renderedCount;
    renderedCount = end;
    notify();
    return added;
  }

  function ensureIndexRendered(index) {
    if (!Number.isInteger(index) || index < 0 || index >= ordered.length) return false;
    if (index < renderedCount) return true;
    const needed = index - renderedCount + 1;
    const batches = Math.ceil(needed / pageLimit);
    appendNextBatch(batches * pageLimit);
    return index < renderedCount;
  }

  function reset(nextItems, viewMode) {
    ordered = Array.isArray(nextItems) ? nextItems : [];
    renderedCount = 0;
    const header = viewMode === "details" && ordered.length && typeof createHeader === "function"
      ? createHeader()
      : null;
    if (header) entriesEl.replaceChildren(header);
    else entriesEl.replaceChildren();
    appendNextBatch(pageLimit);
  }

  function loadAll() {
    if (renderedCount >= ordered.length) return 0;
    return appendNextBatch(ordered.length - renderedCount);
  }

  function clear() {
    ordered = [];
    renderedCount = 0;
    entriesEl.replaceChildren();
    notify();
  }

  return {
    reset,
    appendNextBatch,
    ensureIndexRendered,
    loadAll,
    clear,
    hasMore: () => renderedCount < ordered.length,
    getItems: () => ordered,
    getRenderedCount: () => renderedCount,
    getTotalCount: () => ordered.length,
  };
}

/**
 * 基于完整有序目录列表的文件选择状态（P1-2）：
 * - 全选 / 范围选 / 路径构建均基于完整列表而非仅限已挂载 DOM；
 * - 滚动加载新批次行或切视图/排序后，通过 syncMountedRows() 同步可见行 aria-pressed 与选中计数。
 */
export function createFileSelectionState({
  getEntries = () => [],
  getPath = () => [],
} = {}) {
  const names = new Set();
  let anchor;

  function selectAll() {
    for (const item of getEntries()) {
      if (item?.name) names.add(item.name);
    }
    return names.size;
  }

  function selectEntry(name, { shiftKey = false, additive = false } = {}) {
    if (shiftKey && anchor) {
      const ordered = getEntries().map((item) => item.name);
      const start = ordered.indexOf(anchor);
      const end = ordered.indexOf(name);
      if (!additive) names.clear();
      const from = start < 0 ? end : Math.min(start, end);
      const to = start < 0 ? end + 1 : Math.max(start, end) + 1;
      for (const item of ordered.slice(from, to)) names.add(item);
    } else {
      if (!additive) names.clear();
      if (names.has(name)) names.delete(name);
      else names.add(name);
      anchor = name;
    }
    return names.size;
  }

  function reset() {
    names.clear();
    anchor = undefined;
  }

  function pruneToEntries() {
    const valid = new Set(getEntries().map((item) => item.name));
    for (const name of names) {
      if (!valid.has(name)) names.delete(name);
    }
    if (anchor && !valid.has(anchor)) anchor = undefined;
  }

  function paths() {
    const base = getPath();
    return [...names].map((name) => [...base, name]);
  }

  function syncMountedRows(rowEls, countEl) {
    for (const row of rowEls) {
      row.setAttribute("aria-pressed", String(names.has(row.dataset.entry)));
    }
    if (countEl) {
      countEl.textContent = names.size ? `已选 ${names.size} 项` : "";
    }
  }

  return {
    names,
    selectAll,
    selectEntry,
    reset,
    pruneToEntries,
    paths,
    syncMountedRows,
    get size() { return names.size; },
    get singleName() { return names.size === 1 ? [...names][0] : null; },
  };
}
