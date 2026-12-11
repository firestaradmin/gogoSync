// G-09：托盘弹窗轻量按需导入，不加载全量组件与 162KB 展示纹理
import "my-tauri-ui-kit/components/tray-popup.js";
import "my-tauri-ui-kit/components/button.js";
import "my-tauri-ui-kit/components/icon-button.js";
import "my-tauri-ui-kit/components/segmented-control.js";
import "my-tauri-ui-kit/components/input.js";
import "my-tauri-ui-kit/components/tag.js";
import "my-tauri-ui-kit/components/progress.js";
import "my-tauri-ui-kit/components/status-badge.js";
import { initTrayPopup } from "my-tauri-ui-kit/utils/tray-popup.js";
import { disableDefaultContextMenu } from "my-tauri-ui-kit/utils/webview-context-menu.js";
import { normalizeSettings } from "../core/config.js";
import { ipc } from "../core/ipc.js";
import { isLocalDirectoryMissing, isRemoteDirectoryMissing, isRemotePathError, projectStatusOutcome } from "./sync-status.js";
import { paintProjectIcon, savedProjectIcon } from "./project-icons.js";
import { syncOutcome } from "./sync-outcome.js";
import { drawSyncProgress, watchSyncProgress } from "./sync-progress.js";
import {
  gitChecked,
  gitCountSummary,
  gitNeedsAction,
  gitOpenFromTray,
  gitOutcome,
  gitProjectsChanged,
  gitResultText,
  gitTrayRowPresentation,
  gitWorking,
  groupAndSortGitTrayRepos,
} from "./git-status.js";

const protocolGitIconUrl = new URL("../../assets/icons/protocol-git.png", import.meta.url).href;

const panel = document.querySelector("ui-tray-popup");
const list = panel.querySelector("[data-projects]");
const status = panel.querySelector("[data-tray-status]");
const empty = panel.querySelector("[data-project-empty]");
const template = document.getElementById("tray-project-template");
const syncAll = panel.querySelector("[data-sync-all]");
const refreshAll = panel.querySelector("[data-refresh-all]");
const stopBatch = panel.querySelector("[data-stop-batch]");
const search = panel.querySelector("[data-project-search]");
const tagFilters = panel.querySelector("[data-project-tags]");
const type = panel.querySelector("[data-project-type]");
const invoke = (command, args) => ipc.invoke(command, args);
const localWork = new Map();
const iconCache = new Map();
const selectedTags = new Set();
let tagChoices = "";
let typeOptionsKey = "";
let projects = [];
let gitProjects = [];
let queuedProjects = new Set();
let loadError = "";
let gitError = "";
let revision = 0;
let gitRevision = 0;
let refreshTimer;
let gitRefreshTimer;
let gitRefreshingAll = false;
let canStopBatch = false;

function isGit() { return type.value === "git"; }

function setFooterStatus(text, tone = "neutral") {
  status.replaceChildren();
  if (!text) return;
  if (tone !== "neutral") {
    const icon = document.createElement("i");
    icon.className = tone === "success"
      ? "ri-checkbox-circle-line gs-tone-success"
      : tone === "danger"
        ? "ri-error-warning-line gs-tone-danger"
        : "ri-information-line gs-tone-info";
    icon.setAttribute("aria-hidden", "true");
    status.append(icon);
  }
  const span = document.createElement("span");
  span.textContent = text;
  status.append(span);
}

function syncTypeIndicator() {
  if (!type) return;
  requestAnimationFrame(() => {
    // 触发 ui-segmented-control 的 attributeChangedCallback 重新测量当前激活项滑块位置
    type.setAttribute("aria-label", "项目类型");
  });
}

function updateTypeOptions() {
  const attentionCount = gitProjects.filter((repo) => gitNeedsAction(repo.status)).length;
  const key = `${attentionCount}`;
  if (key === typeOptionsKey) return;
  typeOptionsKey = key;
  const current = type.value || "sync";
  type.options = [
    { value: "sync", label: "同步项目", icon: "ri-folder-3-line" },
    {
      value: "git",
      label: "Git 仓库",
      icon: "ri-git-repository-line",
      count: attentionCount > 0 ? attentionCount : undefined,
      countTone: "warning",
    },
  ];
  type.value = current;
  syncTypeIndicator();
}

function createGitTrayRow(project) {
  const row = document.createElement("li");
  row.className = "gs-tray-row";
  row.dataset.project = project.id;
  row.tabIndex = 0;

  const iconWrap = document.createElement("span");
  iconWrap.className = "gs-tray-row__icon";
  iconWrap.setAttribute("aria-hidden", "true");
  const img = document.createElement("img");
  img.src = protocolGitIconUrl;
  img.alt = "";
  img.width = 26;
  img.height = 26;
  img.draggable = false;
  iconWrap.append(img);

  const working = localWork.get(project.id) || gitWorking(project);
  const pres = gitTrayRowPresentation(project, { working });
  const outcome = gitOutcome(project.status, working, project.settings?.refreshMinutes);

  const textCol = document.createElement("div");
  textCol.className = "gs-tray-row__text";

  const nameBtn = document.createElement("button");
  nameBtn.type = "button";
  nameBtn.className = "gs-tray-row__name";
  nameBtn.dataset.projectAction = "open-git";
  nameBtn.textContent = project.name;
  nameBtn.title = `${project.name}\n${project.localPath}`;

  const metaRow = document.createElement("div");
  metaRow.className = "gs-tray-row__meta";
  metaRow.title = `${outcome.action}\n${gitCountSummary(project.status)}\n${gitChecked(project.status)}`;

  const badge = document.createElement("ui-status-badge");
  badge.setAttribute("size", "sm");
  badge.setAttribute("tone", pres.badge.tone);
  if (pres.badge.icon) badge.setAttribute("icon", pres.badge.icon);
  badge.setAttribute("label", pres.badge.label);
  if (pres.badge.quiet) badge.setAttribute("quiet", "");
  metaRow.append(badge);

  if (pres.meta) {
    const metaSpan = document.createElement("span");
    metaSpan.className = "gs-tray-row__sub";
    metaSpan.textContent = pres.meta;
    metaRow.append(metaSpan);
  }
  textCol.append(nameBtn, metaRow);

  const actions = document.createElement("div");
  actions.className = "gs-tray-row__actions";
  const busy = Boolean(working || project.running);

  const refreshBtn = document.createElement("ui-icon-button");
  refreshBtn.className = "gs-tray-row__reveal";
  refreshBtn.size = "sm";
  refreshBtn.dataset.projectAction = "refresh";
  refreshBtn.title = `刷新 ${project.name} 的状态`;
  refreshBtn.setAttribute("aria-label", refreshBtn.title);
  refreshBtn.disabled = busy;
  refreshBtn.innerHTML = '<i class="ri-refresh-line" aria-hidden="true"></i>';

  const openBtn = document.createElement("ui-icon-button");
  openBtn.className = "gs-tray-row__reveal";
  openBtn.size = "sm";
  openBtn.dataset.projectAction = "open-git";
  openBtn.title = `在主窗口打开 ${project.name}`;
  openBtn.setAttribute("aria-label", openBtn.title);
  openBtn.innerHTML = '<i class="ri-external-link-line" aria-hidden="true"></i>';

  const primaryBtn = document.createElement("ui-button");
  primaryBtn.setAttribute("size", "sm");
  if (pres.primary.variant && pres.primary.variant !== "default") {
    primaryBtn.setAttribute("variant", pres.primary.variant);
  }
  primaryBtn.dataset.projectAction = pres.primary.action;
  primaryBtn.dataset.primaryAction = "";
  primaryBtn.textContent = pres.primary.label;
  primaryBtn.disabled = busy || pres.primary.disabled;

  actions.append(refreshBtn, openBtn, primaryBtn);
  row.append(iconWrap, textCol, actions);
  return row;
}

function drawGit() {
  const query = search.value.trim().toLowerCase();
  const { attention, other } = groupAndSortGitTrayRepos(gitProjects, query);
  const totalVisible = attention.length + other.length;

  refreshAll.disabled = !gitProjects.length || gitRefreshingAll;
  refreshAll.title = "刷新全部 Git 仓库状态（只读）";

  empty.hidden = totalVisible > 0;
  empty.textContent = gitError || (gitProjects.length ? "没有匹配的仓库" : "暂无 Git 仓库");

  const activeEl = document.activeElement;
  const activeAction = activeEl?.closest("[data-project-action]")?.dataset.projectAction;
  const activeId = activeEl?.closest("[data-project]")?.dataset.project;

  const nodes = [];
  if (attention.length) {
    const heading = document.createElement("li");
    heading.className = "gs-tray-section";
    heading.setAttribute("role", "presentation");
    const warnIcon = document.createElement("i");
    warnIcon.className = "ri-alert-line gs-tone-warning";
    warnIcon.setAttribute("aria-hidden", "true");
    heading.append(warnIcon, document.createTextNode(`需要处理 · ${attention.length}`));
    nodes.push(heading);
    for (const repo of attention) nodes.push(createGitTrayRow(repo));
  }
  if (other.length) {
    const heading = document.createElement("li");
    heading.className = "gs-tray-section";
    heading.setAttribute("role", "presentation");
    heading.textContent = `其他仓库 · ${other.length}`;
    nodes.push(heading);
    for (const repo of other) nodes.push(createGitTrayRow(repo));
  }
  list.replaceChildren(...nodes);

  if (activeId) {
    const row = list.querySelector(`[data-project="${CSS.escape(activeId)}"]`);
    if (activeAction) {
      const control = row?.querySelector(`[data-project-action="${CSS.escape(activeAction)}"]`);
      if (control?.disabled) row?.focus();
      else control?.focus();
    } else {
      row?.focus();
    }
  }
}

function updateTagFilters() {
  const tags = new Map();
  for (const project of projects) {
    for (const tag of project.tags ?? []) {
      const key = tag.toLowerCase();
      if (!tags.has(key)) tags.set(key, tag);
    }
  }
  const options = [...tags].sort(([, a], [, b]) => a.localeCompare(b, "zh-CN"));
  const choices = JSON.stringify(options);
  if (choices === tagChoices) return;
  tagChoices = choices;
  for (const tag of selectedTags) if (!tags.has(tag)) selectedTags.delete(tag);
  tagFilters.hidden = !options.length;
  tagFilters.replaceChildren(...(options.length ? [["", "全部标签"], ...options] : []).map(([key, label]) => {
    const chip = document.createElement("ui-tag");
    chip.dataset.tag = key;
    chip.setAttribute("variant", "filter");
    chip.setAttribute("label", label);
    return chip;
  }));
}

function draw() {
  updateTypeOptions();
  const git = isGit();
  // 决策 3：Git 分页绝不提供「同步所有」，仅保留只读「刷新全部」，且页头高度保持固定
  syncAll.hidden = git;
  refreshAll.hidden = false;
  stopBatch.hidden = git || !queuedProjects.size || !canStopBatch;
  tagFilters.hidden = git || !tagFilters.children.length;
  if (git) {
    drawGit();
    return;
  }
  const inBatch = queuedProjects.size > 0;
  syncAll.disabled = !projects.length || inBatch;
  refreshAll.disabled = !projects.length || inBatch;
  refreshAll.title = "刷新全部同步项目状态";
  for (const chip of tagFilters.children) {
    const tag = chip.dataset.tag;
    chip.toggleAttribute("selected", tag ? selectedTags.has(tag) : !selectedTags.size);
  }
  const query = search.value.trim().toLowerCase();
  const visible = projects.filter((project) => {
    const tags = (project.tags ?? []).map((tag) => tag.toLowerCase());
    return (!selectedTags.size || tags.some((tag) => selectedTags.has(tag)))
      && (!query || [project.name.toLowerCase(), project.localPath?.toLowerCase(), ...tags].some((value) => value?.includes(query)));
  });
  empty.hidden = visible.length > 0;
  empty.textContent = loadError || (projects.length ? "没有匹配的项目"
    : ipc.isDesktop() ? "暂无同步项目" : "请在桌面应用中查看同步项目。");
  const activeButton = document.activeElement?.closest("[data-project-action]");
  const activeId = activeButton?.closest("[data-project]")?.dataset.project;
  const rows = visible.map((project) => {
    const row = template.content.firstElementChild.cloneNode(true);
    row.dataset.project = project.id;
    drawSyncProgress(row.querySelector("[data-file-progress]"), project.id);
    const name = row.querySelector("[data-name]");
    name.textContent = project.name;
    name.title = project.name;
    paintProjectIcon(row.querySelector(".tray-project__icon"), savedProjectIcon(project), project.id, iconCache);

    const working = localWork.get(project.id) ?? (queuedProjects.has(project.id) ? "批量处理中…" : undefined);
    const outcome = projectStatusOutcome(project, working);
    const state = row.querySelector(".tray-project__status");
    state.title = outcome.action;
    state.querySelector("i").className = outcome.icon;
    state.querySelector("i").dataset.tone = outcome.tone;
    state.querySelector("span").textContent = outcome.label;
    const refresh = row.querySelector('[data-project-action="refresh"]');
    const sync = row.querySelector('[data-project-action="sync"]');
    const folder = row.querySelector('[data-project-action="open-folder"]');
    const missing = isLocalDirectoryMissing(project);
    refresh.title = `刷新 ${project.name} 的状态`;
    sync.title = missing ? "请在主窗口处理本地目录缺失"
      : isRemoteDirectoryMissing(project) ? "远端路径找不到时，可在主窗口更换路径" : `立即同步 ${project.name}`;
    folder.title = missing ? "本地目录缺失" : "在文件资源管理器中打开本地目录";
    const blocked = Boolean(working || project.running);
    refresh.toggleAttribute("disabled", blocked);
    sync.toggleAttribute("disabled", blocked || missing);
    folder.toggleAttribute("disabled", missing);
    return row;
  });
  list.replaceChildren(...rows);
  for (const button of list.querySelectorAll('[data-project-action="refresh"], [data-project-action="open-folder"]')) {
    button.setAttribute("aria-label", button.title);
  }
  if (activeId) {
    const button = list.querySelector(`[data-project="${CSS.escape(activeId)}"] [data-project-action="${activeButton.dataset.projectAction}"]`);
    if (!button?.disabled) button?.focus();
  }
}

async function refreshProjects() {
  const request = ++revision;
  try {
    const loaded = await invoke("list_sync_projects");
    if (request !== revision) return;
    projects = loaded;
    updateTagFilters();
    loadError = "";
  } catch (error) {
    if (request !== revision) return;
    loadError = "无法读取项目";
    setFooterStatus(String(error), "danger");
  }
  draw();
}

async function refreshGitProjects() {
  const request = ++gitRevision;
  try {
    const loaded = await invoke("list_git_projects");
    if (request !== gitRevision) return;
    gitProjects = loaded;
    gitError = "";
  } catch (error) {
    if (request !== gitRevision) return;
    gitError = "无法读取 Git 仓库";
    if (isGit()) setFooterStatus(String(error), "danger");
  }
  updateTypeOptions();
  if (isGit()) draw();
}

async function refreshAllGitReadOnly() {
  if (gitRefreshingAll || !gitProjects.length) return;
  gitRefreshingAll = true;
  draw();
  let ok = 0;
  let failed = 0;
  const targets = gitProjects.slice();
  setFooterStatus(`正在刷新 ${targets.length} 个 Git 仓库…`, "info");
  try {
    for (const repo of targets) {
      if (repo.running || localWork.has(repo.id)) continue;
      localWork.set(repo.id, "刷新中");
      draw();
      try {
        await invoke("refresh_git_project", { id: repo.id });
        ok += 1;
      } catch {
        failed += 1;
      } finally {
        localWork.delete(repo.id);
      }
    }
  } finally {
    gitRefreshingAll = false;
    await refreshGitProjects();
    if (isGit()) {
      setFooterStatus(
        failed ? `已刷新 ${ok} 个仓库，${failed} 个失败` : `已刷新全部 ${ok} 个仓库`,
        failed ? "danger" : "success",
      );
    }
  }
}

async function openGit(project, view = "auto") {
  await invoke("reveal_main_window");
  await ipc.emitTo("main", gitOpenFromTray, { id: project.id, view });
  await invoke("hide_tray_popup");
}

async function runGit(project, preview) {
  if (project.running || localWork.has(project.id)) return;
  localWork.set(project.id, preview ? "刷新中" : "同步中");
  setFooterStatus("");
  draw();
  try {
    const result = await invoke(preview ? "refresh_git_project" : "run_git_project_sync",
      { id: project.id, ...(preview ? {} : { mode: "sync" }) });
    if (isGit()) {
      setFooterStatus(`${project.name} · ${gitResultText(result)}`, result.phase === "failed" ? "danger" : "success");
    }
    if (!preview && gitNeedsAction(result)) {
      const targetView = result.phase === "dirty" ? "changes"
        : (result.phase === "noTarget" || result.phase === "confirmTarget") ? "edit" : "auto";
      await openGit(project, targetView);
    }
  } catch (error) {
    if (isGit()) setFooterStatus(String(error), "danger");
  } finally {
    localWork.delete(project.id);
    await refreshGitProjects();
  }
}

async function openFolder(project) {
  try {
    await invoke("open_sync_local_folder", { localPath: project.localPath });
  } catch (error) {
    setFooterStatus(`无法打开 ${project.name} 的本地目录：${error}`, "danger");
  }
}

async function runProject(project, preview) {
  if (project.running || localWork.has(project.id) || queuedProjects.has(project.id)) return;
  localWork.set(project.id, preview ? "正在刷新…" : "正在同步…");
  setFooterStatus("");
  draw();
  try {
    if (preview) {
      await invoke("refresh_sync_project_status", { id: project.id });
      setFooterStatus(`${project.name} · 状态已刷新`, "success");
    } else {
      const report = await invoke("run_sync_project", { id: project.id, preview: false, endpointId: null });
      const needsAction = !report.cancelled && (report.conflicts || report.skipped || report.localMissing?.length);
      const outcome = needsAction ? "有文件待处理，请打开主窗口" : syncOutcome(report).label;
      setFooterStatus(`${project.name} · ${report.indexWarning || outcome}`, needsAction ? "neutral" : "success");
    }
  } catch (error) {
    setFooterStatus(
      isRemotePathError(String(error))
        ? `${project.name} · 远端路径找不到，请打开主窗口更换路径。`
        : `${project.name} · ${error}`,
      "danger",
    );
  } finally {
    localWork.delete(project.id);
    await refreshProjects();
  }
}

function send(event) {
  void ipc.emitTo("main", event).catch((error) => {
    setFooterStatus(String(error), "danger");
  });
}

async function init() {
  disableDefaultContextMenu();
  updateTypeOptions();
  type.value = "sync";
  search.querySelector("input")?.setAttribute("aria-label", "搜索项目名称、路径或标签");
  let searchTimer = null;
  search.addEventListener("input", () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { searchTimer = null; draw(); }, 100);
  });
  type.addEventListener("change", () => {
    const git = isGit();
    search.value = "";
    clearTimeout(searchTimer);
    searchTimer = null;
    search.setAttribute("placeholder", git ? "搜索仓库、路径或分支" : "搜索项目名称、路径或标签");
    search.querySelector("input")?.setAttribute("aria-label", search.getAttribute("placeholder"));
    setFooterStatus("");
    syncTypeIndicator();
    draw();
    if (git && ipc.isDesktop()) void refreshGitProjects();
  });
  document.fonts?.ready?.then(() => syncTypeIndicator()).catch(() => {});
  tagFilters.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-tag]");
    if (!chip) return;
    const tag = chip.dataset.tag;
    if (!tag) selectedTags.clear();
    else if (selectedTags.has(tag)) selectedTags.delete(tag);
    else selectedTags.add(tag);
    draw();
  });

  // 托盘键盘导航：上下键在行间移动，回车执行当前行情境按钮
  list.addEventListener("keydown", (event) => {
    const rows = [...list.querySelectorAll("[data-project]")];
    if (!rows.length) return;
    const currentRow = event.target.closest("[data-project]");
    const index = rows.indexOf(currentRow);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      rows[Math.min(rows.length - 1, index + 1)]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      rows[Math.max(0, index - 1)]?.focus();
    } else if (event.key === "Enter" && event.target === currentRow) {
      event.preventDefault();
      currentRow.querySelector("[data-primary-action], [data-project-action=\"sync\"]")?.click();
    }
  });

  if (ipc.isDesktop()) {
    watchSyncProgress(list);
    panel.querySelector("[data-tray-open-main-header]")?.addEventListener("click", () => {
      void invoke("reveal_main_window").catch((error) => setFooterStatus(String(error), "danger"));
    });
    syncAll.addEventListener("click", () => send("tray-sync-all-requested"));
    stopBatch.addEventListener("click", () => send("tray-popup-stop-batch"));
    refreshAll.addEventListener("click", () => {
      if (isGit()) void refreshAllGitReadOnly();
      else send("tray-popup-refresh-all");
    });
    list.addEventListener("click", (event) => {
      const button = event.target.closest("[data-project-action]");
      if (!button || button.disabled) return;
      const project = (isGit() ? gitProjects : projects).find(({ id }) => id === button.closest("[data-project]").dataset.project);
      if (!project) return;
      const action = button.dataset.projectAction;
      if (isGit()) {
        if (action === "open-git") void openGit(project, "auto").catch((error) => setFooterStatus(String(error), "danger"));
        else if (action === "open-changes") void openGit(project, "changes").catch((error) => setFooterStatus(String(error), "danger"));
        else if (action === "open-edit") void openGit(project, "edit").catch((error) => setFooterStatus(String(error), "danger"));
        else void runGit(project, action === "refresh");
        return;
      }
      if (action === "open-folder") void openFolder(project);
      else void runProject(project, action === "refresh");
    });
    await Promise.all([
      ipc.listen("sync-projects-changed", () => {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => void refreshProjects(), 150);
      }),
      ipc.listen(gitProjectsChanged, () => {
        clearTimeout(gitRefreshTimer);
        gitRefreshTimer = setTimeout(() => void refreshGitProjects(), 150);
      }),
      ipc.listen("tray-popup-batch-state", ({ payload }) => {
        const wasRunning = queuedProjects.size > 0;
        queuedProjects = new Set(payload.pending);
        canStopBatch = payload.canStop;
        stopBatch.disabled = Boolean(payload.stopping);
        if (payload.status && !isGit()) setFooterStatus(payload.status);
        if (wasRunning && !queuedProjects.size) void refreshProjects();
        else draw();
      }),
    ]);
  }
  await initTrayPopup({
    panel,
    onShow() {
      if (!ipc.isDesktop()) { draw(); return; }
      send("tray-popup-request-state");
      return Promise.all([refreshProjects(), refreshGitProjects()]);
    },
    applyAppearance(raw) {
      const { theme, accent, customAccent } = normalizeSettings(raw);
      document.documentElement.dataset.theme = theme;
      document.documentElement.dataset.accent = accent;
      document.documentElement.style.setProperty("--accent-base", accent === "custom" ? customAccent : "");
    },
  });
}

void init().catch((error) => { setFooterStatus(String(error), "danger"); });
