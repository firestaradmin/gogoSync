/**
 * theme.js - 主题管理
 * 负责亮/暗模式与强调色的应用、切换
 */

import { config, CUSTOM_ACCENT, WALLPAPER_TYPE } from "./config.js";
import { setWallpaper } from "./wallpaper.js";

/** 各主题对应的无壁纸背景色（未选择壁纸图片时，随主题自动切换） */
export const THEME_BG_COLORS = {
  dark: "#181818",
  light: "#F8FAFC",
};

/** 是否属于「无壁纸图片」状态（纯色或默认，而非预设/自定义图片） */
function isSolidBackground(type) {
  return type === WALLPAPER_TYPE.COLOR || type === WALLPAPER_TYPE.DEFAULT;
}

/**
 * 主题变化时同步无壁纸背景色：
 * 若当前未使用壁纸图片（纯色/默认背景），则将背景色切换为主题对应的默认色。
 */
function syncBackgroundToTheme(theme) {
  const current = config.get().wallpaper;
  if (current && isSolidBackground(current.type)) {
    setWallpaper(WALLPAPER_TYPE.COLOR, THEME_BG_COLORS[theme] ?? "#1C1C1C");
  }
}

/**
 * 应用主题到 DOM（data-theme）
 * 注：此处不做背景同步（保持纯副作用最小）；背景随主题切换在订阅中处理，
 * 避免初始化时覆盖用户已选择的纯色背景。
 */
export function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
}

/**
 * 应用自定义强调色到 DOM 的 CSS 变量
 * @param {string} hex
 */
function applyCustomAccent(hex) {
  document.documentElement.style.setProperty("--accent-base", hex);
}

/**
 * 应用强调色到 DOM（data-accent）
 * 自定义强调色（accent === "custom"）时直接写入 CSS 变量
 */
export function applyAccent(accent) {
  const root = document.documentElement;
  if (accent === CUSTOM_ACCENT) {
    root.setAttribute("data-accent", CUSTOM_ACCENT);
    applyCustomAccent(config.get().customAccent);
    return;
  }
  root.setAttribute("data-accent", accent);
  // 清除自定义变量，恢复使用主题预设
  root.style.removeProperty("--accent-base");
}

/**
 * 应用当前配置的主题与强调色
 */
export function initTheme() {
  applyTheme(config.get().theme);
  applyAccent(config.get().accent);

  config.subscribe((key) => {
    if (key === "theme") {
      applyTheme(config.get().theme);
      syncBackgroundToTheme(config.get().theme);
    }
    if (key === "accent") applyAccent(config.get().accent);
    if (key === "customAccent") applyAccent(config.get().accent);
  });
}

/**
 * 切换主题并加入过渡动画
 */
export function setTheme(theme) {
  document.body.classList.add("theme-transition");
  config.set("theme", theme, { immediate: true });
  window.setTimeout(() => {
    document.body.classList.remove("theme-transition");
  }, 300);
}
