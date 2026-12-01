/**
 * panel.js - 玻璃面板组件（主程序适配层）
 * 输出子仓库的 <ui-panel> Web Component。
 * 原实现输出 .glass-panel，已统一迁移到子仓库组件。
 */

/**
 * 渲染一个玻璃面板（输出 <ui-panel>）
 * @param {Object} opts
 * @param {('glass'|'feature')} [opts.variant] 面板类型，feature 带高光描边
 * @param {String} [opts.title] 面板标题
 * @param {String} [opts.desc] 面板描述
 * @param {String} [opts.content] 面板主体内容（HTML）
 * @param {String} [opts.className] 附加类名
 * @returns {String} 面板 HTML
 */
export function renderPanel({
  variant = "glass",
  title = "",
  desc = "",
  content = "",
  className = "",
} = {}) {
  const variantAttr = variant === "feature" ? ' variant="feature"' : "";
  const titleAttr = title ? ` heading="${escapeAttr(title)}"` : "";
  const descAttr = desc ? ` desc="${escapeAttr(desc)}"` : "";
  const classAttr = className ? ` class="${escapeAttr(className)}"` : "";
  return `
    <ui-panel${variantAttr}${titleAttr}${descAttr}${classAttr}>
      ${content}
    </ui-panel>
  `;
}

/** 转义属性值，避免 HTML 注入 */
function escapeAttr(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}
