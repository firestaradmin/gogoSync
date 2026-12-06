/**
 * config.js - 应用配置
 * 集中管理主题、强调色、壁纸等用户偏好，并负责本地持久化
 *
 * 存储策略：
 * - Tauri 环境：写入应用数据目录的 settings.json（通过 Rust 命令 load_settings/save_settings）
 * - 浏览器调试环境：降级使用 localStorage
 */

import { defaultUpdateSettings, normalizeUpdateSettings } from "my-tauri-ui-kit/src/utils/update-settings.js";
import { normalizeSidebarLayout } from "my-tauri-ui-kit/src/utils/sidebar-layout.js";

const FALLBACK_KEY = "gogosync:settings";
export const CONFIG_VERSION = 1;
const STATUS_REFRESH_TRIGGERS = ["interval", "home", "startup"];

/** 高频更新（如滑块拖动）持久化防抖延迟 ms */
const PERSIST_DEBOUNCE = 200;

/** 支持的强调色 */
export const ACCENTS = [
  { key: "blue", label: "蓝色", color: "#3b82f6" },
  { key: "purple", label: "紫色", color: "#8b5cf6" },
  { key: "teal", label: "青色", color: "#14b8a6" },
  { key: "pink", label: "粉色", color: "#ec4899" },
  { key: "orange", label: "橙色", color: "#f97316" },
  { key: "green", label: "绿色", color: "#22c55e" },
];

/** 自定义强调色的键名 */
export const CUSTOM_ACCENT = "custom";

/** 支持的背景色（低饱和色，避免干扰前景内容） */
export const BACKGROUND_COLORS = [
  { key: "graphite", label: "石墨", color: "#1f242d" },
  { key: "slate", label: "蓝灰", color: "#233242" },
  { key: "pine", label: "墨绿", color: "#1d322b" },
  { key: "plum", label: "紫灰", color: "#2e2737" },
  { key: "clay", label: "暖棕", color: "#332a23" },
  { key: "mist", label: "月白", color: "#f3f4f6" },
];

/** 背景色跟随亮/暗主题的键名 */
export const THEME_BACKGROUND = "theme";

/** 自定义背景色的键名 */
export const CUSTOM_BACKGROUND = "custom";

/** 支持的壁纸类型 */
export const WALLPAPER_TYPE = {
  PRESET: "preset",
  CUSTOM: "custom",
  COLOR: "color",
  DEFAULT: "default",
};

/** 默认设置（首次启动 / 无配置文件时使用） */
export const DEFAULT_SETTINGS = {
  version: CONFIG_VERSION,
  ...defaultUpdateSettings,
  syncNotifications: true,
  syncSounds: true,
  syncStatusRefreshTriggers: [],
  syncStatusRefreshEnabled: false,
  syncStatusIntervalMinutes: 10,
  projectCardView: "full",
  windowCloseAction: null,
  silentStartup: true,
  sidebarLayout: null,
  theme: "dark", // light | dark
  accent: "blue",
  customAccent: "#3b82f6", // 自定义强调色 hex
  backgroundColor: THEME_BACKGROUND, // theme | 背景色预设 key | custom
  customBackgroundColor: "#1f242d", // 自定义背景色 hex
  wallpaper: { type: WALLPAPER_TYPE.COLOR, value: "#181818" }, // { type, value }
  lastWallpaperColor: "#181818", // 最近一次选择的纯色壁纸颜色（切换预设后仍保留）
  bgOpacity: 0.2, // 窗口背景（遮罩层）不透明度 0.1 ~ 0.95
  panelOpacity: 0.4, // 左侧导航与右侧卡片不透明度 0.1 ~ 0.95
  cardOpacity: 0.9, // 浮层 / 卡片不透明度 0.1 ~ 0.95（即 --surface-alpha-elevated）
  panelBlur: 10, // 左侧导航与右侧卡片磨砂强度 px 0 ~ 60
  textSecondaryBrightness: 0.6, // 次要颜色(--text-secondary)亮度 0.3 ~ 0.9，0.5 为原始色
};

const clone = (value) => JSON.parse(JSON.stringify(value));

/** 将磁盘上的旧/非法配置归一化为当前 schema。 */
export function normalizeSettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const defaults = clone(DEFAULT_SETTINGS);
  const wallpaper = input.wallpaper && typeof input.wallpaper === "object" ? input.wallpaper : {};
  const theme = input.theme === "light" || input.theme === "dark" ? input.theme : defaults.theme;
  const accentKeys = new Set([...ACCENTS.map((item) => item.key), CUSTOM_ACCENT]);
  const accent = accentKeys.has(input.accent) ? input.accent : defaults.accent;
  const bgKeys = new Set([...BACKGROUND_COLORS.map((item) => item.key), THEME_BACKGROUND, CUSTOM_BACKGROUND]);
  const backgroundColor = bgKeys.has(input.backgroundColor) ? input.backgroundColor : defaults.backgroundColor;
  const wallpaperTypes = new Set(Object.values(WALLPAPER_TYPE));
  const wallpaperType = wallpaperTypes.has(wallpaper.type) ? wallpaper.type : defaults.wallpaper.type;
  const numberInRange = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
  };
  const validHex = (value, fallback) => /^#[0-9a-f]{6}$/i.test(String(value ?? "")) ? String(value).toUpperCase() : fallback;

  const refreshTriggers = Array.isArray(input.syncStatusRefreshTriggers)
    ? STATUS_REFRESH_TRIGGERS.filter((trigger) => input.syncStatusRefreshTriggers.includes(trigger))
    : input.autoRefreshSyncStatus === true ? ["interval"] : defaults.syncStatusRefreshTriggers;
  return {
    ...defaults,
    version: CONFIG_VERSION,
    ...normalizeUpdateSettings(input),
    sidebarLayout: normalizeSidebarLayout(input.sidebarLayout),
    syncNotifications: typeof input.syncNotifications === "boolean" ? input.syncNotifications : defaults.syncNotifications,
    syncSounds: typeof input.syncSounds === "boolean" ? input.syncSounds : defaults.syncSounds,
    projectCardView: input.projectCardView === "mini" ? "mini" : defaults.projectCardView,
    windowCloseAction: ["background", "quit"].includes(input.windowCloseAction) ? input.windowCloseAction : null,
    silentStartup: input.silentStartup !== false,
    syncStatusRefreshTriggers: refreshTriggers,
    syncStatusRefreshEnabled: typeof input.syncStatusRefreshEnabled === "boolean" ? input.syncStatusRefreshEnabled : refreshTriggers.length > 0,
    syncStatusIntervalMinutes: Math.round(numberInRange(
      input.syncStatusIntervalMinutes ?? defaults.syncStatusIntervalMinutes,
      defaults.syncStatusIntervalMinutes,
      1,
      1440,
    )),
    theme,
    accent,
    customAccent: validHex(input.customAccent, defaults.customAccent),
    backgroundColor,
    customBackgroundColor: validHex(input.customBackgroundColor, defaults.customBackgroundColor),
    wallpaper: { type: wallpaperType, value: typeof wallpaper.value === "string" ? wallpaper.value : defaults.wallpaper.value },
    lastWallpaperColor: validHex(input.lastWallpaperColor, defaults.lastWallpaperColor),
    bgOpacity: numberInRange(input.bgOpacity, defaults.bgOpacity, 0.1, 0.95),
    panelOpacity: numberInRange(input.panelOpacity, defaults.panelOpacity, 0.1, 0.95),
    cardOpacity: numberInRange(input.cardOpacity, defaults.cardOpacity, 0.1, 0.95),
    panelBlur: numberInRange(input.panelBlur, defaults.panelBlur, 0, 60),
    textSecondaryBrightness: numberInRange(input.textSecondaryBrightness, defaults.textSecondaryBrightness, 0.3, 0.9),
  };
}

class Config {
  constructor() {
    this.settings = { ...DEFAULT_SETTINGS };
    this.listeners = [];
    this.readyListeners = [];
    this.isReady = false;
    this.#debounceTimer = null;
    this.#persistQueued = false;
    this.#initToken = 0;
  }

  /** 防抖计时器 */
  #debounceTimer;
  /** 是否已有排队中的持久化 */
  #persistQueued;
  #initToken;
  #pendingSave = Promise.resolve();

  /** 是否为 Tauri 环境 */
  get isTauri() {
    return typeof window !== "undefined" && !!window.__TAURI__;
  }

  /** 初始化：异步加载配置（Tauri 读 settings.json，浏览器读 localStorage） */
  async init() {
    const token = ++this.#initToken;
    try {
      if (this.isTauri) {
        const result = await Promise.race([
          this.#initFromFile().then((settings) => ({ timedOut: false, settings })),
          this.#timeout(2500).then(() => ({ timedOut: true })),
        ]);
        if (token === this.#initToken && !result.timedOut) this.settings = result.settings;
        if (result.timedOut) console.warn("[config] 读取配置超时，使用默认配置继续启动");
      } else {
        this.settings = this.#initFromLocalStorage();
      }
    } catch (err) {
      console.error("[config] 初始化配置失败，使用默认值", err);
      this.settings = { ...DEFAULT_SETTINGS };
    }

    // 通知就绪
    this.isReady = true;
    this.readyListeners.forEach((cb) => {
      try {
        cb(this.settings);
      } catch (err) {
        console.error("[config] ready 回调失败", err);
      }
    });
    this.readyListeners = [];
    return this.settings;
  }

  /** 配置就绪后执行回调（避免在加载完成前渲染） */
  onReady(callback) {
    if (this.isReady) {
      callback(this.settings);
    } else {
      this.readyListeners.push(callback);
    }
  }

  /** 超时 Promise（用于避免初始化挂起） */
  #timeout(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 从 settings.json 加载（Tauri 环境） */
  async #initFromFile() {
    const { invoke } = window.__TAURI__.core;
    const raw = await invoke("load_settings");
    return normalizeSettings(raw ? JSON.parse(raw) : null);
  }

  /** 从 localStorage 加载（浏览器降级） */
  #initFromLocalStorage() {
    try {
      const raw = localStorage.getItem(FALLBACK_KEY);
      return normalizeSettings(raw ? JSON.parse(raw) : null);
    } catch (err) {
      console.error("[config] 加载配置失败", err);
      return clone(DEFAULT_SETTINGS);
    }
  }

  /** 获取当前设置副本 */
  get() {
    return clone(this.settings);
  }

  /**
   * 更新某键值并持久化
   * @param {string} key
   * @param {*} value
   * @param {Object} [opts]
   * @param {boolean} [opts.immediate=false] 是否立即持久化（离散选项如主题/强调色/壁纸）：
   *   不传则使用防抖，合并高频连续更新（如滑块拖动）
   */
  set(key, value, { immediate = false } = {}) {
    if (this.settings[key] === value) return;
    this.settings[key] = value;
    this.#persist(immediate);
    this.#emit(key, value);
  }

  /**
   * 批量更新
   * @param {Object} patch
   * @param {Object} [opts] 同 set 的 opts
   */
  patch(patch, opts) {
    Object.entries(patch).forEach(([k, v]) => {
      if (this.settings[k] !== v) {
        this.settings[k] = v;
        this.#emit(k, v);
      }
    });
    this.#persist(opts?.immediate);
  }

  /** 订阅变更 */
  subscribe(callback) {
    this.listeners.push(callback);
    return () => {
      this.listeners = this.listeners.filter((fn) => fn !== callback);
    };
  }

  /**
   * 持久化配置。
   * @param {boolean} [immediate=false] true 时立即写入并取消排队的防抖写入；
   *   false 时防抖合并高频更新，最后一次更新结束后统一写入
   */
  #persist(immediate = false) {
    if (this.#debounceTimer) clearTimeout(this.#debounceTimer);

    if (immediate) {
      this.#persistQueued = false;
      this.#persistNow();
      return;
    }

    // 防抖：合并连续更新，避免滑块拖动时高频写文件
    this.#persistQueued = true;
    this.#debounceTimer = setTimeout(() => {
      this.#persistQueued = false;
      this.#debounceTimer = null;
      this.#persistNow();
    }, PERSIST_DEBOUNCE);
  }

  #persistNow() {
    if (this.isTauri) {
      this.#persistToFile();
    } else {
      this.#persistToLocalStorage();
    }
  }

  /** Wait for queued settings before an operation that exits the process. */
  flush() {
    if (this.#persistQueued) this.#persist(true);
    return this.#pendingSave;
  }

  /** 保存到 settings.json（Tauri 环境） */
  #persistToFile() {
    const settings = JSON.stringify(this.settings);
    this.#pendingSave = this.#pendingSave.catch(() => {}).then(() =>
      window.__TAURI__.core.invoke("save_settings", { settings }),
    );
    this.#pendingSave.catch((err) => console.error("[config] 保存 settings.json 失败", err));
  }

  /** 保存到 localStorage（浏览器降级） */
  #persistToLocalStorage() {
    try {
      localStorage.setItem(FALLBACK_KEY, JSON.stringify(this.settings));
    } catch (err) {
      console.error("[config] 保存配置失败", err);
    }
  }

  #emit(key, value) {
    this.listeners.forEach((cb) => {
      try {
        cb(key, value, this.settings);
      } catch (err) {
        console.error("[config] 监听器执行失败", err);
      }
    });
  }
}

export const config = new Config();
