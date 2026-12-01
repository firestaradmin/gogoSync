/**
 * color.js - 颜色工具函数
 * hex/rgb 转换已复用子仓库 my-tauri-ui-kit 的 color.js，
 * 此处仅保留子仓库未提供的 darken。
 */

import { hexToRgb } from "my-tauri-ui-kit";

/**
 * 将颜色按比例加深（向黑方向）
 * @param {string} hex
 * @param {number} ratio 0~1
 * @returns {string} rgb() 字符串
 */
export function darken(hex, ratio) {
  const c = hexToRgb(hex);
  if (!c) return hex;
  const shade = (v) => Math.max(0, Math.round(v * (1 - ratio)));
  return `rgb(${shade(c.r)}, ${shade(c.g)}, ${shade(c.b)})`;
}
