/**
 * wallpaper.js - 壁纸管理
 * 负责预设壁纸与自定义壁纸的应用与展示
 */

import { config, WALLPAPER_TYPE } from "./config.js";

/**
 * 预设壁纸：通过 import.meta.glob 构建时枚举 src/assets/wallpapers/ 下所有图片。
 * 新增壁纸文件后无需改代码，重新构建即自动纳入列表。
 * eager + import:"default"：立即加载并返回 URL 字符串（Vite 会 hash 处理）。
 */
const WALLPAPER_MODULES = import.meta.glob(
  "../../assets/wallpapers/*",
  { eager: true, import: "default" }
);

/** 预设壁纸清单：文件名 → URL */
const PRESET_WALLPAPERS = Object.entries(WALLPAPER_MODULES).map(([path, url]) => ({
  name: path.split("/").pop(), // 取文件名（含扩展名）
  url,
}));

let applyVersion = 0;

function toAssetUrl(path) {
  const convertFileSrc = window.__TAURI__?.core?.convertFileSrc;
  if (typeof convertFileSrc === "function") return convertFileSrc(path);
  // 兼容部分 Tauri 全局 API 未暴露 convertFileSrc 的版本。
  return `asset://localhost/${encodeURIComponent(path).replace(/%2F/g, "/")}`;
}

/**
 * 获取预设壁纸完整 URL
 * @param {string} name 壁纸文件名（含扩展名）
 */
export function getPresetUrl(name) {
  const item = PRESET_WALLPAPERS.find((w) => w.name === name);
  return item?.url ?? "";
}

/**
 * 应用壁纸到背景层
 * @param {Object} wallpaper { type, value }
 */
export async function applyWallpaper(wallpaper) {
  const version = ++applyVersion;
  const layer = document.getElementById("wallpaper-layer");
  if (!layer) return;

  const { type, value } = wallpaper ?? { type: WALLPAPER_TYPE.DEFAULT, value: null };
  const app = document.getElementById("app");

  if (type === WALLPAPER_TYPE.DEFAULT || !value) {
    layer.style.backgroundImage = "";
    layer.style.backgroundColor = "";
    // 无壁纸时隐藏磨砂遮罩，露出不透明底色
    app?.classList.remove("has-wallpaper");
    return;
  }

  let url = value;
  if (type === WALLPAPER_TYPE.COLOR) {
    // 纯色背景：清空图片，设置背景色
    layer.style.backgroundImage = "";
    layer.style.backgroundColor = value;
    app?.classList.add("has-wallpaper");
    return;
  }
  if (type === WALLPAPER_TYPE.CUSTOM) {
    // Tauri 中 value 是应用数据目录 wallpapers/ 下的相对文件名。
    let resolved = value;
    // 兼容升级前保存在配置里的 data URL，避免升级后已有壁纸立即失效。
    if (/^data:image\//i.test(value)) {
      resolved = value;
    } else if (typeof window.__TAURI__?.core?.invoke === "function") {
      try {
        const absolutePath = await window.__TAURI__.core.invoke("resolve_wallpaper", { name: value });
        if (version !== applyVersion) return;
        resolved = toAssetUrl(absolutePath);
      } catch (err) {
        console.error("[wallpaper] 解析自定义壁纸失败", err);
        return;
      }
    }
    url = `url("${resolved}")`;
  } else {
    url = `url("${getPresetUrl(value)}")`;
  }
  layer.style.backgroundImage = url;
  layer.style.backgroundColor = "";
  app?.classList.add("has-wallpaper");
}

/**
 * 初始化壁纸系统并订阅配置变更
 */
export function initWallpaper() {
  applyWallpaper(config.get().wallpaper);
  config.subscribe((key) => {
    if (key === "wallpaper") applyWallpaper(config.get().wallpaper);
  });
}

/**
 * 设置壁纸并保存
 */
export function setWallpaper(type, value) {
  config.set("wallpaper", { type, value }, { immediate: true });
}

/** 将浏览器 File 保存到 Tauri 应用数据目录，返回相对文件名。 */
export async function saveCustomWallpaper(file) {
  if (!file || !window.__TAURI__?.core?.invoke) return null;
  const data = Array.from(new Uint8Array(await file.arrayBuffer()));
  const oldName = config.get().wallpaper?.type === WALLPAPER_TYPE.CUSTOM ? config.get().wallpaper.value : null;
  const extension = file.name.includes(".") ? file.name.split(".").pop() : "img";
  const name = await window.__TAURI__.core.invoke("save_wallpaper", { data, extension, oldName });
  setWallpaper(WALLPAPER_TYPE.CUSTOM, name);
  return name;
}

/**
 * 获取预设壁纸列表（带完整信息）
 */
export function getPresetWallpapers() {
  return PRESET_WALLPAPERS.map((w) => ({ name: w.name, url: w.url }));
}
