/**
 * main.js - 应用入口
 * 初始化配置、主题、窗口、路由与各视图
 */

import { config } from "./core/config.js";
import { initTheme } from "./core/theme.js";
import { initWindowControls } from "./core/window.js";
import { initWallpaper } from "./core/wallpaper.js";
import { initGlassSettings } from "./core/glassSettings.js";
import "my-tauri-ui-kit";
import { disableDefaultContextMenu } from "my-tauri-ui-kit/src/utils/webview-context-menu.js";
import { createGeneralSettings } from "my-tauri-ui-kit/src/utils/general-settings.js";
import { createWindowTray } from "my-tauri-ui-kit/src/utils/window-tray.js";
import { hasPendingEdits, registerRoute, navigate } from "./core/router.js";
import { initSidebar } from "./core/sidebar.js";
import { initNavigation } from "./core/navigation.js";

import * as homeView from "./features/home.js";
import * as projectView from "./features/project.js";
import * as fileBrowser from "./features/file-browser.js";
import * as gitProjects from "./features/git-projects.js";
import { gitOpenFromTray } from "./features/git-status.js";
import * as controlsView from "./features/controls.js";
import * as cardsView from "./features/cards.js";
import * as syncSettingsView from "./features/sync-settings.js";
import * as settingsView from "./features/settings.js";
import { createConfigBackup } from "my-tauri-ui-kit/src/utils/config-backup.js";
import { openModal } from "./components/modal.js";
import * as updatesView from "./features/app-updates.js";
import { initSyncNotifications } from "./features/sync-outcome.js";
import { initSyncStatusRefresh } from "./features/sync-status.js";
import { initTrayProjectActions, projectBatch, runTraySync } from "./features/project-batch.js";
import { registerToolboxRoutes } from "./features/toolbox-routes.js";

const windowTray = createWindowTray({
  config,
  openModal,
  hasPendingEdits: () => hasPendingEdits()
    || Boolean(document.querySelector(".file-browser__inline-editor, [data-tag-editor]:not([hidden])")),
  getQuitBlocker: () => projectBatch?.running ? "批量操作正在执行，请完成后再退出。" : "",
  trayActions: { "tray-sync-all-requested": runTraySync },
});

const generalSettings = createGeneralSettings({
  startup: { silentStartupConfig: config },
  sections: [windowTray.settings],
  description: "保存应用设置、同步项目配置和日志。",
  configBackup: createConfigBackup({
    flush: () => config.flush(),
    openModal,
    description: "备份应用设置、自定义壁纸和同步项目配置。",
    restoreMessage: "恢复会替换当前外观和项目列表。被移除项目的本机同步日志会随项目移除，项目文件会保留。当前配置会先备份到本机。",
  }),
});

/**
 * 注册路由表
 * @param {{ debugBuild?: boolean }} [options]
 */
function registerRoutes({ debugBuild = false } = {}) {
  registerRoute({
    path: "home",
    title: "主页",
    navGroup: "同步管理",
    icon: "ri-home-4-line",
    render: homeView.render,
    titlebarActions: homeView.titlebarActions,
    bindEvents: homeView.bindEvents,
  });

  const pinnedProjects = { pinnedOnly: true };
  registerRoute({
    path: "pinned-projects",
    title: "置顶项目",
    navGroup: "同步管理",
    icon: "ri-pushpin-line",
    render: () => homeView.render(pinnedProjects),
    titlebarActions: () => homeView.titlebarActions(pinnedProjects),
    bindEvents: () => homeView.bindEvents(pinnedProjects),
  });

  const syncProjects = { syncOnly: true };
  registerRoute({
    path: "sync-projects",
    title: "同步项目",
    navGroup: "同步管理",
    icon: "ri-folder-3-line",
    render: () => homeView.render(syncProjects),
    titlebarActions: () => homeView.titlebarActions(syncProjects),
    bindEvents: () => homeView.bindEvents(syncProjects),
  });

  registerRoute({
    path: "git-projects",
    title: "Git 仓库",
    navGroup: "同步管理",
    icon: "ri-git-repository-line",
    render: gitProjects.render,
    bindEvents: gitProjects.bindEvents,
    titlebarActions: gitProjects.titlebarActions,
  });
  registerRoute({
    path: "git-repository",
    title: "Git 仓库",
    titlePrefix: "Git 仓库",
    onTitlePrefixClick: ({ from = "git-projects" } = {}) => navigate(from),
    showInNav: false,
    navParent: "git-projects",
    windowTitle: ({ repo }) => repo?.name ?? "Git 仓库",
    titlebarActions: gitProjects.repositoryTitlebarActions,
    render: gitProjects.renderRepository,
    bindEvents: gitProjects.bindRepository,
  });
  registerRoute({
    path: "git-project-edit",
    title: "项目设置",
    titlePrefix: ({ repo } = {}) => repo?.name ? `Git 仓库 / ${repo.name}` : "Git 仓库",
    onTitlePrefixClick: ({ repo, from = "git-projects", returnTo = "list" } = {}) => {
      if (repo && returnTo !== "list") gitProjects.openRepository(repo, from, returnTo);
      else navigate(from);
    },
    showInNav: false,
    navParent: "git-projects",
    windowTitle: () => "项目设置",
    render: gitProjects.renderEdit,
    bindEvents: gitProjects.bindEdit,
  });

  registerToolboxRoutes();

  if (debugBuild) {
    registerRoute({
      path: "controls",
      title: "控件展示",
      navGroup: "组件示例",
      icon: "ri-tools-line",
      render: controlsView.render,
      bindEvents: controlsView.bindEvents,
      titlebarActions: controlsView.titlebarActions,
    });

    registerRoute({
      path: "cards",
      title: "卡片容器",
      navGroup: "组件示例",
      subtitle: "面板与卡片容器组件示例",
      icon: "ri-layout-grid-line",
      render: cardsView.render,
      bindEvents: cardsView.bindEvents,
    });
  }

  registerRoute({
    path: "general-settings",
    title: "常规",
    titlePrefix: "设置",
    navPosition: "bottom",
    icon: "ri-settings-6-line",
    ...generalSettings,
  });

  registerRoute({
    path: "sync-settings",
    title: "项目同步设置",
    titlePrefix: "设置",
    navPosition: "bottom",
    icon: "ri-loop-right-line",
    render: syncSettingsView.render,
    titlebarActions: syncSettingsView.titlebarActions,
    bindEvents: syncSettingsView.bindEvents,
  });

  registerRoute({
    path: "settings",
    title: "外观",
    titlePrefix: "设置",
    icon: "ri-palette-line",
    navPosition: "bottom",
    render: settingsView.render,
    titlebarActions: settingsView.titlebarActions,
    bindEvents: settingsView.bindEvents,
  });

  registerRoute({
    path: "about",
    title: "关于",
    titlePrefix: "设置",
    icon: "ri-information-line",
    navPosition: "bottom",
    render: updatesView.render,
    bindEvents: updatesView.bindEvents,
  });

  registerRoute({
    path: "project",
    title: "新建同步项目",
    windowTitle: ({ project, importExisting } = {}) =>
      project ? "编辑项目" : importExisting ? "导入远端项目" : "新建同步项目",
    showInNav: false,
    navParent: "home",
    render: projectView.render,
    headerActions: projectView.headerActions,
    bindEvents: projectView.bindEvents,
  });
  registerRoute({
    path: "project-files",
    title: "文件管理",
    windowTitle: ({ project } = {}) => project ? `${project.name} · 文件管理` : "文件管理",
    showInNav: false,
    navParent: "home",
    render: fileBrowser.render,
    bindEvents: fileBrowser.bindEvents,
  });
}

async function isDebugBuild() {
  if (import.meta.env.DEV) return true;
  try {
    return Boolean(await window.__TAURI__?.core?.invoke("is_debug_build"));
  } catch {
    return false;
  }
}

/**
 * 初始化应用
 */
async function init() {
  void windowTray.init();
  void initTrayProjectActions().catch((error) => console.error("[tray]", error));
  const [debugBuild] = await Promise.all([
    isDebugBuild(),
    config.init().catch((err) => {
      console.error("[main] 配置初始化失败", err);
    }),
  ]);

  initTheme();
  initWallpaper();
  initGlassSettings();
  initWindowControls();
  initSyncNotifications();

  // 初始化侧边栏折叠状态同步（需在 initNavigation 之前，以便正确控制按钮初始可见性）
  initSidebar();

  registerRoutes({ debugBuild });

  // 初始化导航（侧边栏 + 顶部导航栏 + 导航模式切换，默认左侧导航）
  initNavigation();

  // 默认导航到主页
  navigate("home");
  void window.__TAURI__?.event.listen(gitOpenFromTray, async ({ payload }) => {
    try {
      const repos = await window.__TAURI__.core.invoke("list_git_projects");
      const repo = repos.find(project => project.id === payload?.id);
      if (!repo) return;
      if (payload.view === "edit") gitProjects.openEdit(repo, "git-projects", "list");
      else gitProjects.openRepository(repo, "git-projects", payload.view || "auto");
    } catch (error) {
      console.error("[tray] 无法打开 Git 项目", error);
    }
  });
  initSyncStatusRefresh();
  void updatesView.initUpdates();
}

disableDefaultContextMenu();
document.addEventListener("DOMContentLoaded", init);
