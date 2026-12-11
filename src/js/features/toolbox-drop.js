/**
 * 统一 Tauri 2 原生拖放桥接（基于 Kit createTauriDropBridge，X-04）。
 * 工具箱视图（.utility-route）与独立绑定的 <ui-path-field>（data-tauri-path-field-host="1"）
 * 共用同一底层监听、引用计数与 rAF 帧合并。
 */

import { createTauriDropBridge } from "my-tauri-ui-kit/utils/tauri-drop-bridge.js";

const DROPPABLE_SELECTOR = "ui-path-field[droppable], ui-empty-state[droppable]";

let sharedBridge = null;

function getSharedBridge() {
  if (!sharedBridge) {
    sharedBridge = createTauriDropBridge({
      selector: DROPPABLE_SELECTOR,
      accept: (el) => Boolean(el.closest?.(".utility-route") || el.dataset?.tauriPathFieldHost === "1"),
    });
  }
  return sharedBridge;
}

/** 保持兼容：显式坐标未命中时返回 null，仅无坐标时回退 activeTarget。 */
export function resolveDropTarget(position, active, finder) {
  if (position != null) {
    return typeof finder === "function" ? finder(position) : getSharedBridge().findDropTarget(position);
  }
  return active;
}

/** 引用计数式接入共享 Tauri 拖放桥接，返回释放函数。 */
export function retainTauriDropBridge() {
  if (typeof window === "undefined") return () => {};
  return getSharedBridge().retain();
}

/** 工具箱视图拖放桥接入口（与 path-field-host 共用同一底层桥接实例）。 */
export function retainToolboxDropBridge() {
  return retainTauriDropBridge();
}
