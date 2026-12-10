/**
 * Tauri 2 原生选择对话框与拖放协议接入 <ui-path-field> 的薄适配层。
 * 严格保留原始路径字串（不调用 .trim()），与 Kit ui-path-field 的 setDropActive / acceptPaths 协议对齐。
 */

export function bindTauriPathField(fieldEl, {
  invoke,
  directory = true,
  multiple = false,
  onSelect,
  onError,
} = {}) {
  const cleanups = [];

  const onPick = async () => {
    try {
      const selected = await invoke("plugin:dialog|open", { options: { directory, multiple } });
      if (typeof selected === "string" && selected.length > 0) {
        fieldEl.value = selected;
        onSelect?.(selected);
      } else if (Array.isArray(selected) && selected.length > 0) {
        fieldEl.value = selected[0];
        onSelect?.(selected[0], selected);
      }
    } catch (error) {
      onError?.(error);
    }
  };
  fieldEl.addEventListener("request-pick", onPick);
  cleanups.push(() => fieldEl.removeEventListener("request-pick", onPick));

  const onDrop = (event) => {
    const first = event.detail?.paths?.[0];
    if (typeof first === "string" && first.length > 0) {
      fieldEl.value = first;
      onSelect?.(first, event.detail.paths);
    }
  };
  fieldEl.addEventListener("path-drop", onDrop);
  cleanups.push(() => fieldEl.removeEventListener("path-drop", onDrop));

  // Tauri 2 原生 dragDropEnabled: true 下的窗口拖放事件桥接
  const events = window.__TAURI__?.event;
  if (events && fieldEl.hasAttribute("droppable")) {
    let alive = true;
    let dropActive = false;
    const unlisteners = [];
    // 标记由宿主独立管理的字段，避免与工具箱全局拖放桥重复派发或互相清除高亮
    fieldEl.dataset.tauriPathFieldHost = "1";
    const setActive = (next) => {
      const value = Boolean(next);
      if (dropActive === value) return;
      dropActive = value;
      fieldEl.setDropActive(value);
    };
    const isReady = () => (
      fieldEl.isConnected
      && !fieldEl.hidden
      && !fieldEl.hasAttribute("hidden")
      && !fieldEl.hasAttribute("disabled")
      && !fieldEl.hasAttribute("readonly")
    );
    const hitSelf = (position) => {
      if (!position || !isReady()) return false;
      const dpr = window.devicePixelRatio || 1;
      const x = position.x / dpr;
      const y = position.y / dpr;
      if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
      const hit = document.elementFromPoint(x, y);
      return Boolean(hit && (hit === fieldEl || fieldEl.contains(hit)));
    };
    const listen = (name, handler) => {
      void events.listen(name, ({ payload }) => {
        if (alive && fieldEl.isConnected) handler(payload);
      }).then((stop) => {
        if (alive) unlisteners.push(stop);
        else stop();
      }).catch(() => {});
    };
    listen("tauri://drag-enter", ({ position }) => setActive(hitSelf(position)));
    listen("tauri://drag-over", ({ position }) => setActive(hitSelf(position)));
    listen("tauri://drag-leave", () => setActive(false));
    listen("tauri://drag-drop", ({ position, paths }) => {
      const matched = hitSelf(position);
      setActive(false);
      if (matched && Array.isArray(paths) && paths.length) {
        fieldEl.acceptPaths(paths);
      }
    });
    cleanups.push(() => {
      alive = false;
      delete fieldEl.dataset.tauriPathFieldHost;
      setActive(false);
      for (const stop of unlisteners) stop();
    });
  }

  return () => {
    for (const fn of cleanups) fn();
  };
}
