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

  // 通知外部（如左侧导航 ui-sidebar-keen）同步激活态
  document.dispatchEvent(new CustomEvent("routechange", {
    detail: { path },
  }));

  // 渲染视图内容（标题/子标题随视图内容一起渲染到 content-body）
  const body = document.getElementById("content-body");
  if (body) {
    const viewContent =
      typeof route.render === "function" ? route.render(params) : "";
    const actions =
      typeof route.headerActions === "function" ? route.headerActions(params) : "";
    body.innerHTML = `
      <header class="content__header">
        <div class="content__header-main">
          <h2 class="content__title">${route.title}</h2>
          ${route.subtitle ? `<p class="content__subtitle">${route.subtitle}</p>` : ""}
        </div>
        ${actions ? `<div class="content__header-actions">${actions}</div>` : ""}
      </header>
      ${viewContent}
    `;
  }

  // 触发视图挂载后的绑定事件
  if (typeof route.bindEvents === "function") {
    activeCleanup = route.bindEvents(params) ?? null;
  }
}

/**
 * 获取当前激活路由
 */
export function getActiveRoute() {
  return activeRoute;
}
