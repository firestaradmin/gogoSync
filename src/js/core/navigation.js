/** 侧边栏导航与页面激活状态。 */

import { navigate, getActiveRoute, getRoutes } from "./router.js";

let lastSettingsPage = "settings";

function syncActive(navEl, path) {
  const previousSettings = navEl.querySelector(".ui-sidebar-keen__disclosure");
  const summaryFocused = document.activeElement === previousSettings?.querySelector("summary");
  const focusItem = previousSettings?.contains(document.activeElement)
    ? document.activeElement.closest("ui-nav-item")
    : null;
  const routes = getRoutes();
  const mainPath = routes.find((route) => route.path === path)?.navParent ?? path;
  const groups = new Map();
  const bottom = [];
  for (const route of routes) {
    if (route.showInNav === false) continue;
    const item = {
      value: route.path,
      label: route.title,
      icon: route.icon,
      active: route.path === mainPath,
    };
    if (route.navPosition === "bottom") {
      bottom.push(item);
    } else {
      if (!groups.has(route.navGroup)) groups.set(route.navGroup, []);
      groups.get(route.navGroup).push(item);
    }
  }
  const currentSettings = bottom.find(({ active }) => active);
  if (currentSettings) lastSettingsPage = currentSettings.value;
  navEl.items = [
    ...Array.from(groups, ([title, items]) => title ? [{ type: "group", title }, ...items] : items).flat(),
    ...(bottom.length ? [
      { type: "divider", position: "bottom" },
      {
        type: "disclosure",
        label: "设置",
        icon: "ri-settings-3-line",
        position: "bottom",
        items: bottom,
        open: Boolean(currentSettings) && (previousSettings?.open || !previousSettings?.hasAttribute("data-active")),
      },
    ] : []),
  ];
  if (summaryFocused) {
    navEl.querySelector(".ui-sidebar-keen__disclosure > summary")?.focus();
  } else if (focusItem) {
    [...navEl.querySelectorAll(".ui-sidebar-keen__disclosure ui-nav-item")]
      .find((item) => item.value === focusItem.value)?.querySelector("button")?.focus();
  }
}

/** 初始化左侧导航。 */
export function initNavigation() {
  const nav = document.getElementById("sidebar-keen");
  if (nav) {
    syncActive(nav, getActiveRoute?.());
    nav.addEventListener("click", (event) => {
      const summary = event.target.closest(".ui-sidebar-keen__disclosure > summary");
      if (!summary || summary.parentElement.hasAttribute("data-active")) return;
      event.preventDefault();
      navigate(lastSettingsPage);
    });
    nav.addEventListener("select", (event) => {
      const value = event.detail?.value;
      if (value && navigate(value) === false) syncActive(nav, getActiveRoute());
    });
  }

  document.addEventListener("routechange", (event) => {
    const path = event.detail?.path;
    if (nav) syncActive(nav, path);
  });
}
