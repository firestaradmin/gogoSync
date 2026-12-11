/**
 * file-browser-batcher.js — 文件浏览器大目录分批增量渲染控制器（G-07）
 * 纯 DOM 批处理逻辑（无浏览器全局组件依赖，便于 Node 单元测试）。
 */

export const DEFAULT_ENTRY_BATCH_SIZE = 200;

/**
 * 大目录分批增量渲染控制器：
 * 首次仅挂载首批 batchSize 条目，滚动到底部或点击“加载更多”时追加后续批次，
 * 不破坏已挂载节点，避免千级以上目录一次性挂载全部 DOM 造成卡顿。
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
    loadAll,
    clear,
    hasMore: () => renderedCount < ordered.length,
    getRenderedCount: () => renderedCount,
    getTotalCount: () => ordered.length,
  };
}
