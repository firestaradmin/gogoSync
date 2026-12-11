const VALID_HOME_TYPES = new Set(["all", "sync", "git"]);

const homeFilterState = {
  type: "all",
  tags: new Set(),
};

/**
 * 为「主页」保留上次选中的类型与标签筛选状态，且不污染「置顶项目」「同步项目」等独立视图。
 */
export function createHomeFilterController({ pinnedOnly = false, syncOnly = false } = {}) {
  const isHome = !pinnedOnly && !syncOnly;
  let activeType = syncOnly
    ? "sync"
    : isHome && VALID_HOME_TYPES.has(homeFilterState.type)
      ? homeFilterState.type
      : "all";
  const selectedTags = isHome ? homeFilterState.tags : new Set();
  if (isHome && activeType === "git") {
    selectedTags.clear();
  }

  return {
    isHome,
    getType: () => activeType,
    setType(next) {
      activeType = syncOnly
        ? "sync"
        : VALID_HOME_TYPES.has(next)
          ? next
          : "all";
      if (activeType === "git") selectedTags.clear();
      if (isHome) homeFilterState.type = activeType;
      return activeType;
    },
    selectedTags,
    toggleTag(tag) {
      if (!tag) selectedTags.clear();
      else if (selectedTags.has(tag)) selectedTags.delete(tag);
      else selectedTags.add(tag);
    },
    pruneMissingTags(availableTags) {
      let changed = false;
      for (const tag of [...selectedTags]) {
        if (!availableTags.has(tag)) {
          selectedTags.delete(tag);
          changed = true;
        }
      }
      return changed;
    },
  };
}

/** 仅用于测试重置模块级主页筛选状态。 */
export function resetHomeFilterStateForTest() {
  homeFilterState.type = "all";
  homeFilterState.tags.clear();
}
