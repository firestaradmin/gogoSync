/**
 * home-cards.js — 主页卡片键控复用池与最小化 DOM 顺序协调（G-05）
 * 纯 DOM 协调逻辑（无浏览器全局组件依赖，便于 Node 单元测试）。
 */

/**
 * 键控卡片复用池：按项目 ID 复用已创建的 DOM 节点，避免搜索或状态推送时
 * 全量销毁重建卡片及其内部 Web Components / MutationObserver。
 */
export function createKeyedCardPool({ create, update }) {
  const entries = new Map();

  function acquire(id, data) {
    let entry = entries.get(id);
    if (!entry) {
      entry = create(data);
      entries.set(id, entry);
    }
    update(entry, data);
    return entry;
  }

  function prune(validIds) {
    for (const [id, entry] of entries.entries()) {
      if (!validIds.has(id)) {
        entry.card?.remove?.();
        entries.delete(id);
      }
    }
  }

  function clear() {
    for (const entry of entries.values()) {
      entry.card?.remove?.();
    }
    entries.clear();
  }

  return {
    acquire,
    prune,
    clear,
    get: (id) => entries.get(id),
    get size() { return entries.size; },
  };
}

/**
 * 最小化协调容器子节点顺序：
 * 仅在节点实际位置不同时调用 insertBefore，保留已有卡片 DOM 实例与焦点，
 * 并仅移除不再属于该分组的陈旧节点。
 */
export function reconcileSectionChildren(sectionEl, desiredNodes) {
  if (!sectionEl) return;
  const desiredSet = new Set(desiredNodes);
  for (let i = sectionEl.children.length - 1; i >= 0; i -= 1) {
    const child = sectionEl.children[i];
    if (!desiredSet.has(child)) {
      if (typeof child.remove === "function") child.remove();
      else if (typeof sectionEl.removeChild === "function") sectionEl.removeChild(child);
    }
  }
  for (let i = 0; i < desiredNodes.length; i += 1) {
    const desired = desiredNodes[i];
    const current = sectionEl.children[i];
    if (current !== desired) {
      sectionEl.insertBefore(desired, current ?? null);
    }
  }
}
