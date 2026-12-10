/**
 * git-projects.js — Git 仓库列表、仓库工作台与路由入口编排。
 * 组合 SyncCardShell/GitSyncCard、GitSyncOverview、GitChangesPanel、GitHistoryGraph、
 * GitBranchMenu 与 Git 项目设置页，全面遵循批准的 UI/UX 方案与安全约束。
 */

import { UiContextMenu } from "my-tauri-ui-kit";
import { openModal } from "../components/modal.js";
import { navigate } from "../core/router.js";
import "../../css/features/git-commit-graph.css";
import * as files from "./file-browser.js";
import { renderGitSyncCard } from "./git-sync-card.js";
import { createGitSyncOverview } from "./git-sync-overview.js";
import { createGitBranchMenu } from "./git-branch-menu.js";
import { mountGitChangesPanel } from "./git-changes-panel.js";
import { mountGitHistoryPanel } from "./git-history-panel.js";
import { bindGitEdit, renderGitEdit } from "./git-edit.js";
import { bindTauriPathField } from "./path-field-host.js";
import {
  buildAddGitProjectArgs,
  gitNeedsAction,
  gitProjectsChanged,
  gitResultText,
  mergeLocalStatusIntoOverview,
  renderWorkspaceScheduleLine,
} from "./git-status.js";

const core = () => window.__TAURI__?.core;
const invoke = (command, args) => core().invoke(command, args);
const field = (root, name) => root.querySelector(`[data-${name}]`);

// 按仓库 ID 保留待提交草稿，切换分页或后台刷新均不丢失用户正在编辑的说明
const commitDrafts = new Map();

export function openRepository(repo, from = "git-projects", view = "auto", path) {
  return navigate("git-repository", { repo, from, view, path });
}

export function openEdit(repo, from = "git-projects", returnTo = "list") {
  return navigate("git-project-edit", { repo, from, returnTo });
}

export function cardMatches(repo, query) {
  return [
    repo.name,
    repo.localPath,
    repo.status?.branch,
    repo.status?.target?.remote,
    repo.status?.target?.branch,
    "git",
  ].some((value) => value?.toLowerCase().includes(query));
}

export function renderCard(repo, from, feedback, refresh) {
  return renderGitSyncCard(repo, {
    from,
    feedback,
    refresh,
    openRepository,
    openEdit,
  });
}

export function restoreCardFocus(scope, id, action) {
  const card = scope.querySelector(`[data-git-card="${CSS.escape(id)}"]`);
  const target = card?.querySelector(`[data-git-action="${CSS.escape(action)}"]`);
  if (target?.disabled) card?.querySelector('[data-git-action="open"]')?.focus();
  else target?.focus();
}

export function titlebarActions() {
  return '<ui-button id="add-git-project" variant="primary" size="sm"><i slot="icon" class="ri-add-line" aria-hidden="true"></i>添加仓库</ui-button>';
}

export function render() {
  return `<section class="git-projects">
    <div class="git-toolbar">
      <ui-input data-search type="search" aria-label="搜索仓库" placeholder="搜索仓库名称、路径或分支"></ui-input>
    </div>
    <p class="git-feedback" role="status"></p>
    <div class="projects-grid" data-repositories></div>
  </section>`;
}

function openAddGitProjectModal({ page, refresh, feedback }) {
  let cleanupPathField;
  openModal({
    title: "添加 Git 仓库",
    size: "sm",
    body: `<div class="git-form">
      <ui-segmented-control data-mode value="import" aria-label="添加方式"></ui-segmented-control>
      <label class="gs-field"><span class="gs-field__label" data-name-label>显示名称（可选）</span><ui-input data-name></ui-input></label>
      <label class="gs-field" data-url-field hidden>
        <span class="gs-field__label">远端地址</span>
        <ui-input data-url placeholder="HTTPS、SSH 或本地仓库路径"></ui-input>
        <span class="gs-muted gs-xs">地址原样传递给 Git，不自动裁剪首尾空白。</span>
      </label>
      <ui-path-field data-directory mode="directory" label="仓库根目录" placeholder="选择或拖入文件夹" droppable></ui-path-field>
      <p class="git-feedback" role="status"></p>
    </div>`,
    footer: '<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-save variant="primary">添加</ui-button>',
    onOpen({ bodyEl, footerEl, close }) {
      const mode = field(bodyEl, "mode");
      const nameInput = field(bodyEl, "name");
      const urlInput = field(bodyEl, "url");
      const dirField = field(bodyEl, "directory");
      const statusEl = bodyEl.querySelector("[role=status]");
      const saveBtn = footerEl.querySelector("[data-save]");

      mode.options = [
        { value: "import", label: "导入本地" },
        { value: "init", label: "新建仓库" },
        { value: "clone", label: "克隆远端" },
      ];

      mode.addEventListener("change", () => {
        const isClone = mode.value === "clone";
        field(bodyEl, "name-label").textContent = isClone ? "新文件夹名称" : "显示名称（可选）";
        dirField.label = isClone ? "保存到父目录" : "仓库根目录";
        field(bodyEl, "url-field").hidden = !isClone;
        dirField.value = "";
        dirField.error = "";
      });

      cleanupPathField = bindTauriPathField(dirField, {
        invoke,
        directory: true,
        multiple: false,
        onSelect() { dirField.error = ""; },
        onError(error) { statusEl.textContent = String(error); },
      });

      footerEl.querySelector("[data-cancel]").addEventListener("click", close);
      saveBtn.addEventListener("click", async () => {
        if (saveBtn.disabled) return;
        saveBtn.disabled = true;
        statusEl.textContent = "正在添加仓库…";
        try {
          const payload = buildAddGitProjectArgs({
            mode: mode.value,
            name: nameInput.value,
            directory: dirField.value,
            url: urlInput.value,
          });
          const repo = await invoke("add_git_project", payload);
          await refresh();
          if (bodyEl.isConnected) {
            close();
            if (page.isConnected) openRepository(repo);
          }
        } catch (error) {
          if (bodyEl.isConnected) {
            statusEl.textContent = String(error);
            saveBtn.disabled = false;
          } else {
            feedback(String(error));
          }
        }
      });
    },
    onClose() {
      cleanupPathField?.();
    },
  });
}

export function bindEvents({ add: beginAdd = false } = {}) {
  const page = document.querySelector(".git-projects");
  const list = field(page, "repositories");
  const search = field(page, "search");
  const status = page.querySelector("[role=status]");
  const add = document.getElementById("add-git-project");
  let repos = [];
  let revision = 0;
  let stop;
  const feedback = (text) => { if (page.isConnected) status.textContent = text; };

  function draw() {
    if (UiContextMenu.current?.classList.contains("git-card-menu")) UiContextMenu.close();
    const query = search.value.trim().toLowerCase();
    const focused = document.activeElement?.closest("[data-git-action]");
    const focusId = focused?.closest("[data-git-card]")?.dataset.gitCard;
    const matched = repos
      .filter((repo) => cardMatches(repo, query))
      .sort((a, b) => {
        const attnDiff = Number(gitNeedsAction(b.status)) - Number(gitNeedsAction(a.status));
        if (attnDiff !== 0) return attnDiff;
        const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
        if (pinDiff !== 0) return pinDiff;
        return (Number(b.updated) || 0) - (Number(a.updated) || 0);
      });
    const cards = matched.map((repo) => renderCard(repo, "git-projects", feedback, refresh));
    list.replaceChildren(...cards);
    if (focusId) restoreCardFocus(list, focusId, focused.dataset.gitAction);
    if (!cards.length) {
      const empty = document.createElement("ui-empty-state");
      empty.className = "projects-empty";
      empty.setAttribute("icon", "ri-git-repository-line");
      empty.setAttribute("heading", repos.length ? "没有匹配的 Git 仓库" : "暂无 Git 仓库");
      empty.setAttribute("desc", repos.length ? "更换搜索词或清空筛选试试。" : "导入已有仓库、新建仓库或克隆远端仓库开始同步。");
      if (!repos.length && core()) {
        const addBtn = document.createElement("ui-button");
        addBtn.setAttribute("slot", "actions");
        addBtn.setAttribute("variant", "primary");
        addBtn.setAttribute("size", "sm");
        addBtn.innerHTML = '<i slot="icon" class="ri-add-line" aria-hidden="true"></i>添加仓库';
        addBtn.addEventListener("click", () => add.click());
        empty.append(addBtn);
      }
      list.append(empty);
    }
  }

  async function refresh() {
    if (!page.isConnected) return;
    const request = ++revision;
    try {
      const loaded = await invoke("list_git_projects");
      if (request !== revision || !page.isConnected) return;
      repos = loaded;
      draw();
    } catch (error) {
      if (request === revision) feedback(String(error));
    }
  }

  search.addEventListener("input", draw);
  if (!core()) {
    add.disabled = true;
    status.textContent = "请在桌面应用中管理 Git 仓库。";
    draw();
    return;
  }

  add.addEventListener("click", () => openAddGitProjectModal({ page, refresh, feedback }));
  void refresh();
  if (beginAdd) add.click();
  void window.__TAURI__.event.listen(gitProjectsChanged, refresh).then((unlisten) => {
    if (page.isConnected) stop = unlisten;
    else unlisten();
  }).catch((error) => feedback(String(error)));

  return () => { stop?.(); };
}

export function renderEdit() {
  return renderGitEdit();
}

export function bindEdit({ repo, from = "git-projects", returnTo = "list" }) {
  return bindGitEdit({ repo, from, returnTo, openRepository });
}

export function repositoryTitlebarActions() {
  return `<div class="git-ws-titlebar">
    <ui-button id="git-ws-settings" variant="ghost" size="sm"><i slot="icon" class="ri-settings-4-line" aria-hidden="true"></i>项目设置</ui-button>
    <ui-button id="git-ws-branch-menu" variant="ghost" size="sm" title="切换分支、检查或管理远端"><i slot="icon" class="ri-git-branch-line" aria-hidden="true"></i>分支与远端<i class="ri-arrow-down-s-line" aria-hidden="true"></i></ui-button>
  </div>`;
}

export function renderRepository() {
  return `<section class="git-workspace gs-ws">
    <div data-overview></div>
    <div class="gs-ws__tabs">
      <ui-segmented-control data-view aria-label="Git 仓库分页"></ui-segmented-control>
      <p class="gs-ws__schedule" data-schedule></p>
    </div>
    <p class="git-feedback" role="status" hidden></p>
    <div class="gs-ws__content" data-content></div>
  </section>`;
}

const fileActions = {
  list_sync_project_files: "list",
  preview_sync_project_file: "preview",
  open_sync_project_directory: "open",
  reveal_sync_project_file: "reveal",
};

function invokeFile(command, args) {
  if (fileActions[command]) return invoke("git_project_file", { ...args, action: fileActions[command] });
  if (command === "edit_sync_project_files") return invoke("edit_git_project_files", args);
  if (command === "drag_sync_project_files") return invoke("drag_git_project_files", args);
  return invoke(command, args);
}

export { renderWorkspaceScheduleLine };

export function bindRepository({ repo, from = "git-projects", view: initial = "auto", path }) {
  const page = document.querySelector(".git-workspace");
  const get = (name) => field(page, name);
  const overviewSlot = get("overview");
  const content = get("content");
  const viewControl = get("view");
  const scheduleEl = get("schedule");
  const feedback = page.querySelector("[role=status]");
  const settingsBtn = document.getElementById("git-ws-settings");
  const branchMenuBtn = document.getElementById("git-ws-branch-menu");
  const read = (request) => invoke("read_git_project", { id: repo.id, request });

  let overview = null;
  let working = "";
  let activeTab = initial === "changes" || initial === "history" || initial === "files" ? initial : null;
  let mountedTab = null;
  let generation = 0;
  let refreshRevision = 0;
  let panelCleanup = null;
  let changesPanel = null;
  let stopListener = null;
  let selectedPath = path || "";
  let groupByFolder = true;
  let branchFilter = "";
  let showRemote = false;
  let selectedCommitHash = null;

  function say(text) {
    if (!page.isConnected) return;
    feedback.textContent = text;
    feedback.hidden = !text;
  }

  const mutation = (action) => invoke("manage_git_project", { id: repo.id, action });
  const synchronize = (mode, expected) => invoke("run_git_project_sync", { id: repo.id, mode, expected });
  const refreshStatus = () => invoke("refresh_git_project", { id: repo.id });

  function updateHeaderControls() {
    const busy = Boolean(working);
    if (settingsBtn) settingsBtn.disabled = busy;
    if (branchMenuBtn) branchMenuBtn.disabled = busy || !overview;
    changesPanel?.syncControls?.();
  }

  function updateTabOptions() {
    const changedCount = Number(overview?.status?.changed) || 0;
    viewControl.options = [
      {
        value: "changes",
        label: "待提交",
        icon: "ri-file-edit-line",
        count: changedCount > 0 ? changedCount : undefined,
        countTone: "warning",
      },
      { value: "history", label: "历史", icon: "ri-history-line" },
      { value: "files", label: "文件", icon: "ri-folder-3-line" },
    ];
    if (activeTab) viewControl.value = activeTab;
  }

  function updateScheduleLine() {
    renderWorkspaceScheduleLine(scheduleEl, overview);
  }

  async function refresh(force = false, { syncChangesMode = "preserve-review" } = {}) {
    if (!page.isConnected) return;
    const revision = ++refreshRevision;
    try {
      const loaded = await read({ kind: "overview" });
      if (!page.isConnected || revision !== refreshRevision) return;
      const changedTip = overview?.status?.remoteHead !== loaded.status.remoteHead
        || overview?.status?.head !== loaded.status.head;
      overview = loaded;
      // 默认落点：有改动进入「待提交」，否则进入「历史」
      if (!activeTab) {
        activeTab = loaded.status?.changed > 0 || loaded.status?.phase === "unborn" ? "changes" : "history";
      }
      updateTabOptions();
      updateScheduleLine();
      overviewWidget.update(overview, { working, activeTab });
      updateHeaderControls();

      if (!force && activeTab === "changes" && mountedTab === "changes" && changesPanel) {
        await changesPanel.syncFromBackend({ mode: syncChangesMode, preserveFocus: true });
        return;
      }
      drawTab(force || (changedTip && activeTab === "history"));
    } catch (error) {
      if (revision === refreshRevision) say(String(error));
    }
  }

  async function run(label, action, after, { refreshMode = "force" } = {}) {
    if (working) throw new Error("请等待当前操作完成。");
    working = label;
    overviewWidget.update(overview, { working, activeTab });
    updateHeaderControls();
    say(label);
    let result;
    let succeeded = false;
    try {
      result = await action();
      succeeded = true;
    } catch (error) {
      say(String(error));
      throw error;
    } finally {
      working = "";
      if (refreshMode === "commit") {
        // 提交成功才重建/清空；提交失败必须就地 preserve-review，绝不销毁面板或静默覆盖 reviewedStatus/reviewedIndex
        if (succeeded) await refresh(true);
        else await refresh(false, { syncChangesMode: "preserve-review" });
      } else if (refreshMode === "stage") {
        await refresh(false, { syncChangesMode: succeeded ? "after-stage" : "preserve-review" });
      } else {
        await refresh(true);
      }
      updateHeaderControls();
    }
    if (page.isConnected) {
      say(result?.phase ? gitResultText(result) : "");
      after?.(result);
    }
    return result;
  }

  function doRun(label, action, after) {
    void run(label, action, after).catch(() => {});
  }

  function openChanges(file) {
    if (file) selectedPath = file;
    activeTab = "changes";
    viewControl.value = "changes";
    overviewWidget.update(overview, { working, activeTab });
    drawTab(true);
  }

  const branchMenu = createGitBranchMenu({
    getOverview: () => overview,
    isWorking: () => Boolean(working),
    run,
    mutation,
    synchronize,
    refreshStatus,
    onDirtyAfterSync: () => openChanges(),
  });

  const overviewWidget = createGitSyncOverview(overviewSlot, {
    repo,
    onRefresh: () => doRun("正在检查…", refreshStatus),
    onSync: () => doRun("正在同步…", () => synchronize("sync", null), (result) => {
      if (result?.phase === "dirty") openChanges();
    }),
    onEdit: () => openEdit(repo, from, activeTab || "history"),
    onOpenChanges: () => openChanges(),
    onPublish: () => branchMenu.openTransferConfirm("publish"),
    onSwitchBranch: () => branchMenu.openSwitchBranchModal(),
    onOpenFolder: () => {
      void invoke("git_project_file", { id: repo.id, action: "open", path: [] })
        .catch((error) => say(String(error)));
    },
  });

  function drawTab(force = false) {
    if (!overview || !activeTab) return;
    if (!force && activeTab === mountedTab) return;
    generation += 1;
    panelCleanup?.();
    panelCleanup = null;
    changesPanel = null;
    content.replaceChildren();

    if (activeTab === "changes") {
      changesPanel = mountGitChangesPanel(content, {
        repo,
        read,
        mutation,
        invokeFile,
        run,
        isWorking: () => Boolean(working),
        getSelectedPath: () => selectedPath,
        setSelectedPath: (next) => { selectedPath = next; },
        getDraft: () => commitDrafts.get(repo.id) ?? "",
        setDraft: (value) => {
          if (value) commitDrafts.set(repo.id, value);
          else commitDrafts.delete(repo.id);
        },
        getGroupByFolder: () => groupByFolder,
        setGroupByFolder: (next) => { groupByFolder = next; },
        onSyncComplete: (nextStatus) => {
          if (!overview || !nextStatus) return;
          overview = { ...overview, status: mergeLocalStatusIntoOverview(overview.status, nextStatus) };
          updateTabOptions();
          updateScheduleLine();
          overviewWidget.update(overview, { working, activeTab });
        },
        say,
      });
      panelCleanup = () => changesPanel?.destroy();
    } else if (activeTab === "history") {
      const historyPanel = mountGitHistoryPanel(content, {
        overview,
        read,
        getBranchFilter: () => branchFilter,
        setBranchFilter: (next) => { branchFilter = next; },
        getShowRemote: () => showRemote,
        setShowRemote: (next) => { showRemote = next; },
        getSelectedHash: () => selectedCommitHash,
        setSelectedHash: (next) => { selectedCommitHash = next; },
        onReloadView: () => drawTab(true),
        say,
      });
      panelCleanup = () => historyPanel.destroy();
    } else if (activeTab === "files") {
      const browser = document.createElement("div");
      browser.className = "gs-files-tab";
      browser.innerHTML = files.render();
      content.append(browser);
      panelCleanup = files.bindEvents({
        project: repo,
        embedded: true,
        scope: browser,
        invoke: invokeFile,
        entryAction: (entry, directory) => {
          if (!entry.gitStatus || entry.directory) return;
          openChanges([...directory, entry.name].join("/"));
        },
      });
    }
    mountedTab = activeTab;
    overviewWidget.update(overview, { working, activeTab });
    updateHeaderControls();
  }

  viewControl.addEventListener("change", () => {
    activeTab = viewControl.value;
    overviewWidget.update(overview, { working, activeTab });
    drawTab(false);
  });

  settingsBtn?.addEventListener("click", () => openEdit(repo, from, activeTab || "history"));
  branchMenuBtn?.addEventListener("click", () => branchMenu.openMenu(branchMenuBtn));
  queueMicrotask(() => {
    const trigger = branchMenuBtn?.querySelector("button");
    trigger?.setAttribute("aria-haspopup", "menu");
    trigger?.setAttribute("aria-expanded", "false");
  });

  // 键盘快捷键：Ctrl+1/2/3 切换工作台分页
  const onKeydown = (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
    const map = { "1": "changes", "2": "history", "3": "files" };
    const nextTab = map[event.key];
    if (!nextTab || !overview) return;
    event.preventDefault();
    activeTab = nextTab;
    viewControl.value = nextTab;
    drawTab(false);
  };
  document.addEventListener("keydown", onKeydown);

  if (core()) {
    say("正在读取仓库…");
    void refresh().then(() => {
      if (overview && feedback.textContent === "正在读取仓库…") say("");
    });
    void window.__TAURI__.event.listen(gitProjectsChanged, () => {
      if (!working) void refresh(false);
    }).then((unlisten) => {
      if (page.isConnected) stopListener = unlisten;
      else unlisten();
    }).catch((error) => say(String(error)));
  } else {
    say("请在桌面应用中打开 Git 仓库。");
  }

  return () => {
    generation += 1;
    document.removeEventListener("keydown", onKeydown);
    panelCleanup?.();
    stopListener?.();
  };
}
