/**
 * Tauri 2 native drag-drop bridge for <ui-path-field droppable> and <ui-empty-state droppable>.
 * Converts physical coordinates to CSS pixels, updates active drop highlight cleanly, and
 * forwards absolute paths via acceptPaths() without mutating raw strings.
 */

const DROPPABLE_SELECTOR = "ui-path-field[droppable], ui-empty-state[droppable]";

let refCount = 0;
let unlistenPromise = null;
let activeTarget = null;

function isDroppableReady(el) {
  if (!el || !el.isConnected) return false;
  // 仅接管工具箱路由内的拖放目标，跳过由 bindTauriPathField 独立管理的字段（如 Git 弹窗）
  if (el.dataset?.tauriPathFieldHost === "1") return false;
  if (!el.closest?.(".utility-route")) return false;
  if (el.hidden || el.hasAttribute("hidden")) return false;
  if (el.hasAttribute("disabled") || el.hasAttribute("readonly")) return false;
  const style = getComputedStyle(el);
  return style.display !== "none" && style.visibility !== "hidden";
}

function findDropTarget(position) {
  if (!position || typeof document === "undefined") return null;
  const dpr = window.devicePixelRatio || 1;
  const x = position.x / dpr;
  const y = position.y / dpr;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const stack = document.elementsFromPoint?.(x, y) ?? [];
  for (const node of stack) {
    const candidate = node.closest?.(DROPPABLE_SELECTOR);
    if (candidate && isDroppableReady(candidate)) return candidate;
  }
  return null;
}

function setActiveTarget(next) {
  if (activeTarget === next) return;
  if (activeTarget && typeof activeTarget.setDropActive === "function") {
    activeTarget.setDropActive(false);
  }
  activeTarget = next;
  if (activeTarget && typeof activeTarget.setDropActive === "function") {
    activeTarget.setDropActive(true);
  }
}

export function resolveDropTarget(position, active, finder = findDropTarget) {
  return position != null ? finder(position) : active;
}

function handleDragDropEvent(event) {
  if (refCount <= 0) return;
  const payload = event?.payload;
  if (!payload) return;
  if (payload.type === "enter" || payload.type === "over") {
    setActiveTarget(findDropTarget(payload.position));
    return;
  }
  if (payload.type === "drop") {
    const target = resolveDropTarget(payload.position, activeTarget);
    setActiveTarget(null);
    if (target && isDroppableReady(target) && typeof target.acceptPaths === "function") {
      target.acceptPaths(Array.isArray(payload.paths) ? payload.paths : []);
    }
    return;
  }
  setActiveTarget(null);
}

function attachListener() {
  const webview = window.__TAURI__?.webview?.getCurrentWebview?.();
  const win = window.__TAURI__?.window?.getCurrentWindow?.();
  const subscribe = webview?.onDragDropEvent?.bind(webview) ?? win?.onDragDropEvent?.bind(win);
  if (typeof subscribe !== "function") return null;
  return subscribe(handleDragDropEvent).catch((error) => {
    console.warn("[toolbox-drop] drag-drop listener unavailable:", error);
    return null;
  });
}

/**
 * Registers interest in Tauri 2 file drag-and-drop while a toolbox view is mounted.
 * Returns a disposer function.
 */
export function retainToolboxDropBridge() {
  if (typeof window === "undefined") return () => {};
  refCount += 1;
  if (refCount === 1 && !unlistenPromise) {
    unlistenPromise = attachListener();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    refCount = Math.max(0, refCount - 1);
    if (refCount === 0) {
      setActiveTarget(null);
      const pending = unlistenPromise;
      unlistenPromise = null;
      pending?.then((unlisten) => {
        if (typeof unlisten === "function") unlisten();
      });
    }
  };
}
