/**
 * sidebar.js - 左侧导航栏控制（适配全高 <ui-sidebar-keen> 组件）
 * 折叠/展开/宽度拖拽（含拖过阈值折入图标栏）均由子仓库组件 <ui-sidebar-keen> 内部负责；
 * 本模块负责：
 *   - 抹平折叠/展开时的外部状态（#app 的 is-sidebar-collapsed 类）；
 *   - 侧栏开关和应用标识在侧栏头部与标题栏之间的布局；
 *   - 宽度与折叠状态持久化（组件不持久化，宿主经 localStorage 存，启动恢复）。
 */

/** 侧边栏状态本地存储键（仅浏览器预览可用；Tauri 下同样走 localStorage 简单路径） */
const STATE_KEY = "gogosync:sidebar-state";

/** 读取上次的宽度与折叠状态；无记录或损坏返回 null。 */
function loadState() {
  try {
    return JSON.parse(localStorage.getItem(STATE_KEY)) ?? null;
  } catch {
    return null;
  }
}

/** 写入宽度（展开宽度记忆）、折叠状态与形态（rail 图标栏 / hidden 隐藏）。 */
function saveState(sidebar) {
  try {
    localStorage.setItem(
      STATE_KEY,
      JSON.stringify({
        width: sidebar.width,
        collapsed: sidebar.collapsed,
        form: sidebar.collapsedForm ?? undefined,
      }),
    );
  } catch {
    /* 存储不可用（隐私模式等）时静默降级 */
  }
}

/** 获取 <ui-sidebar-keen> 组件 */
function getSidebar() {
  return document.getElementById("sidebar-keen");
}

/** 侧栏开关 */
function getToggleButton() {
  return document.getElementById("btn-sidebar-toggle");
}

/** 依据折叠状态切换按钮图标（展开中显示“收起”，折叠后显示“展开”） */
function syncToggleButtonIcon(collapsed) {
  const icon = getToggleButton()?.querySelector("i");
  const button = getToggleButton();
  if (icon) icon.className = "ri-side-bar-line";
  button?.setAttribute("aria-expanded", String(!collapsed));
  if (button) button.setAttribute("title", collapsed ? "展开侧边栏" : "收起侧边栏");
  const control = button?.querySelector("button");
  control?.setAttribute("aria-expanded", String(!collapsed));
  control?.setAttribute("aria-controls", "sidebar-keen");
  control?.setAttribute("aria-label", collapsed ? "展开侧边栏" : "收起侧边栏");
}

/**
 * 折叠侧边栏
 */
export function collapse() {
  getSidebar()?.collapse();
  document.getElementById("app")?.classList.add("is-sidebar-collapsed");
  syncToggleButtonIcon(true);
}

/**
 * 展开侧边栏
 */
export function expand() {
  getSidebar()?.expand();
  document.getElementById("app")?.classList.remove("is-sidebar-collapsed");
  syncToggleButtonIcon(false);
}

/**
 * 切换侧边栏折叠/展开
 */
export function toggle() {
  const sb = getSidebar();
  if (!sb) return;
  if (sb.collapsed) {
    expand();
  } else {
    collapse();
  }
}

/**
 * 初始化侧边栏：恢复上次宽度和折叠态，绑定侧栏开关，
 * 并监听组件 toggle / resize 事件同步外部状态与持久化。
 */
export function initSidebar() {
  const sb = getSidebar();
  if (sb) {
    const sidebarHeader = document.getElementById("sidebar-header");
    const brand = sidebarHeader.querySelector(".app-brand");
    const button = getToggleButton();
    const titlebarSlot = document.getElementById("titlebar-brand-slot");
    const syncHeader = () => {
      const toggleSlot = sb.collapsedForm === "hidden" ? titlebarSlot : sidebarHeader;
      const brandSlot = sb.collapsed ? titlebarSlot : sidebarHeader;
      if (button.parentElement !== toggleSlot) {
        const focused = button.contains(document.activeElement);
        toggleSlot.prepend(button);
        if (focused) button.focus();
      }
      if (brand.parentElement !== brandSlot) brandSlot.append(brand);
    };
    // 恢复上次状态（先宽度后折叠，保证展开宽度记忆正确；形态按上次记录还原——
    // 按钮折叠为 hidden，拖拽吸入为 rail）
    const saved = loadState();
    if (saved && Number.isFinite(saved.width) && saved.width > 0) sb.setWidth(saved.width);
    if (saved?.collapsed) sb.collapse(saved.form === "rail" ? "rail" : undefined);
    syncToggleButtonIcon(sb.collapsed);
    syncHeader();

    sb.addEventListener("toggle", (e) => {
      const collapsed = !!e.detail?.collapsed;
      document.getElementById("app")?.classList.toggle("is-sidebar-collapsed", collapsed);
      syncToggleButtonIcon(collapsed);
      syncHeader();
      saveState(sb);
    });

    // 拖拽调宽时 resize 高频触发，节流写存储
    let saveTimer = 0;
    sb.addEventListener("resize", () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => saveState(sb), 120);
    });
  }

  getToggleButton()?.addEventListener("click", toggle);
}
