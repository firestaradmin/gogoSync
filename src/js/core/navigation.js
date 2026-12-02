/**
 * navigation.js - 导航管理
 * 管理左侧 <ui-sidebar-keen> 顶部的主要界面切换器、常驻导航项与路由同步。
 * <ui-topic-menu-button> 切换主页 / 控件 / 卡片等主要界面；设置继续固定在侧边栏底部。
 */

import { navigate, getActiveRoute, getRoutes } from "./router.js";
import { openSettingsModal } from "../features/settings.js";

let topicMenu = null;
let lastMainPath = null;

/** 底部常驻项：设置作为弹窗打开（不再路由为页面），点击由 select 拦截。 */
const BOTTOM_ITEMS = [
  { value: "settings", label: "设置", icon: "ri-settings-3-line", position: "bottom" },
];

/** 返回可从顶部主题菜单切换的主要界面（排除设置等 bottom 辅助入口）。 */
function getMainRoutes() {
  return getRoutes().filter(
    (route) => route.showInNav !== false && route.navPosition !== "bottom",
  );
}

/** 创建并配置唯一的主要界面切换按钮。 */
function ensureTopicMenu() {
  if (topicMenu) return topicMenu;

  topicMenu = document.createElement("ui-topic-menu-button");
  topicMenu.id = "topic-menu-button";
  topicMenu.setAttribute("placeholder", "选择主要界面");
  topicMenu.items = getMainRoutes().map((route) => ({
    value: route.path,
    label: route.title,
    icon: route.icon,
  }));
  topicMenu.addEventListener("select", (event) => {
    if (event.detail?.value && navigate(event.detail.value) === false) {
      topicMenu.value = lastMainPath;
    }
  });
  return topicMenu;
}

/**
 * 同步主题菜单与 sidebar-keen 的导航激活态并重渲染。
 * 设置页不属于主题菜单，进入设置时保留上一次主要界面名称。
 */
function syncActive(navEl, path) {
  const routes = getRoutes();
  const top = routes.filter((route) => route.showInNav !== false && route.navPosition !== "bottom");
  const bottom = BOTTOM_ITEMS;
  const mainPath = routes.find((route) => route.path === path)?.navParent ?? path;
  const mainRoute = top.find((route) => route.path === mainPath);
  const switcher = ensureTopicMenu();

  if (mainRoute) {
    lastMainPath = mainRoute.path;
    switcher.value = mainRoute.path;
  } else if (lastMainPath) {
    switcher.value = lastMainPath;
  }

  navEl.items = [
    switcher,
    ...top.map((route) => ({
      value: route.path,
      label: route.title,
      icon: route.icon,
      active: route.path === mainPath,
    })),
    ...(bottom.length ? [{ type: "divider", position: "bottom" }] : []),
    ...bottom.map((route) => ({
      value: route.value,
      label: route.label,
      icon: route.icon,
      active: false,
      position: "bottom",
    })),
  ];
}

/** 初始化左侧导航及顶部主要界面切换器。 */
export function initNavigation() {
  const nav = document.getElementById("sidebar-keen");
  if (nav) {
    syncActive(nav, getActiveRoute?.());
    nav.addEventListener("select", (event) => {
      const value = event.detail?.value;
      if (value === "settings") {
        openSettingsModal();
        // 设置是弹窗、不占导航激活态：恢复到当前主要界面（设置项不保持选中）
        syncActive(nav, getActiveRoute());
        return;
      }
      if (value && navigate(value) === false) syncActive(nav, getActiveRoute());
    });
  }

  document.addEventListener("routechange", (event) => {
    const path = event.detail?.path;
    if (nav) syncActive(nav, path);
  });
}
