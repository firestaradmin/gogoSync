/**
 * glassSettings.js - 玻璃效果调节
 * 负责将透明度/磨砂滑块值应用到 CSS 变量
 * 窗口背景：底色由底层遮罩层提供；磨砂由导航与卡片通过 backdrop-filter 产生。
 * 左侧导航与右侧卡片共用同一组透明度/磨砂设置（--surface-*），可一起调整。
 * 同时负责次要颜色(--text-secondary)的亮度调节。
 */

import { BACKGROUND_COLORS, CUSTOM_BACKGROUND, THEME_BACKGROUND, config } from "./config.js";
import { hexToRgb } from "my-tauri-ui-kit";

/**
 * 将配置值应用到根节点 CSS 变量（仅更新已变化的变量）
 * @param {string} [key] 发生变更的配置键；不传则全量应用
 */
export function applyGlassSettings(key) {
  const s = config.get();
  const root = document.documentElement;

  switch (key) {
    case "bgOpacity":
      // 窗口背景遮罩层（仅半透明底色）不透明度
      root.style.setProperty("--surface-alpha-overlay", String(s.bgOpacity));
      return;
    case "panelOpacity":
      root.style.setProperty("--surface-alpha-panel", String(s.panelOpacity));
      return;
    case "cardOpacity":
      root.style.setProperty("--surface-alpha-elevated", String(s.cardOpacity));
      return;
    case "panelBlur":
      root.style.setProperty("--surface-blur", `${s.panelBlur}px`);
      // 侧边栏等容器已迁移为 <ui-sidebar> 组件，其内部会读取 --surface-blur 并内联应用。
      return;
    case "textSecondaryBrightness":
      applyTextSecondaryBrightness(root, s.textSecondaryBrightness);
      return;
    case "theme":
      // 主题切换后需用新主题的基础色重算亮度
      applyTextSecondaryBrightness(root, s.textSecondaryBrightness);
      applyGlassBackground(root, s);
      return;
    case "backgroundColor":
    case "customBackgroundColor":
      applyGlassBackground(root, s);
      return;
    default:
      break;
  }

  // 非本模块键或首次初始化：全量应用
  root.style.setProperty("--surface-alpha-overlay", String(s.bgOpacity));
  root.style.setProperty("--surface-alpha-panel", String(s.panelOpacity));
  root.style.setProperty("--surface-alpha-elevated", String(s.cardOpacity));
  root.style.setProperty("--surface-blur", `${s.panelBlur}px`);
  applyTextSecondaryBrightness(root, s.textSecondaryBrightness);
  applyGlassBackground(root, s);
}

/**
 * 应用玻璃底色；跟随主题时清除覆盖变量，恢复主题默认值。
 * @param {HTMLElement} root documentElement
 * @param {Object} settings 当前配置
 */
function applyGlassBackground(root, settings) {
  if (settings.backgroundColor === THEME_BACKGROUND) {
    root.style.removeProperty("--surface-base");
    return;
  }

  const color =
    settings.backgroundColor === CUSTOM_BACKGROUND
      ? settings.customBackgroundColor
      : BACKGROUND_COLORS.find((item) => item.key === settings.backgroundColor)?.color;
  const rgb = hexToRgb(color);
  if (!rgb) {
    root.style.removeProperty("--surface-base");
    return;
  }

  root.style.setProperty("--surface-base", color);
}

/**
 * 根据亮度系数调整 --text-secondary
 * 基于主题的基础色（--text-secondary-rgb），向黑/白插值。
 * 安全阈值限制：0.3 ~ 0.9，0.5 为原始色
 * @param {HTMLElement} root documentElement
 * @param {number} b 亮度 0.3 ~ 0.9
 */
function applyTextSecondaryBrightness(root, b) {
  const clampedB = Math.min(0.9, Math.max(0.3, b));
  const base = root.style.getPropertyValue("--text-secondary-rgb") ||
    getComputedStyle(root).getPropertyValue("--text-secondary-rgb");
  const parts = base.trim().split(",").map((v) => Number(v.trim()));
  if (parts.length !== 3 || parts.some(Number.isNaN)) return;

  // 亮色主题下反向处理：滑块增大时趋向更深的文字（保证在浅色背景下对比度方向一致）
  const isLight = root.dataset.theme === "light";
  const factor = Math.min(1, Math.max(0, isLight ? 1 - clampedB : clampedB));
  const rgb = parts.map((v) => {
    if (factor <= 0.5) {
      return Math.round(v * (factor / 0.5)); // 变暗，趋向黑
    }
    return Math.round(v + (255 - v) * ((factor - 0.5) / 0.5)); // 变亮，趋向白
  });
  root.style.setProperty("--text-secondary", `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`);
}

/**
 * 初始化玻璃效果并订阅配置变更（按变更键增量更新，避免全量写变量）
 */
export function initGlassSettings() {
  applyGlassSettings();

  config.subscribe((key) => {
    if (
      key === "bgOpacity" ||
      key === "panelOpacity" ||
      key === "cardOpacity" ||
      key === "panelBlur" ||
      key === "textSecondaryBrightness" ||
      key === "backgroundColor" ||
      key === "customBackgroundColor" ||
      key === "theme"
    ) {
      applyGlassSettings(key);
    }
  });
}
