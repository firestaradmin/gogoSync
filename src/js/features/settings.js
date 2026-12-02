/**
 * settings.js - 设置视图
 * 外观设置页面包含外观、窗口背景和玻璃效果。
 * 颜色选择器（<ui-color-picker>）也复用通用 openModal（见 js/components/modal.js）。
 */

import {
  config,
  ACCENTS,
  CUSTOM_ACCENT,
  BACKGROUND_COLORS,
  THEME_BACKGROUND,
  CUSTOM_BACKGROUND,
  WALLPAPER_TYPE,
  DEFAULT_SETTINGS,
} from "../core/config.js";
import { setTheme } from "../core/theme.js";
import { bindSettingsSearch, settingsRow, settingsSearch, settingsSection } from "my-tauri-ui-kit/src/components/settings-layout.js";
export { settingsSearch as titlebarActions };
import { openModal } from "../components/modal.js";
import { getPresetWallpapers, setWallpaper, saveCustomWallpaper } from "../core/wallpaper.js";

/**
 * 渲染强调色色板（含自定义颜色选择）
 */
function renderAccentSwatches() {
  const current = config.get().accent;
  const customColor = config.get().customAccent;
  const swatches = ACCENTS.map(
    (a) => `
      <ui-color-swatch value="${a.key}" color="${a.color}" title="${a.label}"
        ${current === a.key ? "selected" : ""}></ui-color-swatch>
    `
  ).join("");

  // 自定义色块：点击弹出 RGB 颜色选择器
  const customActive = current === CUSTOM_ACCENT;
  const custom = `
    <ui-color-swatch id="accent-custom-swatch" value="${CUSTOM_ACCENT}" title="自定义主题色"
      ${customActive ? "selected" : ""} ${customActive ? `color="${customColor}"` : ""}></ui-color-swatch>
  `;

  return swatches + custom;
}

function resetAppearance() {
  const current = config.get();
  const oldWallpaper = current.wallpaper;
  config.patch({
    theme: DEFAULT_SETTINGS.theme,
    accent: DEFAULT_SETTINGS.accent,
    customAccent: DEFAULT_SETTINGS.customAccent,
    backgroundColor: DEFAULT_SETTINGS.backgroundColor,
    customBackgroundColor: DEFAULT_SETTINGS.customBackgroundColor,
    wallpaper: { ...DEFAULT_SETTINGS.wallpaper },
    lastWallpaperColor: DEFAULT_SETTINGS.lastWallpaperColor,
    bgOpacity: DEFAULT_SETTINGS.bgOpacity,
    panelOpacity: DEFAULT_SETTINGS.panelOpacity,
    cardOpacity: DEFAULT_SETTINGS.cardOpacity,
    panelBlur: DEFAULT_SETTINGS.panelBlur,
    textSecondaryBrightness: DEFAULT_SETTINGS.textSecondaryBrightness,
  }, { immediate: true });

  if (oldWallpaper?.type === WALLPAPER_TYPE.CUSTOM && oldWallpaper.value && window.__TAURI__?.core?.invoke) {
    window.__TAURI__.core.invoke("delete_wallpaper", { name: oldWallpaper.value }).catch((err) =>
      console.error("[settings] 清理旧壁纸失败", err)
    );
  }
}

/**
 * 渲染背景色色板（含跟随主题与自定义颜色选择）
 */
function renderBackgroundSwatches() {
  const current = config.get().backgroundColor;
  const customColor = config.get().customBackgroundColor;

  const themeActive = current === THEME_BACKGROUND;
  const theme = `
    <ui-color-swatch variant="theme" value="${THEME_BACKGROUND}" title="跟随主题"
      ${themeActive ? "selected" : ""}></ui-color-swatch>
  `;

  const swatches = BACKGROUND_COLORS.map(
    (item) => `
      <ui-color-swatch value="${item.key}" color="${item.color}" title="${item.label}"
        ${current === item.key ? "selected" : ""}></ui-color-swatch>
    `
  ).join("");

  const customActive = current === CUSTOM_BACKGROUND;
  const custom = `
    <ui-color-swatch id="background-custom-swatch" value="${CUSTOM_BACKGROUND}" title="自定义玻璃底色"
      ${customActive ? "selected" : ""} ${customActive ? `color="${customColor}"` : ""}></ui-color-swatch>
  `;

  return theme + swatches + custom;
}

/**
 * 渲染单条滑块设置项（紧凑式）
 */
function renderSlider(id, label, min, max, step, value, suffix = "") {
  return settingsRow(label,
    `<ui-slider class="appearance-settings__slider" id="${id}" min="${min}" max="${max}" step="${step}" value="${value}" suffix="${suffix}" show-value></ui-slider>`,
    { forId: `${id}-input` },
  );
}

/**
 * 渲染壁纸网格（使用通用 <ui-wallpaper-card> 组件，传入壁纸数据）
 */
function renderWallpaperGrid() {
  const s = config.get();
  const current = s.wallpaper;
  const presets = getPresetWallpapers();
  const isColor = current?.type === WALLPAPER_TYPE.COLOR;
  const isPreset = current?.type === WALLPAPER_TYPE.PRESET;
  const lastColor = s.lastWallpaperColor;

  const cards = presets
    .map(
      (p) => `
        <ui-wallpaper-card variant="image" image="${p.url}" value="${p.name}"
          ${isPreset && current.value === p.name ? "selected" : ""}></ui-wallpaper-card>
      `
    )
    .join("");

  return `
    <div class="wallpaper-grid">
      <ui-wallpaper-card variant="color" ${lastColor ? `color="${lastColor}"` : ""} ${isColor ? "selected" : ""}></ui-wallpaper-card>
      ${cards}
      <ui-wallpaper-card variant="upload"></ui-wallpaper-card>
    </div>
    <input type="file" id="wallpaper-file-input" accept="image/*" hidden />
  `;
}

/** 外观面板主体 */
function renderAppearancePanel() {
  const s = config.get();
  return settingsSection("主题与颜色", [
    settingsRow("主题模式", '<ui-segmented-control id="settings-theme" aria-label="主题模式"></ui-segmented-control>'),
    settingsRow("强调色", `<div class="accent-swatches" role="group" aria-label="强调色">${renderAccentSwatches()}</div>`),
    renderSlider("text-secondary-brightness", "次要颜色亮度", 30, 90, 1, Math.round(s.textSecondaryBrightness * 100), "%"),
  ].join(""));
}

/** 窗口背景面板主体 */
function renderWallpaperPanel() {
  return settingsSection("窗口背景", settingsRow("壁纸与纯色背景", renderWallpaperGrid(), { wide: true }));
}

/** 玻璃效果面板主体 */
function renderGlassPanel() {
  const s = config.get();
  return settingsSection("玻璃效果", [
    settingsRow("玻璃底色", `<div class="background-swatches" role="group" aria-label="玻璃底色">${renderBackgroundSwatches()}</div>`),
    renderSlider("bg-opacity", "背景遮罩不透明度", 10, 95, 1, Math.round(s.bgOpacity * 100), "%"),
    renderSlider("panel-opacity", "导航与卡片不透明度", 10, 95, 1, Math.round(s.panelOpacity * 100), "%"),
    renderSlider("panel-blur", "导航与卡片磨砂强度", 0, 60, 1, s.panelBlur, "px"),
    renderSlider("card-opacity", "浮层不透明度", 10, 95, 1, Math.round(s.cardOpacity * 100), "%"),
  ].join(""));
}

/**
 * 打开颜色选择对话框（复用通用 openModal，使用子仓库 <ui-color-picker>）
 */
function openColorDialog({ initial = "#0ea5e9", onConfirm } = {}) {
  openModal({
    title: "选择颜色",
    size: "sm",
    body: `<ui-color-picker></ui-color-picker>`,
    footer: `
      <ui-button class="modal-cancel">取消</ui-button>
      <ui-button class="modal-confirm" variant="primary">应用</ui-button>
    `,
    onOpen: ({ root, close }) => {
      const picker = root.querySelector("ui-color-picker");
      picker?.setAttribute("value", initial);
      root.querySelector(".modal-confirm").addEventListener("click", () => {
        onConfirm?.(picker?.value);
        close();
      });
      root.querySelector(".modal-cancel").addEventListener("click", () => close());
    },
  });
}

/**
 * 同步壁纸卡片的选中态与颜色卡背景色（限定在容器 root 内）
 */
function syncWallpaperSelection(root = document) {
  const s = config.get();
  const current = s.wallpaper;
  const isColor = current?.type === WALLPAPER_TYPE.COLOR;
  const isPreset = current?.type === WALLPAPER_TYPE.PRESET;
  const lastColor = s.lastWallpaperColor;

  root.querySelectorAll("ui-wallpaper-card").forEach((card) => {
    const variant = card.getAttribute("variant");
    let selected = false;
    if (variant === "color") {
      selected = isColor;
      if (lastColor) {
        card.setAttribute("color", lastColor);
      } else {
        card.removeAttribute("color");
      }
    } else if (variant === "image") {
      selected = isPreset && current.value === card.getAttribute("value");
    }
    card.toggleAttribute("selected", selected);
  });
}

/**
 * 绑定壁纸卡片交互（限定在 root 内）
 *  - variant=image: 点击设为预设壁纸
 *  - variant=color: 点击打开颜色选择器
 *  - variant=upload: 点击触发文件上传
 */
function bindWallpaperCards(root) {
  root.querySelectorAll("ui-wallpaper-card").forEach((card) => {
    card.addEventListener("card-click", (e) => {
      const variant = card.getAttribute("variant");
      const value = e.detail?.value;
      if (variant === "image") {
        setWallpaper(WALLPAPER_TYPE.PRESET, value);
      } else if (variant === "color") {
        const s = config.get();
        const current = s.wallpaper;
        openColorDialog({
          initial: current?.type === WALLPAPER_TYPE.COLOR ? current.value : s.lastWallpaperColor || "#0ea5e9",
          onConfirm: (hex) => {
            if (!hex) return;
            config.set("lastWallpaperColor", hex, { immediate: true });
            setWallpaper(WALLPAPER_TYPE.COLOR, hex);
          },
        });
      } else if (variant === "upload") {
        const input = root.querySelector("#wallpaper-file-input");
        input?.click();
      }
    });
  });

  const fileInput = root.querySelector("#wallpaper-file-input");
  const handleUpload = (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    if (window.__TAURI__?.core?.invoke) {
      saveCustomWallpaper(file).catch((err) => console.error("[settings] 保存自定义壁纸失败", err));
    } else {
      reader.onload = () => setWallpaper(WALLPAPER_TYPE.CUSTOM, reader.result);
      reader.readAsDataURL(file);
    }
    event.target.value = "";
  };
  if (fileInput) fileInput.addEventListener("change", handleUpload);
}

/** 更新主题选项高亮状态 */
/** 更新强调色高亮状态 */
function updateAccentActive(root, key) {
  root.querySelectorAll(".accent-swatches ui-color-swatch").forEach((swatch) => {
    swatch.toggleAttribute("selected", swatch.value === key);
  });
}

/** 更新背景色高亮状态 */
function updateBackgroundActive(root, key) {
  root.querySelectorAll(".background-swatches ui-color-swatch").forEach((swatch) => {
    swatch.toggleAttribute("selected", swatch.value === key);
  });
  updateCustomBackgroundSwatch(root);
}

/** 自定义背景色块在选中后展示当前颜色 */
function updateCustomBackgroundSwatch(root) {
  const swatch = root.querySelector("#background-custom-swatch");
  if (!swatch) return;
  const { backgroundColor, customBackgroundColor } = config.get();
  if (backgroundColor === CUSTOM_BACKGROUND) {
    swatch.setAttribute("color", customBackgroundColor);
  } else {
    swatch.removeAttribute("color");
  }
}

/**
 * 绑定设置页交互，并在离开页面时解除配置订阅。
 */
export function bindEvents() {
  const root = document.querySelector(".appearance-settings");
  bindSettingsSearch(root, document.querySelector("#titlebar-actions [data-settings-search]"));
  const theme = root.querySelector("#settings-theme");
  theme.options = [{ value: "light", label: "亮色" }, { value: "dark", label: "暗色" }];
  theme.value = config.get().theme;
  theme.addEventListener("change", () => setTheme(theme.value));
  bindWallpaperCards(root);

  const btnOpenDir = root.querySelector("#btn-open-settings-dir");
  if (btnOpenDir) {
    btnOpenDir.addEventListener("click", () => {
      const { invoke } = window.__TAURI__?.core ?? {};
      if (typeof invoke === "function") {
        invoke("open_settings_dir").catch((err) =>
          console.error("[settings] 打开配置目录失败", err)
        );
      }
    });
  }

  root.querySelector("#btn-reset-settings")?.addEventListener("click", () => {
    resetAppearance();
    updateAccentActive(root, DEFAULT_SETTINGS.accent);
    updateBackgroundActive(root, DEFAULT_SETTINGS.backgroundColor);
    const defaults = {
      "bg-opacity": Math.round(DEFAULT_SETTINGS.bgOpacity * 100),
      "panel-opacity": Math.round(DEFAULT_SETTINGS.panelOpacity * 100),
      "panel-blur": DEFAULT_SETTINGS.panelBlur,
      "card-opacity": Math.round(DEFAULT_SETTINGS.cardOpacity * 100),
      "text-secondary-brightness": Math.round(DEFAULT_SETTINGS.textSecondaryBrightness * 100),
    };
    Object.entries(defaults).forEach(([id, value]) => {
      const slider = root.querySelector(`#${id}`);
      if (slider) slider.value = String(value);
    });
    syncWallpaperSelection(root);
  });

  root.querySelectorAll(".accent-swatches ui-color-swatch").forEach((swatch) => {
    if (swatch.id === "accent-custom-swatch") return; // 自定义色块由 RGB 选择器处理
    swatch.addEventListener("change", () => {
      config.set("accent", swatch.value, { immediate: true });
      updateAccentActive(root, swatch.value);
    });
  });

  // 自定义强调色：点击弹出 RGB 颜色选择器
  const customSwatch = root.querySelector("#accent-custom-swatch");
  if (customSwatch) {
    customSwatch.addEventListener("change", () => {
      openColorDialog({
        initial: config.get().customAccent,
        onConfirm: (hex) => {
          if (!hex) return;
          config.set("customAccent", hex, { immediate: true });
          config.set("accent", CUSTOM_ACCENT, { immediate: true });
          updateAccentActive(root, CUSTOM_ACCENT);
          customSwatch.setAttribute("color", hex);
        },
      });
    });
  }

  root.querySelectorAll(".background-swatches ui-color-swatch").forEach((swatch) => {
    if (swatch.id === "background-custom-swatch") return; // 自定义色块由颜色选择器处理
    swatch.addEventListener("change", () => {
      config.set("backgroundColor", swatch.value, { immediate: true });
      updateBackgroundActive(root, swatch.value);
    });
  });

  // 自定义背景色：点击弹出 RGB 颜色选择器
  const backgroundCustomSwatch = root.querySelector("#background-custom-swatch");
  if (backgroundCustomSwatch) {
    backgroundCustomSwatch.addEventListener("change", () => {
      openColorDialog({
        initial: config.get().customBackgroundColor,
        onConfirm: (hex) => {
          if (!hex) return;
          config.patch(
            { customBackgroundColor: hex, backgroundColor: CUSTOM_BACKGROUND },
            { immediate: true }
          );
          updateBackgroundActive(root, CUSTOM_BACKGROUND);
          backgroundCustomSwatch.setAttribute("color", hex);
        },
      });
    });
  }

  // 初始同步壁纸卡片选中态
  syncWallpaperSelection(root);

  // 配置变化时同步高亮状态（主题 / 强调色 / 背景 / 壁纸）
  const unsubConfig = config.subscribe((key) => {
    if (key === "theme") theme.value = config.get().theme;
    if (key === "accent") updateAccentActive(root, config.get().accent);
    if (key === "backgroundColor") updateBackgroundActive(root, config.get().backgroundColor);
    if (key === "customBackgroundColor") updateCustomBackgroundSwatch(root);
    if (key === "wallpaper") syncWallpaperSelection(root);
  });

  // 玻璃效果滑块
  const bindSlider = (id, percent, key) => {
    const slider = root.querySelector(`#${id}`);
    if (!slider) return;
    slider.querySelector("input").id = `${id}-input`;
    slider.addEventListener("input", () => {
      const v = Number(slider.value);
      config.set(key, percent ? v / 100 : v);
    });
  };
  bindSlider("bg-opacity", true, "bgOpacity");
  bindSlider("panel-opacity", true, "panelOpacity");
  bindSlider("panel-blur", false, "panelBlur");
  bindSlider("card-opacity", true, "cardOpacity");
  bindSlider("text-secondary-brightness", true, "textSecondaryBrightness");

  return unsubConfig;
}

export function render() {
  return `
    <section class="appearance-settings ui-settings-layout" aria-label="外观设置">
      <div class="ui-settings-toolbar">
        <div class="ui-settings-toolbar__actions">
          <ui-button id="btn-open-settings-dir" variant="secondary" size="sm">
            <i class="ri-folder-open-line" slot="icon" aria-hidden="true"></i>打开配置文件目录
          </ui-button>
          <ui-button id="btn-reset-settings" variant="secondary" size="sm">
            <i class="ri-refresh-line" slot="icon" aria-hidden="true"></i>恢复默认设置
          </ui-button>
        </div>
      </div>
      ${renderAppearancePanel()}
      ${renderWallpaperPanel()}
      ${renderGlassPanel()}
    </section>`;
}
