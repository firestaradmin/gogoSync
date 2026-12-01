/**
 * settings.js - 设置视图
 * 以「中央弹窗（tab 标签页）」呈现：外观 / 窗口背景 / 玻璃效果 三个标签，
 * 其中外观/背景/玻璃各对应一段面板；弹窗脚注提供「打开配置文件目录」与「恢复默认设置」。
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
import { renderPanel } from "../components/panel.js";
import { openModal } from "../components/modal.js";
import { getPresetWallpapers, setWallpaper, saveCustomWallpaper } from "../core/wallpaper.js";

/** 设置标签页列表（<ui-tabs> items） */
const SETTINGS_TABS = [
  { value: "appearance", label: "外观", icon: "ri-sun-line" },
  { value: "wallpaper", label: "窗口背景", icon: "ri-image-line" },
  { value: "glass", label: "玻璃效果", icon: "ri-window-2-line" },
];

/**
 * 渲染主题选项卡片
 */
function renderThemeOptions() {
  const current = config.get().theme;
  const options = [
    { key: "light", label: "亮色", previewClass: "theme-option__preview--light", icon: "ri-sun-line" },
    { key: "dark", label: "暗色", previewClass: "theme-option__preview--dark", icon: "ri-moon-line" },
  ];

  return options
    .map(
      (opt) => `
        <div class="theme-option ${current === opt.key ? "is-active" : ""}"
             data-theme-key="${opt.key}">
          <div class="theme-option__preview ${opt.previewClass}"></div>
          <span class="${opt.icon}"></span>
          <span>${opt.label}</span>
        </div>
      `
    )
    .join("");
}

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
  return `
    <div class="setting-item">
      <label class="setting-item__label" for="${id}">
        <span>${label}</span>
      </label>
      <ui-slider id="${id}" label="" min="${min}" max="${max}" step="${step}" value="${value}" suffix="${suffix}" show-value></ui-slider>
    </div>
  `;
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
  return renderPanel({
    title: "外观",
    desc: "切换明暗模式与主色调，塑造整体视觉风格",
    content: `
      <div class="setting-block">
        <h4 class="setting-block__title">主题模式</h4>
        <div class="theme-switcher">
          ${renderThemeOptions()}
        </div>
      </div>

      <div class="setting-block">
        <h4 class="setting-block__title">强调色</h4>
        <div class="accent-swatches">
          ${renderAccentSwatches()}
        </div>
      </div>

      <div class="setting-block">
        <h4 class="setting-block__title">次要颜色</h4>
        <div class="setting-grid">
          ${renderSlider("text-secondary-brightness", "亮度", 30, 90, 1, Math.round(s.textSecondaryBrightness * 100), "%")}
        </div>
      </div>
    `,
  });
}

/** 窗口背景面板主体 */
function renderWallpaperPanel() {
  return renderPanel({
    title: "窗口背景",
    desc: "为窗口选择背景图片或纯色，与玻璃底色相互独立",
    content: renderWallpaperGrid(),
  });
}

/** 玻璃效果面板主体 */
function renderGlassPanel() {
  const s = config.get();
  return renderPanel({
    title: "玻璃效果",
    desc: "调整玻璃底色与各层表面的透明度、磨砂强度",
    content: `
      <div class="setting-block">
        <h4 class="setting-block__title">玻璃底色</h4>
        <div class="background-swatches">
          ${renderBackgroundSwatches()}
        </div>
      </div>

      <div class="setting-block">
        <h4 class="setting-block__title">背景遮罩</h4>
        <div class="setting-grid">
          ${renderSlider("bg-opacity", "背景不透明度", 10, 95, 1, Math.round(s.bgOpacity * 100), "%")}
        </div>
      </div>

      <div class="setting-block">
        <h4 class="setting-block__title">导航与卡片</h4>
        <div class="setting-grid">
          ${renderSlider("panel-opacity", "面板不透明度", 10, 95, 1, Math.round(s.panelOpacity * 100), "%")}
          ${renderSlider("panel-blur", "磨砂强度", 0, 60, 1, s.panelBlur, "px")}
        </div>
      </div>

      <div class="setting-block">
        <h4 class="setting-block__title">浮层</h4>
        <div class="setting-grid">
          ${renderSlider("card-opacity", "浮层不透明度", 10, 95, 1, Math.round(s.cardOpacity * 100), "%")}
        </div>
      </div>
    `,
  });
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
function updateThemeActive(root, key) {
  root.querySelectorAll(".theme-option").forEach((opt) => {
    opt.classList.toggle("is-active", opt.dataset.themeKey === key);
  });
}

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
 * 绑定设置弹窗内的交互（root 为弹窗内容容器）
 * @returns {Function} 清理函数（关闭弹窗时调用，释放配置订阅等全局监听）
 */
function wireSettingsModal(root) {
  const tabs = root.querySelector("#settings-tabs");
  if (tabs) {
    tabs.items = SETTINGS_TABS;
    tabs.value = "appearance";
    tabs.addEventListener("select", (e) => {
      const value = e.detail?.value;
      root.querySelectorAll(".settings-tab-body").forEach((panel) => {
        panel.classList.toggle("is-hidden", panel.dataset.panel !== value);
      });
    });
  }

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
    updateThemeActive(root, DEFAULT_SETTINGS.theme);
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

  root.querySelectorAll(".theme-option").forEach((opt) => {
    opt.addEventListener("click", () => {
      const key = opt.dataset.themeKey;
      setTheme(key);
      updateThemeActive(root, key);
    });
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
    if (key === "theme") updateThemeActive(root, config.get().theme);
    if (key === "accent") updateAccentActive(root, config.get().accent);
    if (key === "backgroundColor") updateBackgroundActive(root, config.get().backgroundColor);
    if (key === "customBackgroundColor") updateCustomBackgroundSwatch(root);
    if (key === "wallpaper") syncWallpaperSelection(root);
  });

  // 玻璃效果滑块
  const bindSlider = (id, percent, key) => {
    const slider = root.querySelector(`#${id}`);
    if (!slider) return;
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

  return () => {
    unsubConfig();
  };
}

/**
 * 打开设置弹窗
 */
export function openSettingsModal() {
  let cleanup;
  openModal({
    title: "设置",
    size: "md",
    body: `
      <div class="settings-tabs">
        <ui-tabs id="settings-tabs"></ui-tabs>
        <div class="settings-tab-body" data-panel="appearance" role="tabpanel">${renderAppearancePanel()}</div>
        <div class="settings-tab-body is-hidden" data-panel="wallpaper" role="tabpanel">${renderWallpaperPanel()}</div>
        <div class="settings-tab-body is-hidden" data-panel="glass" role="tabpanel">${renderGlassPanel()}</div>
      </div>
    `,
    footer: `
      <ui-button id="btn-open-settings-dir" variant="secondary">
        <span class="ri-folder-open-line" slot="icon"></span>
        <span>打开配置文件目录</span>
      </ui-button>
      <ui-button id="btn-reset-settings" variant="secondary">
        <span class="ri-refresh-line" slot="icon"></span>
        <span>恢复默认设置</span>
      </ui-button>
    `,
    onOpen: ({ root }) => {
      cleanup = wireSettingsModal(root);
    },
    onClose: () => cleanup?.(),
  });
}
