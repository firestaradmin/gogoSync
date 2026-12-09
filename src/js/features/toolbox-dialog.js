export function invokeTool(command, args) {
  const invoke = window.__TAURI__?.core?.invoke;
  if (!invoke) return Promise.reject(new Error("请在桌面应用中使用辅助工具。"));
  return invoke(command, args);
}

export async function pickToolPaths(options) {
  const paths = await invokeTool("plugin:dialog|open", { options });
  return Array.isArray(paths) ? paths : paths ? [paths] : [];
}
