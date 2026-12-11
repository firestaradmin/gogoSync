/**
 * shell.js — gogoSync 对 my-tauri-ui-kit/shell/* 的薄接线（T-01 / X-01 / G-08）
 * 仅注入本应用的 config、预设壁纸清单与统一 ipc 调用，所有壳层实现均由 Kit 提供。
 */

import {
  createThemeController,
  createWallpaperController,
  createGlassController,
  initWindowControls,
  presetsFromGlob,
  renderPanel,
  darken,
  getPlatform,
  isLinux,
  isMac,
  isWindows,
  matchShortcut,
  formatShortcut,
  registerShortcuts,
} from "my-tauri-ui-kit/shell";
import {
  config,
  CUSTOM_ACCENT,
  BACKGROUND_COLORS,
  THEME_BACKGROUND,
  CUSTOM_BACKGROUND,
  WALLPAPER_TYPE,
} from "./config.js";
import { ipc } from "./ipc.js";

const WALLPAPER_MODULES = import.meta.glob(
  "../../assets/wallpapers/*",
  { eager: true, import: "default" },
);

export const wallpaper = createWallpaperController({
  config,
  presets: presetsFromGlob(WALLPAPER_MODULES),
  invoke: (cmd, args) => (ipc.isDesktop() ? ipc.invoke(cmd, args) : null),
});

export const theme = createThemeController({
  config,
  setWallpaper: wallpaper.setWallpaper,
  customAccentKey: CUSTOM_ACCENT,
  wallpaperTypes: WALLPAPER_TYPE,
});

export const glass = createGlassController({
  config,
  backgroundColors: BACKGROUND_COLORS,
  themeBackgroundKey: THEME_BACKGROUND,
  customBackgroundKey: CUSTOM_BACKGROUND,
});

export const { initTheme, setTheme } = theme;
export const {
  initWallpaper,
  setWallpaper,
  getPresetWallpapers,
  saveCustomWallpaper,
  deleteCustomWallpaper,
} = wallpaper;
export const { initGlassSettings } = glass;
export {
  initWindowControls,
  renderPanel,
  darken,
  getPlatform,
  isLinux,
  isMac,
  isWindows,
  matchShortcut,
  formatShortcut,
  registerShortcuts,
};
