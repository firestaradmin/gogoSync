import { ipc } from "../core/ipc.js";

export function invokeTool(command, args) {
  if (!ipc.isDesktop()) return Promise.reject(new Error("请在桌面应用中使用辅助工具。"));
  return ipc.invoke(command, args);
}

export async function pickToolPaths(options) {
  const paths = await invokeTool("plugin:dialog|open", { options });
  return Array.isArray(paths) ? paths : paths ? [paths] : [];
}
