/**
 * Tauri 2 原生选择对话框与拖放协议接入 <ui-path-field> 的薄适配层（X-04）。
 * 严格保留原始路径字串（不调用 .trim()），与 Kit createTauriDropBridge / ui-path-field 协议对齐。
 */

import { retainTauriDropBridge } from "./toolbox-drop.js";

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

  if (fieldEl.hasAttribute("droppable")) {
    fieldEl.dataset.tauriPathFieldHost = "1";
    const releaseBridge = retainTauriDropBridge();
    cleanups.push(() => {
      delete fieldEl.dataset.tauriPathFieldHost;
      fieldEl.setDropActive?.(false);
      releaseBridge();
    });
  }

  return () => {
    for (const fn of cleanups) fn();
  };
}
