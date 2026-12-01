/**
 * window.js - 无边框窗口控制
 * 负责最大化、最小化、关闭、缩放等操作
 * 跨 Windows / Linux 平台，通过 Tauri 窗口 API 实现
 * 窗口拖拽由组件自研实现（kit 的 utils/window-drag.js → startDragging 原生移动循环）；
 * 系统 Snap（拖到屏幕顶/边半屏/最大化）需宿主 Rust 端补窗口样式，
 * 见 examples/demo-keen/src-tauri/src/lib.rs 的 enable_window_snap()。
 */

/**
 * 获取当前窗口对象（Tauri 环境）
 * 在非 Tauri 环境返回 null，用于浏览器调试降级
 */
function getWindow() {
  const { getCurrentWindow } = window.__TAURI__?.window ?? {};
  return typeof getCurrentWindow === "function" ? getCurrentWindow() : null;
}

/**
 * 判断当前是否运行在 Linux 桌面环境
 * 通过 User-Agent 检测（与 clash-verge-rev 一致）
 */
export function isLinux() {
  const platform = navigator.userAgentData?.platform || navigator.platform || navigator.userAgent || "";
  return /linux/i.test(platform) && !/android/i.test(platform);
}

/**
 * 启动窗口缩放拖拽（Linux 无边框窗口下用于四边/四角缩放）
 * @param {string} direction Tauri ResizeDirection："North" | "NorthEast" | "East" | ... | "NorthWest"
 */
export function startResizeDragging(direction) {
  const win = getWindow();
  if (!win) return;
  win
    .startResizeDragging(direction)
    .catch((err) => console.error("[window] 缩放拖拽失败", err));
}

/**
 * 最小化窗口
 */
export async function minimize() {
  const win = getWindow();
  if (!win) return;
  await win.minimize().catch((err) => console.error("[window] 最小化失败", err));
}

/**
 * 最大化 / 还原窗口
 */
export async function toggleMaximize() {
  const win = getWindow();
  if (!win) return;
  await win.toggleMaximize().catch((err) => console.error("[window] 最大化失败", err));
}

/**
 * 关闭窗口
 */
export async function close() {
  const win = getWindow();
  if (!win) return;
  await win.close().catch((err) => console.error("[window] 关闭失败", err));
}

/**
 * 是否为全屏状态
 */
export async function isFullscreen() {
  const win = getWindow();
  if (!win) return false;
  return win.isFullscreen().catch(() => false);
}

/**
 * 切换全屏
 */
export async function toggleFullscreen() {
  const win = getWindow();
  if (!win) return;
  await win
    .setFullscreen(!(await win.isFullscreen()))
    .catch((err) => console.error("[window] 全屏切换失败", err));
}

/**
 * 是否处于最大化状态
 */
export async function isMaximized() {
  const win = getWindow();
  if (!win) return false;
  return win.isMaximized().catch(() => false);
}

/**
 * 根据最大化状态切换圆角
 * 最大化时取消圆角，铺满屏幕
 */
export async function syncRoundedCorners() {
  const app = document.getElementById("app");
  if (!app) return;
  const maximized = await isMaximized();
  app.classList.toggle("is-maximized", maximized);
}

/**
 * 初始化窗口控制
 * 绑定标题栏动作按钮、双击最大化、Linux 缩放句柄，
 * 并根据最大化状态切换图标与圆角
 */
export function initWindowControls() {
  const linux = isLinux();
  if (linux) {
    document.documentElement.classList.add("platform-linux");
  }

  // 标题栏拖拽与双击最大化已由极简组件 <ui-titlebar-keen>（子仓库）负责：
  //   - 拖拽：组件自研实现（utils/window-drag.js → startDragging 原生移动循环）
  //   - 双击标题栏 → 触发 maximize 事件
  const titlebar = document.getElementById("titlebar");
  const sidebar = document.getElementById("sidebar-keen");

  if (titlebar) {
    // 双击标题栏最大化/还原
    titlebar.addEventListener("maximize", () => toggleMaximize());

    // 内置窗口控制按钮：点击时组件派发 window-control 事件，逻辑在此绑定
    const winControlMap = {
      minimize,
      toggleMaximize,
      close,
    };
    titlebar.addEventListener("window-control", (e) => {
      const fn = winControlMap[e.detail?.action];
      if (fn) fn();
    });
  }

  // 侧边栏顶部拖拽区双击 → 最大化/还原（与标题栏对齐）
  if (sidebar) {
    sidebar.addEventListener("maximize", () => toggleMaximize());
  }

  // 标题栏左侧测试按钮（占位）：点击逻辑由宿主自行扩展
  ["btn-test-1", "btn-test-2"].forEach((id) => {
    document.getElementById(id)?.addEventListener("click", () => {
      console.log(`[window] 标题栏测试按钮被点击：${id}`);
    });
  });

  // 绑定窗口缩放手柄（全平台，调用原生 startResizeDragging）
  //
  // WebKitGTK 缺陷：在 pointerdown 内同步调用 startResizeDragging 会开启原生 GTK
  // resize 抓取，结束后 WebKitGTK 仍残留上一次 pointer 抓取状态，导致下一次
  // 「标题栏拖拽 / 缩放」的首个 mousedown 被吞掉（需再点一次才生效）。
  // 解决：
  // 1) 使用原生 mousedown（而非 pointerdown）触发——GTK 的拖拽抓取基于原生
  //    鼠标事件，pointerdown 可能不被 GTK 正确识别；
  // 2) 把原生 resize 的发起延迟到本轮事件循环之后（setTimeout 0），
  //    让 mousedown 的捕获/冒泡与指针状态完全结束，避免与原生抓取相互覆盖。
  document.querySelectorAll(".window-resize-handle").forEach((handle) => {
    handle.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const direction = handle.dataset.resizeDirection;
      if (!direction) return;
      setTimeout(() => {
        if (e.target.isConnected) startResizeDragging(direction);
      }, 0);
    });
  });

  // 维护外部 #app 状态类（圆角/布局）并同步标题栏最大化图标
  const refresh = async () => {
    const maximized = await isMaximized();
    const app = document.getElementById("app");
    app?.classList.toggle("is-maximized", maximized);
    titlebar?.setMaximized?.(maximized);
  };

  // 初始化状态
  refresh();

  const win = getWindow();
  // 优先使用 Tauri 原生 resize 事件，更精确
  if (win?.onResized) {
    win.onResized(() => refresh());
  }
  // 兜底：浏览器窗口 resize（非 Tauri 调试环境）
  window.addEventListener("resize", refresh);
}
