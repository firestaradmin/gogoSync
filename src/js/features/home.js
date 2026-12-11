import { UiContextMenu, openDialog } from "my-tauri-ui-kit/global";
import { openMissingFiles } from "./missing-files.js";
import { chooseLocalRecovery, manageProjectFolders, moveRemoteFolder, replaceRemotePath, selectProjectDirectory } from "./project-files.js";
import { paintProjectIcon, savedProjectIcon } from "./project-icons.js";
import { config } from "../core/config.js";
import { ipc } from "../core/ipc.js";
import { navigate } from "../core/router.js";
import { formatSyncDate, openSyncHistory, openSyncReport } from "./sync-report.js";
import { notifySyncOutcome } from "./sync-outcome.js";
import { isLocalDirectoryMissing, isRemoteDirectoryMissing, isRemotePathError, missingDirectoryMessage, projectStatusOutcome } from "./sync-status.js";
import { drawSyncProgress, watchProjectProgress, watchSyncProgress } from "./sync-progress.js";
import { confirmSyncAll } from "./project-batch-dialog.js";
import { isBatchPending, projectBatch, projectBatchEvents, runProjectBatch, stopProjectBatch, summarizeProjectBatch } from "./project-batch.js";
import { cardMatches, renderCard as renderGitCard, restoreCardFocus } from "./git-projects.js";
import { filterHomeProjects, formatRelativeTime, gitNeedsAction, gitProjectsChanged } from "./git-status.js";
import { createSyncCardShell } from "./sync-card-shell.js";
import { createDebouncedScheduler } from "./toolbox-workbench.js";
import { createKeyedCardPool, reconcileSectionChildren } from "./home-cards.js";
import { createHomeFilterController } from "./home-filter-state.js";
export { createKeyedCardPool, reconcileSectionChildren };

const invoke = (command, args) => ipc.invoke(command, args);
const protocolLabels = { smb: "SMB", webdav: "WebDAV", local: "本地目录" };
const protocolIcons = { smb: "ri-server-line", webdav: "ri-global-line", local: "ri-folder-3-line" };
const reportActions = {
  verify: {
    label: "完整校验",
    icon: "ri-file-search-line",
    tooltip: "重新读取两端文件正文，核对内容并显示差异。远端有大文件时可能消耗较多流量。",
  },
  repair: {
    label: "修复共享索引",
    icon: "ri-database-2-line",
    tooltip: "重新计算文件哈希并重建远端共享索引。可能读取远端所有文件的完整内容。",
  },
};

export function titlebarActions({ pinnedOnly = false, syncOnly = false } = {}) {
  const addLabel = syncOnly ? "添加同步项目" : "添加项目";
  const addTitle = syncOnly ? "添加或导入同步项目" : "添加或导入项目";
  return `
    <div class="projects-titlebar">
      <ui-segmented-control id="project-card-view" aria-label="项目卡片显示方式"></ui-segmented-control>
      ${pinnedOnly ? "" : `
      <ui-button id="project-entry-menu" variant="ghost" size="sm" title="${addTitle}" aria-haspopup="menu" aria-expanded="false"><i slot="icon" class="ri-add-line" aria-hidden="true"></i><span class="projects-titlebar__label">${addLabel}</span><i class="ri-arrow-down-s-line" aria-hidden="true"></i></ui-button>
      <ui-button id="sync-all-projects" variant="ghost" size="sm" title="同步所有项目" disabled><i slot="icon" class="ri-refresh-line" aria-hidden="true"></i><span class="projects-titlebar__label">同步所有项目</span></ui-button>
      `}
    </div>`;
}

export function render({ pinnedOnly = false, syncOnly = false } = {}) {
  const searchPlaceholder = syncOnly ? "搜索同步项目或本地路径" : "搜索项目、路径或分支";
  return `
    <div class="projects-filters">
      <div class="projects-filter-chips">
        ${syncOnly ? "" : '<ui-chip-group id="filter-project-type" mode="single" value="all" aria-label="按项目类型筛选"></ui-chip-group>'}
        <span id="filter-project-sep" class="projects-filter-sep" aria-hidden="true" hidden></span>
        <div id="filter-project-tags" class="projects-tag-filters" role="group" aria-label="按项目标签筛选" hidden></div>
      </div>
      <div class="projects-filter-actions">
        <ui-input id="search-projects" type="search" placeholder="${searchPlaceholder}"></ui-input>
        <ui-button id="select-projects" variant="ghost" size="sm" disabled><i slot="icon" class="ri-checkbox-multiple-line" aria-hidden="true"></i><span data-selection-label>多选</span></ui-button>
      </div>
      <div id="project-selection-actions" class="project-selection-actions" role="group" aria-label="选中项目的批量操作" hidden>
        <ui-checkbox id="select-all-projects" label="全选" title="全选所有${pinnedOnly ? "置顶" : syncOnly ? "同步" : ""}项目（含筛选隐藏的项目）"></ui-checkbox>
        <span class="project-selection-count" data-selection-count role="status">已选 0 项</span>
        <ui-button id="refresh-selected-projects" variant="ghost" size="sm" disabled><i slot="icon" class="ri-file-search-line" aria-hidden="true"></i>刷新状态</ui-button>
        <ui-button id="sync-selected-projects" variant="primary" size="sm" disabled><i slot="icon" class="ri-refresh-line" aria-hidden="true"></i>立即同步</ui-button>
      </div>
    </div>
    <p id="projects-feedback" class="projects-feedback" role="status" hidden></p>
    <div id="project-batch-feedback" class="project-batch-feedback" hidden>
      <div class="project-batch-feedback__header">
        <p data-batch-summary role="status"></p>
        <ui-button variant="ghost" size="sm" data-stop-batch hidden>停止批量同步</ui-button>
      </div>
      <details data-batch-details hidden><summary>查看未完成项目</summary><ul></ul></details>
    </div>
    <div id="project-sections" class="projects-sections">
      ${pinnedOnly ? `
        <section aria-label="置顶项目">
          <div id="pinned-projects" class="projects-grid"></div>
        </section>
      ` : `
      <section aria-labelledby="attention-projects-heading" hidden>
        <h3 id="attention-projects-heading" class="projects-section-heading"><i class="ri-alert-line" aria-hidden="true"></i>待处理项目 <ui-status-badge id="attention-projects-count" tone="warning" size="sm" hidden></ui-status-badge></h3>
        <div id="attention-projects" class="projects-grid"></div>
      </section>
      <section aria-labelledby="pinned-projects-heading" hidden>
        <h3 id="pinned-projects-heading" class="projects-section-heading"><i class="ri-pushpin-line" aria-hidden="true"></i>置顶项目</h3>
        <div id="pinned-projects" class="projects-grid"></div>
      </section>
      <section aria-labelledby="recent-projects-heading">
        <h3 id="recent-projects-heading" class="projects-section-heading">最近同步的项目</h3>
        <div id="recent-projects" class="projects-grid"></div>
      </section>
      `}
    </div>`;
}

function protocols(project) {
  const [first] = project.endpoints;
  if (!first) return "未配置远端路径";
  const label = protocolLabels[first.kind];
  return project.endpoints.length > 1 ? `首选 ${label} · ${project.endpoints.length} 条远端路径` : label;
}

export function bindEvents({ pinnedOnly = false, syncOnly = false } = {}) {
  const currentRoute = syncOnly ? "sync-projects" : pinnedOnly ? "pinned-projects" : "home";
  const grid = document.getElementById("project-sections");
  const attentionGrid = document.getElementById("attention-projects");
  const pinnedGrid = document.getElementById("pinned-projects");
  const recentGrid = document.getElementById("recent-projects");
  const feedback = document.getElementById("projects-feedback");
  const entryMenu = document.getElementById("project-entry-menu");
  const syncAll = document.getElementById("sync-all-projects");
  const selectProjects = document.getElementById("select-projects");
  const selectAll = document.getElementById("select-all-projects");
  const selectionActions = document.getElementById("project-selection-actions");
  const selectionCount = selectionActions.querySelector("[data-selection-count]");
  const refreshSelected = document.getElementById("refresh-selected-projects");
  const syncSelected = document.getElementById("sync-selected-projects");
  const batchFeedback = document.getElementById("project-batch-feedback");
  const stopBatch = batchFeedback.querySelector("[data-stop-batch]");
  stopBatch.addEventListener("click", stopProjectBatch);
  const search = document.getElementById("search-projects");
  const typeFilter = document.getElementById("filter-project-type");
  const filterSep = document.getElementById("filter-project-sep");
  const tagFilter = document.getElementById("filter-project-tags");
  const attentionCountBadge = document.getElementById("attention-projects-count");
  const cardView = document.getElementById("project-card-view");
  cardView.options = [{ value: "full", label: "完整显示" }, { value: "mini", label: "迷你显示" }];
  cardView.value = config.get().projectCardView;
  grid.dataset.cardView = cardView.value;
  cardView.addEventListener("change", () => {
    grid.dataset.cardView = cardView.value;
    config.set("projectCardView", cardView.value, { immediate: true });
  });
  search.querySelector("input")?.setAttribute("aria-label", syncOnly ? "搜索同步项目或本地路径" : "搜索项目、路径或分支");
  const busy = new Map();
  const imageCache = new Map();
  const filterState = createHomeFilterController({ pinnedOnly, syncOnly });
  const selectedTags = filterState.selectedTags;
  const selectedProjects = new Set();
  let activeType = filterState.getType();
  let typeChoicesKey = "";
  let selecting = false;
  let projects = [];
  let gitProjects = [];
  let savedTags = [];
  let projectsLoaded = false;
  let tagsLoaded = pinnedOnly;
  let revision = 0;
  let unlisten;
  let unlistenGit;
  let gitRevision = 0;
  let projectMenu;
  let projectMenuProjectId = null;
  let deleteDialog;
  let repairDialog;
  let remotePathDialog = false;
  let tagChoices = "";
  selectProjects.setAttribute("aria-controls", selectionActions.id);

  // 键控复用普通同步项目卡片
  const syncCardPool = createKeyedCardPool({
    create(project) {
      const shell = createSyncCardShell({ selectable: true, splitMenuLabel: "选择同步入口" });
      const { card, control: button } = shell;
      const entry = {
        shell,
        card,
        project,
        iconKey: "",
        tagKey: "",
        splitKey: "",
      };
      const split = button("sync");
      split.addEventListener("activate", () => {
        const current = entry.project;
        if (isLocalDirectoryMissing(current)) recoverLocalDirectory(current);
        else if (isRemoteDirectoryMissing(current)) recoverRemoteDirectory(current);
        else void runProject(current);
      });
      split.addEventListener("select", ({ detail }) => runProject(entry.project, { endpointId: detail.value }));
      const moreBtn = button("more");
      moreBtn.setAttribute("aria-label", "更多操作");
      moreBtn.setAttribute("aria-haspopup", "menu");
      moreBtn.setAttribute("aria-expanded", "false");
      return entry;
    },
    update(entry, project) {
      entry.project = project;
      const { shell } = entry;
      const { card, field, control: button } = shell;
      card.dataset.project = project.id;
      card.dataset.updated = String(project.updated ?? 0);
      drawSyncProgress(card.querySelector("[data-file-progress]"), project.id);

      const savedIcon = savedProjectIcon(project);
      const iconKey = JSON.stringify([project.id, savedIcon ?? null]);
      if (iconKey !== entry.iconKey) {
        entry.iconKey = iconKey;
        paintProjectIcon(card.querySelector(".project-card__icon"), savedIcon, project.id, imageCache);
      }

      card.classList.toggle("is-pinned", Boolean(project.pinned));
      const nameEl = field("name");
      if (nameEl.textContent !== project.name) nameEl.textContent = project.name;
      if (nameEl.title !== project.name) nameEl.title = project.name;
      const protoText = protocols(project);
      const protoEl = field("protocol");
      if (protoEl.textContent !== protoText) protoEl.textContent = protoText;
      const pathEl = field("path");
      if (pathEl.textContent !== project.localPath) pathEl.textContent = project.localPath;

      const tags = project.tags ?? [];
      const tagKey = JSON.stringify(tags);
      if (tagKey !== entry.tagKey) {
        entry.tagKey = tagKey;
        const list = field("tags");
        list.hidden = tags.length === 0;
        const nodes = [];
        for (const tag of tags.slice(0, 3)) {
          const item = document.createElement("ui-tag");
          item.setAttribute("label", tag);
          item.title = tag;
          nodes.push(item);
        }
        if (tags.length > 3) {
          const item = document.createElement("ui-tag");
          item.setAttribute("label", `+${tags.length - 3}`);
          item.title = tags.slice(3).join("、");
          nodes.push(item);
        }
        list.replaceChildren(...nodes);
      }

      button("open-folder").title = `打开本地文件夹\n${project.localPath}`;
      const batchPending = isBatchPending(project.id);
      const active = project.running || busy.has(project.id) || batchPending;
      const missingDirectory = isLocalDirectoryMissing(project);
      const missingRemote = isRemoteDirectoryMissing(project);
      button("open").title = missingDirectory ? "选择本地目录恢复方式" : "打开内置文件管理器";

      const split = button("sync");
      const splitItems = missingDirectory ? [] : project.endpoints.map((ep) => ({
        value: ep.id,
        label: `${ep.name || protocolLabels[ep.kind]} · ${ep.address}`,
        icon: protocolIcons[ep.kind],
      }));
      const splitKey = JSON.stringify(splitItems);
      if (splitKey !== entry.splitKey) {
        entry.splitKey = splitKey;
        split.items = splitItems;
      }

      split.classList.toggle("project-card__handle-missing", missingDirectory || missingRemote);
      field("primary-icon").className = missingDirectory || missingRemote ? "ri-folder-warning-line" : "ri-refresh-line";
      field("primary-label").textContent = missingDirectory ? "处理" : missingRemote ? "更换路径" : "立即同步";

      const outcome = projectStatusOutcome(project, busy.get(project.id)
        ?? (batchPending ? "批量处理中…" : undefined));
      button("refresh-status").title = active || missingDirectory ? `${outcome.label}\n${outcome.action}` : `点击刷新状态\n${outcome.action}`;
      split.mainTitle = `${outcome.label}\n${outcome.action}`;

      const statusIcon = field("status-icon");
      statusIcon.className = outcome.icon;
      statusIcon.dataset.tone = outcome.tone;
      field("status-label").textContent = outcome.label;
      const schedule = project.autoSyncEnabled !== false && project.intervalMinutes ? `每 ${project.intervalMinutes} 分钟` : "手动同步";
      field("status").textContent = !active && project.lastAttempt
        ? `上次同步 · ${formatRelativeTime(project.lastAttempt) || formatSyncDate(project.lastAttempt)} · ${schedule}`
        : schedule;

      const errorEl = field("error");
      const error = project.fileStatus?.error || project.lastError;
      if (!active && !missingDirectory && error) {
        errorEl.textContent = error;
        errorEl.hidden = false;
      } else if (!active && !missingDirectory && project.lastReport?.indexWarning) {
        errorEl.textContent = `共享索引提示 · ${project.lastReport.indexWarning}`;
        errorEl.hidden = false;
      } else {
        errorEl.textContent = "";
        errorEl.hidden = true;
      }

      for (const action of ["sync", "open", "refresh-status"]) {
        button(action).toggleAttribute("disabled", active);
      }
    },
  });

  // 键控复用 Git 卡片（仅在内容快照变化时重建）
  const gitCardCache = new Map();
  let emptyStateEl = null;

  function acquireGitCard(repo) {
    const from = pinnedOnly ? "pinned-projects" : "home";
    const sig = JSON.stringify([repo, from]);
    const cached = gitCardCache.get(repo.id);
    if (cached && cached.sig === sig) {
      return cached.card;
    }
    const card = renderGitCard(repo, from, message, refreshGit);
    gitCardCache.set(repo.id, { card, sig });
    return card;
  }

  function updateTypeChips() {
    if (syncOnly || !typeFilter) return;
    const total = projects.length + gitProjects.length;
    const items = [
      { value: "all", label: "全部", count: total },
      { value: "sync", label: "文件同步", icon: "ri-folder-3-line", count: projects.length },
      { value: "git", label: "Git 仓库", icon: "ri-git-repository-line", count: gitProjects.length },
    ];
    const key = `${total}:${projects.length}:${gitProjects.length}:${activeType}`;
    if (key === typeChoicesKey) return;
    typeChoicesKey = key;
    typeFilter.items = items;
    typeFilter.value = activeType;
  }

  function updateTags() {
    const tags = new Map(savedTags.map(({ name }) => [name.toLowerCase(), name]));
    for (const project of projects) {
      for (const tag of project.tags ?? []) {
        const key = tag.toLowerCase();
        if (!tags.has(key)) tags.set(key, tag);
      }
    }
    const options = [...tags].sort(([, left], [, right]) => left.localeCompare(right, "zh-CN"));
    const key = JSON.stringify(options);
    const pruned = projectsLoaded && tagsLoaded ? filterState.pruneMissingTags(tags) : false;
    if (key !== tagChoices) {
      tagChoices = key;
      tagFilter.replaceChildren(...options.map(([value, label]) => {
        const chip = document.createElement("ui-tag");
        chip.setAttribute("variant", "filter");
        chip.setAttribute("icon", "ri-price-tag-3-line");
        chip.dataset.tag = value;
        chip.setAttribute("label", label);
        return chip;
      }));
    }
    const hideTags = options.length === 0 || (!syncOnly && activeType === "git");
    tagFilter.hidden = hideTags;
    filterSep.hidden = syncOnly || hideTags;
    updateTagSelection();
    return pruned;
  }

  function updateTagSelection() {
    for (const chip of tagFilter.children) {
      const tag = chip.dataset.tag;
      chip.toggleAttribute("selected", Boolean(tag) && selectedTags.has(tag));
    }
  }

  function message(text, error = true) {
    feedback.textContent = text;
    feedback.hidden = !text;
    feedback.classList.toggle("is-error", error);
  }

  function updateSelection() {
    const total = projects.length;
    const count = selectedProjects.size;
    const running = Boolean(projectBatch?.running);
    selectProjects.toggleAttribute("disabled", !total && !selecting);
    selectProjects.setAttribute("aria-expanded", String(selecting));
    selectProjects.querySelector("[data-selection-label]").textContent = selecting ? "退出多选" : "多选";
    selectionActions.hidden = !selecting;
    selectAll.disabled = !total;
    selectAll.checked = total > 0 && count === total;
    const selectAllInput = selectAll.querySelector("input");
    if (selectAllInput) selectAllInput.indeterminate = count > 0 && count < total;
    refreshSelected.toggleAttribute("disabled", !count || running);
    syncSelected.toggleAttribute("disabled", !count || running);
    const countLabel = `已选 ${count} 项`;
    if (selectionCount.textContent !== countLabel) selectionCount.textContent = countLabel;
    syncAll?.toggleAttribute("disabled", !total || running);
    grid.toggleAttribute("data-selecting", selecting);
    for (const card of grid.querySelectorAll("[data-git-card]")) card.inert = selecting;
    for (const card of grid.querySelectorAll("[data-project]")) {
      const checked = selectedProjects.has(card.dataset.project);
      card.toggleAttribute("data-selected", selecting && checked);
      const checkbox = card.querySelector("[data-select-project]");
      checkbox.hidden = !selecting;
      checkbox.checked = checked;
      checkbox.querySelector("input")?.setAttribute("aria-label", `选择项目：${card.querySelector('[data-field="name"]').textContent}`);
      for (const button of card.querySelectorAll("[data-action]")) button.inert = selecting;
    }
  }

  function setSelected(card, checked) {
    if (checked) selectedProjects.add(card.dataset.project);
    else selectedProjects.delete(card.dataset.project);
    updateSelection();
  }

  function updateBatchFeedback() {
    if (!projectBatch) return;
    const { running, mode, total, pending, current, issues, stopping } = projectBatch;
    stopBatch.hidden = !running || mode !== "sync";
    stopBatch.disabled = stopping;
    const label = mode === "refresh" ? "批量刷新状态" : "批量同步";
    batchFeedback.hidden = false;
    const summary = batchFeedback.querySelector("[data-batch-summary]");
    const details = batchFeedback.querySelector("[data-batch-details]");
    if (running) {
      details.hidden = true;
      summary.textContent = `${stopping ? "正在停止批量同步" : label} · ${total - pending.size} / ${total}${current ? ` · ${current}` : ""}`;
      return;
    }
    summary.textContent = `${stopping ? "已停止批量同步" : `${label}完成`} · ${summarizeProjectBatch(projectBatch)}`;
    details.hidden = !issues.length;
    details.open = false;
    details.querySelector("ul").replaceChildren(...issues.map(({ name, text }) => {
      const item = document.createElement("li");
      item.textContent = `${name} · ${text}`;
      return item;
    }));
  }

  function draw() {
    const focused = document.activeElement?.closest("[data-action], [data-select-project]");
    const focusProject = focused?.closest("[data-project]")?.dataset.project;
    const gitFocused = document.activeElement?.closest("[data-git-action]");
    const gitFocusId = gitFocused?.closest("[data-git-card]")?.dataset.gitCard;

    updateTypeChips();
    updateTags();

    const syncIds = new Set(projects.map((p) => p.id));
    syncCardPool.prune(syncIds);
    const gitIds = new Set(gitProjects.map((r) => r.id));
    for (const id of gitCardCache.keys()) {
      if (!gitIds.has(id)) gitCardCache.delete(id);
    }

    const query = search.value.trim().toLowerCase();
    const { visibleSync: visible, visibleGit } = filterHomeProjects({
      projects,
      gitProjects,
      typeFilter: activeType,
      selectedTags,
      query,
      gitMatches: cardMatches,
    });

    // 若当前打开的菜单对应项目已被筛选隐藏或移除，再关闭菜单；否则保留不打断用户
    if (projectMenu && UiContextMenu.current === projectMenu && projectMenuProjectId) {
      if (!visible.some((p) => p.id === projectMenuProjectId)) {
        UiContextMenu.close();
      }
    }

    const attentionNodes = [];
    const pinnedNodes = [];
    const recentNodes = [];

    for (const project of visible) {
      const { card } = syncCardPool.acquire(project.id, project);
      const missingRemote = isRemoteDirectoryMissing(project);
      const target = pinnedOnly
        ? pinnedNodes
        : project.fileStatus?.state === "needsAttention" || missingRemote
          ? attentionNodes
          : project.pinned
            ? pinnedNodes
            : recentNodes;
      target.push(card);
    }

    for (const repo of visibleGit) {
      const card = acquireGitCard(repo);
      const target = pinnedOnly
        ? pinnedNodes
        : gitNeedsAction(repo.status)
          ? attentionNodes
          : repo.pinned
            ? pinnedNodes
            : recentNodes;
      target.push(card);
    }

    const byUpdated = (a, b) => (Number(b.dataset.updated) || 0) - (Number(a.dataset.updated) || 0);
    attentionNodes.sort(byUpdated);
    pinnedNodes.sort(byUpdated);
    recentNodes.sort(byUpdated);

    if (!visible.length && !visibleGit.length) {
      if (!emptyStateEl) {
        emptyStateEl = document.createElement("ui-empty-state");
        emptyStateEl.className = "projects-empty";
      }
      emptyStateEl.setAttribute("icon", !syncOnly && activeType === "git" ? "ri-git-repository-line" : "ri-folder-open-line");
      const hasAny = projects.length > 0 || (!syncOnly && gitProjects.length > 0);
      emptyStateEl.setAttribute("heading", hasAny
        ? "没有匹配的项目"
        : pinnedOnly ? "暂无置顶项目" : "暂无同步项目");
      emptyStateEl.setAttribute("desc", hasAny
        ? (syncOnly ? "可以更换搜索词或清除标签筛选。" : "可以更换搜索词、切换类型或清除标签筛选。")
        : pinnedOnly
          ? "在主页的项目卡片中，打开「更多操作」即可置顶。"
          : syncOnly
            ? "添加一个同步项目，开始管理本地与远端文件。"
            : "添加一个同步项目或 Git 仓库，开始管理本地与远端文件。");
      (pinnedOnly ? pinnedNodes : recentNodes).push(emptyStateEl);
    }

    if (attentionCountBadge) {
      const count = attentionNodes.length;
      attentionCountBadge.hidden = count === 0;
      attentionCountBadge.setAttribute("count", String(count));
    }

    for (const [sectionGrid, nodes] of [[attentionGrid, attentionNodes], [pinnedGrid, pinnedNodes], [recentGrid, recentNodes]]) {
      if (!sectionGrid) continue;
      sectionGrid.parentElement.hidden = nodes.length === 0;
      reconcileSectionChildren(sectionGrid, nodes);
    }

    updateSelection();

    if (gitFocusId && !document.activeElement?.closest(`[data-git-card="${CSS.escape(gitFocusId)}"]`)) {
      restoreCardFocus(grid, gitFocusId, gitFocused.dataset.gitAction);
    }
    if (focusProject && !document.activeElement?.closest(`[data-project="${CSS.escape(focusProject)}"]`)) {
      const card = grid.querySelector(`[data-project="${CSS.escape(focusProject)}"]`);
      if (focused.hasAttribute("data-select-project")) card?.querySelector("[data-select-project] input")?.focus();
      else card?.querySelector(`[data-action="${CSS.escape(focused.dataset.action)}"]`)?.focus();
    }
  }

  async function refreshGit() {
    const request = ++gitRevision;
    try {
      const loaded = await invoke("list_git_projects");
      if (request !== gitRevision || !grid.isConnected) return;
      gitProjects = pinnedOnly ? loaded.filter(repo => repo.pinned) : loaded;
      draw();
    } catch (error) {
      if (request === gitRevision && grid.isConnected) message(String(error));
    }
  }

  async function refresh() {
    const request = ++revision;
    try {
      const updated = await invoke("list_sync_projects");
      if (request === revision && grid.isConnected) {
        projects = pinnedOnly ? updated.filter(({ pinned }) => pinned) : updated;
        projectsLoaded = true;
        const ids = new Set(projects.map(({ id }) => id));
        for (const id of selectedProjects) if (!ids.has(id)) selectedProjects.delete(id);
        updateTags();
        draw();
      }
    } catch (err) {
      if (request === revision) message(String(err));
    }
  }

  async function runProject(project, { preview = false, endpointId = null, operation, showPreview = preview } = {}) {
    const { id } = project;
    if (project.running || busy.has(id) || isBatchPending(id)) return;
    const attempt = Math.floor(Date.now() / 1000);
    busy.set(id, operation === "repair" ? "正在修复共享索引…" : preview ? "正在检查…" : "正在同步…");
    message("");
    draw();
    let report;
    let error;
    try {
      report = operation === "status"
        ? await invoke("refresh_sync_project_status", { id })
        : await invoke("run_sync_project", { id, preview, endpointId, operation });
    } catch (err) {
      error = String(err) || "同步失败";
    } finally {
      busy.delete(id);
    }
    const missingDirectory = error === missingDirectoryMessage;
    const missingRemote = isRemotePathError(error);
    if (!preview && !missingDirectory && !missingRemote) notifySyncOutcome(project.name, report, !!error);
    if (grid.isConnected) {
      if (missingDirectory) {
        recoverLocalDirectory(project);
      } else if (missingRemote) {
        recoverRemoteDirectory(project, endpointId);
      } else if (showPreview) {
        openSyncReport(project, { preview, report, error, attempt, title: reportActions[operation]?.label });
      } else if (!preview && !report?.cancelled && report?.localMissing?.length) {
        offerMissingFiles(project, report);
      } else if (preview && error) {
        message(error);
      } else if (preview && report?.indexWarning) {
        message(`共享索引不可用 · ${report.indexWarning}`);
      }
      if (preview) draw();
      refresh();
    }
  }

  function recoverRemoteDirectory(project, endpointId) {
    if (remotePathDialog || !project.endpoints.length) return;
    remotePathDialog = true;
    replaceRemotePath(project, {
      endpointId,
      onClose() { remotePathDialog = false; },
      onComplete() {
        if (!grid.isConnected) return;
        message("远端路径已更换。", false);
        void refresh();
      },
    });
  }

  function recoverLocalDirectory(project) {
    chooseLocalRecovery(project, {
      replaceRemote() { recoverRemoteDirectory(project); },
      async redownload() {
        if (busy.has(project.id) || isBatchPending(project.id)) throw new Error("项目正在执行，请稍后重试");
        busy.set(project.id, "正在下载项目…");
        draw();
        try {
          const report = await invoke("redownload_sync_local_project", { id: project.id });
          if (grid.isConnected) message(`本地目录已恢复，下载 ${report.downloaded} 个文件。`, false);
        } finally {
          busy.delete(project.id);
          if (grid.isConnected) void refresh();
        }
      },
      chooseMoved() {
        selectProjectDirectory({ project, restoreProject: true, onComplete: () => {
          if (grid.isConnected) { message("已重新关联本地目录。", false); void refresh(); }
        } });
      },
      removeProject() { confirmDelete(project, { missingDirectory: true }); },
    });
  }

  function offerMissingFiles(project, report) {
    openMissingFiles(project, report, async (action, files) => {
      if (busy.has(project.id) || isBatchPending(project.id)) throw new Error("项目正在执行，请稍后重试");
      busy.set(project.id, "正在处理缺失文件…");
      try {
        return await invoke("resolve_sync_missing", { id: project.id, endpointId: report.endpointId, files, action });
      } finally {
        busy.delete(project.id);
        if (grid.isConnected) refresh();
      }
    }, (detail, warning) => {
      if (grid.isConnected) message(detail, warning);
    });
  }

  async function pinProject(project) {
    try {
      message("");
      await invoke("pin_sync_project", { id: project.id, pinned: !project.pinned });
    } catch (error) {
      if (grid.isConnected) message(String(error));
    } finally {
      if (grid.isConnected) refresh();
    }
  }

  async function openLocalFolder(project) {
    message("");
    try {
      await invoke("open_sync_local_folder", { localPath: project.localPath });
    } catch (error) {
      if (grid.isConnected) message(String(error));
    }
  }

  function confirmDelete(project, { missingDirectory = false } = {}) {
    if (deleteDialog || busy.has(project.id)) return;
    let stopProgress;
    deleteDialog = openDialog({
      title: `删除项目「${project.name}」？`,
      size: "sm",
      html: true,
      body: `
        <div class="project-delete">
          <p>删除此电脑上的项目配置和同步日志。NAS 上的文件会保留。</p>
          <div class="project-delete__path">本地目录 <strong></strong></div>
          ${missingDirectory ? "" : `<ui-checkbox label="同时清理本地文件"></ui-checkbox>
          <p class="project-delete__warning is-error" hidden>本地文件将被永久删除。项目目录及其 .gogosync 标识会保留。</p>`}
          <div class="sync-file-progress" data-cleanup-progress hidden></div>
          <p class="is-error" role="alert" hidden></p>
        </div>`,
      footer: `
        <ui-button data-cancel variant="secondary">取消</ui-button>
        <ui-button data-confirm variant="danger"><span data-confirm-label>删除项目</span></ui-button>`,
      onClose: () => { stopProgress?.(); deleteDialog = undefined; },
      onOpen: ({ root, bodyEl, footerEl, close }) => {
        bodyEl.querySelector("strong").textContent = project.localPath;
        stopProgress = watchProjectProgress(bodyEl.querySelector("[data-cleanup-progress]"), project.id);
        const checkbox = bodyEl.querySelector("ui-checkbox");
        const warning = bodyEl.querySelector(".project-delete__warning");
        const error = bodyEl.querySelector("[role=alert]");
        const confirm = footerEl.querySelector("[data-confirm]");
        const confirmLabel = confirm.querySelector("[data-confirm-label]");
        checkbox?.addEventListener("change", () => {
          warning.hidden = !checkbox.checked;
          confirmLabel.textContent = checkbox.checked ? "删除项目并清理文件" : "删除项目";
        });
        footerEl.querySelector("[data-cancel]").addEventListener("click", close);
        confirm.addEventListener("click", async () => {
          if (busy.has(project.id)) return;
          const clearLocal = checkbox?.checked ?? false;
          confirm.disabled = true;
          if (checkbox) checkbox.disabled = true;
          error.hidden = true;
          busy.set(project.id, "正在删除项目…");
          draw();
          try {
            await invoke("delete_sync_project", { id: project.id, localPath: project.localPath, clearLocal });
            if (root.isConnected) close();
          } catch (err) {
            if (root.isConnected) {
              error.textContent = String(err);
              error.hidden = false;
              confirm.disabled = false;
              if (checkbox) checkbox.disabled = false;
            } else if (grid.isConnected) {
              message(String(err));
            }
          } finally {
            busy.delete(project.id);
            if (grid.isConnected) refresh();
          }
        });
      },
    });
  }

  function openTitleMenu(event) {
    if (selecting) return;
    const title = event.target.closest('[data-action="open"]');
    if (!title) return;
    const project = projects.find(({ id }) => id === title.closest("[data-project]")?.dataset.project);
    if (!project) return;
    event.preventDefault();
    const position = event.type === "contextmenu" ? { x: event.clientX, y: event.clientY } : undefined;
    openProjectMenu(title, project, position);
  }

  function openFileBrowser(project) {
    if (isLocalDirectoryMissing(project)) recoverLocalDirectory(project);
    else navigate("project-files", { project, from: currentRoute });
  }

  function openActionMenu(button, items, position, menuProjectId = null) {
    const menu = UiContextMenu.open({
      ...(position ?? { anchor: button, placement: "auto" }),
      keyboardNavigation: true,
      items,
      onClose() {
        button.setAttribute("aria-expanded", "false");
        button.removeAttribute("aria-controls");
        if (projectMenu === menu) {
          projectMenu = null;
          projectMenuProjectId = null;
        }
        if (button.isConnected && menu.contains(document.activeElement)) button.focus();
        menu.inert = true;
      },
    });
    projectMenu = menu;
    projectMenuProjectId = menuProjectId;
    button.setAttribute("aria-expanded", "true");
    button.setAttribute("aria-controls", menu.id);
  }

  function confirmIndexRepair(project) {
    if (repairDialog) return;
    repairDialog = openDialog({
      title: "修复共享索引",
      size: "sm",
      body: "为重新计算文件哈希，修复可能会通过网络读取远端所有文件的完整内容，并产生大量流量。读取的文件不会保存到本地项目目录。",
      footer: '<ui-button data-cancel>取消</ui-button><ui-button variant="primary" data-confirm>开始修复</ui-button>',
      onOpen({ footerEl, close }) {
        footerEl.querySelector("[data-cancel]").addEventListener("click", close);
        footerEl.querySelector("[data-confirm]").addEventListener("click", () => {
          close();
          void runProject(project, { preview: true, operation: "repair" });
        });
      },
      onClose() { repairDialog = undefined; },
    });
  }

  function openFolderLocations(project) {
    const complete = (text, warning) => {
      if (!grid.isConnected) return;
      message(warning || text, Boolean(warning));
      void refresh();
    };
    manageProjectFolders(project, {
      localMove: () => selectProjectDirectory({ project, onComplete: () => complete("本地文件夹位置已更新。") }),
      localLink: () => selectProjectDirectory({ project, restoreProject: true, onComplete: () => complete("已重新关联本地文件夹。") }),
      remoteMove: () => moveRemoteFolder(project, (warning) => complete("远端文件夹位置已更新。", warning)),
      remoteLink: () => recoverRemoteDirectory(project),
    });
  }

  function openProjectMenu(button, project, position) {
    const disabled = project.running || busy.has(project.id) || isBatchPending(project.id);
    openActionMenu(button, [
      { label: "编辑项目", icon: "ri-pencil-line", disabled, onClick: () => navigate("project", { project, from: currentRoute }) },
      {
        label: project.pinned ? "取消置顶" : "置顶",
        icon: project.pinned ? "ri-pushpin-fill" : "ri-pushpin-line",
        onClick: () => pinProject(project),
      },
      { divider: true },
      { label: "文件管理", icon: "ri-file-search-line", disabled, onClick: () => openFileBrowser(project) },
      { label: "打开本地文件夹", icon: "ri-folder-open-line", onClick: () => openLocalFolder(project) },
      { label: "管理文件夹位置", icon: "ri-folder-transfer-line", disabled, onClick: () => openFolderLocations(project) },
      { divider: true },
      { label: "日志", icon: "ri-file-list-3-line", onClick: () => openSyncHistory(project) },
      ...(!project.lastReport?.cancelled && project.lastReport?.localMissing?.length ? [{
        label: "处理缺失文件",
        icon: "ri-file-warning-line",
        disabled,
        onClick: () => offerMissingFiles(project, project.lastReport),
      }] : []),
      ...Object.entries(reportActions).map(([operation, item]) => ({
        ...item,
        disabled,
        onClick: () => operation === "repair"
          ? confirmIndexRepair(project)
          : runProject(project, { preview: true, operation }),
      })),
      { divider: true },
      { label: "删除项目", icon: "ri-delete-bin-line", danger: true, disabled, onClick: () => confirmDelete(project) },
    ], position, project.id);
  }

  function startBatch(targets, mode) {
    void runProjectBatch(targets, mode, invoke);
  }

  function startSelectedBatch(mode) {
    startBatch(projects.filter(({ id }) => selectedProjects.has(id)), mode);
  }

  updateTypeChips();
  if (!ipc.isDesktop()) {
    entryMenu?.setAttribute("disabled", "");
    message("请打开桌面应用来连接目录并运行同步。", false);
    draw();
    return;
  }

  entryMenu?.setAttribute("aria-haspopup", "menu");
  entryMenu?.setAttribute("aria-expanded", "false");
  entryMenu?.addEventListener("click", () => openActionMenu(entryMenu, [
    { label: "新建项目", icon: "ri-add-line", onClick: () => navigate("project", { from: currentRoute }) },
    ...(syncOnly ? [] : [{ label: "添加 Git 仓库", icon: "ri-git-repository-line", onClick: () => navigate("git-projects", { add: true }) }]),
    { divider: true },
    { label: "导入远端项目", icon: "ri-download-cloud-line", onClick: () => navigate("project", { importExisting: true, from: currentRoute }) },
    { label: "恢复本地项目", icon: "ri-folder-history-line", onClick: () => selectProjectDirectory({
      onComplete: () => { if (grid.isConnected) { message("本地项目已恢复。", false); void refresh(); } },
    }) },
  ]));
  syncAll?.addEventListener("click", confirmSyncAll);
  selectProjects.addEventListener("click", () => {
    selecting = !selecting;
    if (!selecting) selectedProjects.clear();
    updateSelection();
  });
  selectAll.addEventListener("change", () => {
    selectedProjects.clear();
    if (selectAll.checked) for (const { id } of projects) selectedProjects.add(id);
    updateSelection();
  });
  refreshSelected.addEventListener("click", () => startSelectedBatch("refresh"));
  syncSelected.addEventListener("click", () => startSelectedBatch("sync"));
  function onBatchStart() { updateBatchFeedback(); draw(); }
  function onBatchFinish() { updateBatchFeedback(); draw(); void refresh(); }
  projectBatchEvents.addEventListener("start", onBatchStart);
  projectBatchEvents.addEventListener("progress", updateBatchFeedback);
  projectBatchEvents.addEventListener("finish", onBatchFinish);
  updateBatchFeedback();

  // 搜索与后端推送事件防抖合并（G-05）
  const searchScheduler = createDebouncedScheduler(() => {
    if (grid.isConnected) draw();
  }, 120);
  const refreshScheduler = createDebouncedScheduler(() => {
    if (grid.isConnected && !projectBatch?.running) void refresh();
  }, 150);
  const gitRefreshScheduler = createDebouncedScheduler(() => {
    if (grid.isConnected) void refreshGit();
  }, 150);

  search.addEventListener("input", () => searchScheduler.schedule());
  typeFilter?.addEventListener("change", (event) => {
    activeType = filterState.setType(event.detail.value || "all");
    searchScheduler.cancel();
    draw();
  });
  tagFilter.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-tag]");
    if (!chip) return;
    filterState.toggleTag(chip.dataset.tag);
    updateTagSelection();
    searchScheduler.cancel();
    draw();
  });
  if (!pinnedOnly) {
    void invoke("list_sync_tags").then((tags) => {
      if (!grid.isConnected) return;
      savedTags = tags;
      tagsLoaded = true;
      if (updateTags() && projectsLoaded) draw();
    }).catch((error) => {
      console.error("[sync] 无法读取标签", error);
      if (!grid.isConnected) return;
      tagsLoaded = true;
      if (updateTags() && projectsLoaded) draw();
    });
  }
  grid.addEventListener("contextmenu", openTitleMenu);
  grid.addEventListener("keydown", (event) => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) openTitleMenu(event);
  });
  grid.addEventListener("change", (event) => {
    if (!selecting || !event.target.matches("[data-select-project]")) return;
    setSelected(event.target.closest("[data-project]"), event.target.checked);
  });
  grid.addEventListener("click", (event) => {
    if (selecting) {
      const card = event.target.closest("[data-project]");
      if (card && !event.target.closest("[data-select-project]")) {
        setSelected(card, !selectedProjects.has(card.dataset.project));
      }
      return;
    }
    const button = event.target.closest("[data-action]");
    if (!button || button.hasAttribute("disabled")) return;
    const project = projects.find(({ id }) => id === button.closest("[data-project]")?.dataset.project);
    if (!project) return;
    const action = button.dataset.action;
    if (isLocalDirectoryMissing(project) && ["open-folder", "refresh-status"].includes(action)) { recoverLocalDirectory(project); return; }
    if (action === "open-folder") { openLocalFolder(project); return; }
    if (action === "open") { openFileBrowser(project); return; }
    if (action === "refresh-status") { runProject(project, { preview: true, operation: "status", showPreview: false }); return; }
    if (action === "more") openProjectMenu(button, project);
  });
  const stopProgress = watchSyncProgress(grid);
  ipc.listen("sync-projects-changed", () => {
    refreshScheduler.schedule();
  }).then((stop) => {
    if (!grid.isConnected) stop();
    else { unlisten = stop; void refresh(); }
  }).catch((err) => { message(String(err)); void refresh(); });
  if (!syncOnly) {
    void ipc.listen(gitProjectsChanged, () => {
      gitRefreshScheduler.schedule();
    }).then(stop => {
      if (!grid.isConnected) stop();
      else { unlistenGit = stop; void refreshGit(); }
    }).catch(() => void refreshGit());
  }
  return () => {
    stopProgress();
    searchScheduler.cancel();
    refreshScheduler.cancel();
    gitRefreshScheduler.cancel();
    revision++;
    unlisten?.();
    unlistenGit?.();
    gitRevision++;
    projectBatchEvents.removeEventListener("start", onBatchStart);
    projectBatchEvents.removeEventListener("progress", updateBatchFeedback);
    projectBatchEvents.removeEventListener("finish", onBatchFinish);
    if (projectMenu && UiContextMenu.current === projectMenu) UiContextMenu.close();
    deleteDialog?.close();
    repairDialog?.close();
    syncCardPool.clear();
    gitCardCache.clear();
  };
}
