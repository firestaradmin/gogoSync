import "my-tauri-ui-kit";
import { initTrayPopup } from "my-tauri-ui-kit/src/utils/tray-popup.js";
import { disableDefaultContextMenu } from "my-tauri-ui-kit/src/utils/webview-context-menu.js";
import { normalizeSettings } from "../core/config.js";
import { isLocalDirectoryMissing, isRemoteDirectoryMissing, isRemotePathError, projectStatusOutcome } from "./sync-status.js";
import { paintProjectIcon, savedProjectIcon } from "./project-icons.js";
import { syncOutcome } from "./sync-outcome.js";
import { drawSyncProgress, watchSyncProgress } from "./sync-progress.js";
import { gitChecked, gitCountSummary, gitNeedsAction, gitOpenFromTray, gitOutcome, gitProjectsChanged, gitResultText, gitWorking } from "./git-status.js";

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
const desktop = window.__TAURI__;
const invoke = (command, args) => desktop.core.invoke(command, args);
const localWork = new Map();
const iconCache = new Map();
const selectedTags = new Set();
let tagChoices = "";
let projects = [];
let gitProjects = [];
let queuedProjects = new Set();
let loadError = "";
let gitError = "";
let revision = 0;
let gitRevision = 0;
let refreshTimer;
let gitRefreshTimer;

function isGit() { return type.value === "git"; }

function drawGit() {
  const query = search.value.trim().toLowerCase();
  const visible = gitProjects.filter(project => [project.name, project.localPath, project.status?.branch]
    .some(value => value?.toLowerCase().includes(query)));
  empty.hidden = visible.length > 0;
  empty.textContent = gitError || (gitProjects.length ? "没有匹配的仓库" : "暂无 Git 仓库");
  const activeButton = document.activeElement?.closest("[data-project-action]");
  const activeId = activeButton?.closest("[data-project]")?.dataset.project;
  list.replaceChildren(...visible.map(project => {
    const row = template.content.firstElementChild.cloneNode(true);
    row.dataset.project = project.id;
    const name = row.querySelector("[data-name]");
    name.textContent = name.title = project.name;
    const icon = document.createElement("i");
    icon.className = "ri-git-repository-line";
    row.querySelector(".tray-project__icon").append(icon);
    const outcome = gitOutcome(project.status, localWork.get(project.id) || gitWorking(project), project.settings.refreshMinutes);
    const state = row.querySelector(".tray-project__status");
    state.title = `${outcome.action}\n${gitCountSummary(project.status)}\n${gitChecked(project.status)}`;
    state.querySelector("i").className = outcome.icon;
    state.querySelector("i").dataset.tone = outcome.tone;
    state.querySelector("span").textContent = outcome.label;
    const refresh = row.querySelector('[data-project-action="refresh"]');
    const sync = row.querySelector('[data-project-action="sync"]');
    const open = row.querySelector('[data-project-action="open-folder"]');
    open.dataset.projectAction = "open-git";
    open.querySelector("i").className = "ri-external-link-line";
    open.title = "在主窗口打开此 Git 项目";
    refresh.title = `刷新 ${project.name} 的状态`;
    sync.title = `立即同步 ${project.name}`;
    sync.disabled = refresh.disabled = project.running || localWork.has(project.id);
    return row;
  }));
  for (const button of list.querySelectorAll('[data-project-action="refresh"], [data-project-action="open-git"]')) {
    button.querySelector("button").setAttribute("aria-label", button.title);
  }
  if (activeId) {
    const row = list.querySelector(`[data-project="${CSS.escape(activeId)}"]`);
    const control = row?.querySelector(`[data-project-action="${activeButton.dataset.projectAction}"]`);
    if (control?.disabled) row?.querySelector('[data-project-action="open-git"]')?.focus();
    else control?.focus();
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
  const git = isGit();
  syncAll.hidden = refreshAll.hidden = git;
  stopBatch.hidden = git || !queuedProjects.size || !canStopBatch;
  tagFilters.hidden = git || !tagFilters.children.length;
  if (git) { drawGit(); return; }
  const inBatch = queuedProjects.size > 0;
  syncAll.disabled = refreshAll.disabled = !projects.length || inBatch;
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
    : desktop ? "暂无同步项目" : "请在桌面应用中查看同步项目。");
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
    button.querySelector("button").setAttribute("aria-label", button.title);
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
    status.textContent = String(error);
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
    if (isGit()) status.textContent = String(error);
  }
  if (isGit()) draw();
}

async function openGit(project, view = "sync") {
  await invoke("reveal_main_window");
  await desktop.event.emitTo("main", gitOpenFromTray, { id: project.id, view });
  await invoke("hide_tray_popup");
}

async function runGit(project, preview) {
  if (project.running || localWork.has(project.id)) return;
  localWork.set(project.id, preview ? "正在刷新…" : "正在同步…");
  status.textContent = "";
  draw();
  try {
    const result = await invoke(preview ? "refresh_git_project" : "run_git_project_sync",
      { id: project.id, ...(preview ? {} : { mode: "sync" }) });
    if (isGit()) status.textContent = `${project.name} · ${gitResultText(result)}`;
    if (!preview && gitNeedsAction(result)) await openGit(project, result.phase === "dirty" ? "changes" : "sync");
  } catch (error) {
    if (isGit()) status.textContent = String(error);
  } finally {
    localWork.delete(project.id);
    await refreshGitProjects();
  }
}

async function openFolder(project) {
  try {
    await invoke("open_sync_local_folder", { localPath: project.localPath });
  } catch (error) {
    status.textContent = `无法打开 ${project.name} 的本地目录：${error}`;
  }
}

async function runProject(project, preview) {
  if (project.running || localWork.has(project.id) || queuedProjects.has(project.id)) return;
  localWork.set(project.id, preview ? "正在刷新…" : "正在同步…");
  status.textContent = "";
  draw();
  try {
    if (preview) {
      await invoke("refresh_sync_project_status", { id: project.id });
      status.textContent = `${project.name} · 状态已刷新`;
    } else {
      const report = await invoke("run_sync_project", { id: project.id, preview: false, endpointId: null });
      const needsAction = !report.cancelled && (report.conflicts || report.skipped || report.localMissing?.length);
      const outcome = needsAction ? "有文件待处理，请打开主窗口" : syncOutcome(report).label;
      status.textContent = `${project.name} · ${report.indexWarning || outcome}`;
    }
  } catch (error) {
    status.textContent = isRemotePathError(String(error))
      ? `${project.name} · 远端路径找不到，请打开主窗口更换路径。`
      : `${project.name} · ${error}`;
  } finally {
    localWork.delete(project.id);
    await refreshProjects();
  }
}

function send(event) {
  void desktop.event.emitTo("main", event).catch((error) => {
    status.textContent = String(error);
  });
}

let canStopBatch = false;

async function init() {
  disableDefaultContextMenu();
  type.options = [{ value: "sync", label: "同步项目" }, { value: "git", label: "Git 仓库" }];
  type.value = "sync";
  search.querySelector("input").setAttribute("aria-label", "搜索项目名称、路径或标签");
  search.addEventListener("input", draw);
  type.addEventListener("change", () => {
    const git = isGit();
    search.value = "";
    search.setAttribute("placeholder", git ? "搜索仓库名称、路径或分支" : "搜索项目名称、路径或标签");
    search.querySelector("input").setAttribute("aria-label", search.getAttribute("placeholder"));
    status.textContent = "";
    draw();
    if (git && desktop?.event) void refreshGitProjects();
  });
  tagFilters.addEventListener("click", (event) => {
    const chip = event.target.closest("[data-tag]");
    if (!chip) return;
    const tag = chip.dataset.tag;
    if (!tag) selectedTags.clear();
    else if (selectedTags.has(tag)) selectedTags.delete(tag);
    else selectedTags.add(tag);
    draw();
  });
  if (desktop?.event) {
    watchSyncProgress(list);
    syncAll.addEventListener("click", () => send("tray-sync-all-requested"));
    stopBatch.addEventListener("click", () => send("tray-popup-stop-batch"));
    refreshAll.addEventListener("click", () => send("tray-popup-refresh-all"));
    list.addEventListener("click", (event) => {
      const button = event.target.closest("[data-project-action]");
      if (!button || button.disabled) return;
      const project = (isGit() ? gitProjects : projects).find(({ id }) => id === button.closest("[data-project]").dataset.project);
      if (!project) return;
      if (isGit()) {
        if (button.dataset.projectAction === "open-git") void openGit(project).catch(error => { status.textContent = String(error); });
        else void runGit(project, button.dataset.projectAction === "refresh");
        return;
      }
      if (button.dataset.projectAction === "open-folder") void openFolder(project);
      else void runProject(project, button.dataset.projectAction === "refresh");
    });
    await Promise.all([
      desktop.event.listen("sync-projects-changed", () => {
        clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => void refreshProjects(), 150);
      }),
      desktop.event.listen(gitProjectsChanged, () => {
        clearTimeout(gitRefreshTimer);
        gitRefreshTimer = setTimeout(() => void refreshGitProjects(), 150);
      }),
      desktop.event.listen("tray-popup-batch-state", ({ payload }) => {
        const wasRunning = queuedProjects.size > 0;
        queuedProjects = new Set(payload.pending);
        canStopBatch = payload.canStop;
        stopBatch.disabled = Boolean(payload.stopping);
        if (payload.status && !isGit()) status.textContent = payload.status;
        if (wasRunning && !queuedProjects.size) void refreshProjects();
        else draw();
      }),
    ]);
  }
  await initTrayPopup({
    panel,
    onShow() {
      if (!desktop?.event) { draw(); return; }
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

void init().catch((error) => { status.textContent = String(error); });
