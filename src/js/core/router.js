/**
 * router.js - 轻量视图路由
 * 负责侧边栏导航切换与内容区渲染
 */

/** 注册的路由表 */
const routes = [];

/** 当前激活路由 */
let activeRoute = null;

/** 当前视图的清理函数（由 bindEvents 返回，切换路由时调用） */
let activeCleanup = null;
let navigationGuard = null;
let pendingEdits = null;
let navigationSeq = 0;

/** Intercept navigation away from the current view until it calls proceed. */
export function guardNavigation(guard, hasPendingEdits) {
  navigationGuard = guard;
  pendingEdits = hasPendingEdits;
}

export function hasPendingEdits() {
  return pendingEdits?.() ?? false;
}

/**
 * 注册一个路由
 * @param {Object} route { path, title, subtitle, icon, render }
 */
export function registerRoute(route) {
  const index = routes.findIndex((item) => item.path === route.path);
  if (index >= 0) routes[index] = route;
  else routes.push(route);
}

/** 返回路由元数据快照，供导航和其他宿主模块使用。 */
export function getRoutes() {
  return routes.slice();
}

/**
 * 切换到指定路由
 * @param {string} path
 * @param {Object} [params] 传给视图的导航参数
 */
export function navigate(path, params) {
  const route = routes.find((r) => r.path === path);
  if (!route) {
    console.warn(`[router] 路由不存在: ${path}`);
    return;
  }
  const guard = navigationGuard;
  if (guard && !guard(() => {
    if (navigationGuard !== guard) return;
    navigationGuard = null;
    navigate(path, params);
  })) return false;
  navigationGuard = null;
  pendingEdits = null;

  // 清理上一个视图绑定的事件与订阅，避免监听器泄漏
  if (typeof activeCleanup === "function") {
    try {
      activeCleanup();
    } catch (err) {
      console.error("[router] 清理上个视图失败", err);
    }
    activeCleanup = null;
  }

  activeRoute = path;
  const seq = ++navigationSeq;

  const renderResolved = (resolved) => {
    if (seq !== navigationSeq) return;
    const windowTitle = resolved.windowTitle?.(params) ?? resolved.title;
    const titlePrefix = typeof resolved.titlePrefix === "function" ? resolved.titlePrefix(params) : resolved.titlePrefix;
    const fullTitle = titlePrefix ? `${titlePrefix} / ${windowTitle}` : windowTitle;
    document.title = fullTitle;
    const titlebarActions = document.getElementById("titlebar-actions");
    if (titlebarActions) titlebarActions.innerHTML = resolved.titlebarActions?.(params) ?? "";
    const titlebarLabel = document.querySelector(".titlebar-page-title");
    if (titlebarLabel) {
      titlebarLabel.textContent = windowTitle;
      titlebarLabel.title = fullTitle;
      if (titlePrefix) {
        const clickable = typeof resolved.onTitlePrefixClick === "function";
        const prefix = document.createElement(clickable ? "button" : "span");
        prefix.className = clickable ? "titlebar-page-title__prefix titlebar-page-title__prefix--link" : "titlebar-page-title__prefix";
        if (clickable) {
          prefix.type = "button";
          prefix.title = `返回 ${titlePrefix}`;
          prefix.addEventListener("click", () => resolved.onTitlePrefixClick(params));
        }
        prefix.textContent = `${titlePrefix} / `;
        const current = document.createElement("span");
        current.className = "titlebar-page-title__current";
        current.textContent = windowTitle;
        titlebarLabel.replaceChildren(prefix, current);
      }
    }

    const body = document.getElementById("content-body");
    if (body) {
      const viewContent =
        typeof resolved.render === "function" ? resolved.render(params) : "";
      const actions =
        typeof resolved.headerActions === "function" ? resolved.headerActions(params) : "";
      const header = resolved.subtitle || actions ? `
      <header class="content__header">
        ${resolved.subtitle ? `<p class="content__subtitle">${resolved.subtitle}</p>` : ""}
        ${actions ? `<div class="content__header-actions">${actions}</div>` : ""}
      </header>` : "";
      body.innerHTML = header + viewContent;
    }

    if (typeof resolved.bindEvents === "function") {
      activeCleanup = resolved.bindEvents(params) ?? null;
    }
  };

  // 通知外部（如左侧导航 ui-sidebar-keen）同步激活态
  document.dispatchEvent(new CustomEvent("routechange", {
    detail: { path },
  }));

  // 懒加载路由：按需动态 import 视图模块（避免调试路由进入生产主包）
  if (typeof route.load === "function") {
    const body = document.getElementById("content-body");
    const titlebarActions = document.getElementById("titlebar-actions");
    if (titlebarActions) titlebarActions.innerHTML = "";
    if (body) body.innerHTML = "";
    void Promise.resolve(route.load()).then((mod) => {
      if (seq !== navigationSeq) return;
      renderResolved({
        ...route,
        render: mod.render ?? route.render,
        bindEvents: mod.bindEvents ?? route.bindEvents,
        titlebarActions: mod.titlebarActions ?? route.titlebarActions,
        headerActions: mod.headerActions ?? route.headerActions,
      });
    }).catch((err) => {
      if (seq !== navigationSeq) return;
      console.error(`[router] 懒加载路由失败: ${path}`, err);
      const bodyEl = document.getElementById("content-body");
      if (bodyEl) {
        const p = document.createElement("p");
        p.className = "projects-feedback is-error";
        p.textContent = `无法载入页面：${err?.message ?? err}`;
        bodyEl.replaceChildren(p);
      }
    });
    return;
  }

  renderResolved(route);
}

/**
 * 获取当前激活路由
 */
export function getActiveRoute() {
  return activeRoute;
}
