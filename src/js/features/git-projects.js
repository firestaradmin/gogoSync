import { openModal } from "../components/modal.js";
import { guardNavigation, navigate } from "../core/router.js";
import { UiContextMenu } from "my-tauri-ui-kit";
import { createCommitGraph } from "../components/commit-graph.js";
import "../../css/features/git-commit-graph.css";
import * as files from "./file-browser.js";
import {
  buildAddGitProjectArgs,
  buildAddRemoteAction,
  canSaveGitProjectEdit,
  createChangesStatusController,
  gitChecked,
  gitCountSummary,
  gitOutcome,
  gitProjectsChanged,
  gitResultText,
  gitTarget,
  gitWorking,
  resolveEditCandidateIdentity,
} from "./git-status.js";

const core = () => window.__TAURI__?.core;
const invoke = (command, args) => core().invoke(command, args);
const field = (root, name) => root.querySelector("[data-" + name + "]");

function node(tag, text = "", className = "") {
  const element = document.createElement(tag);
  element.textContent = text;
  element.className = className;
  return element;
}

function button(label, click, variant = "ghost") {
  const element = node("ui-button", label);
  element.setAttribute("size", "sm");
  element.setAttribute("variant", variant);
  element.addEventListener("click", click);
  return element;
}

function form(title, label, body, submit, setup) {
  let teardown;
  openModal({
    title, size: "sm",
    body: '<div class="git-form">' + body + '<p class="git-feedback" role="status"></p></div>',
    footer: '<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-save variant="primary"><span data-save-label></span></ui-button>',
    onOpen({ bodyEl, footerEl, close }) {
      const save = field(footerEl, "save");
      const status = bodyEl.querySelector("[role=status]");
      field(save, "save-label").textContent = label;
      field(footerEl, "cancel").addEventListener("click", close);
      teardown = setup?.(bodyEl, status, footerEl);
      save.addEventListener("click", async () => {
        if (save.disabled) return;
        save.disabled = true;
        status.textContent = "正在处理…";
        try {
          const complete = await submit(bodyEl);
          if (bodyEl.isConnected) {
            close();
            complete?.();
          }
        } catch (error) {
          status.textContent = String(error);
        } finally {
          save.disabled = false;
          teardown?.refresh?.();
        }
      });
    },
    onClose() {
      teardown?.close?.();
    },
  });
}

export function titlebarActions() {
  return '<ui-button id="add-git-project" variant="primary" size="sm"><i slot="icon" class="ri-add-line" aria-hidden="true"></i>添加仓库</ui-button>';
}

export function render() {
  return `<section class="git-projects">
    <div class="git-toolbar"><ui-input data-search type="search" aria-label="搜索仓库" placeholder="搜索仓库名称或本地目录"></ui-input></div>
    <p class="git-feedback" role="status"></p>
    <div class="projects-grid" data-repositories></div>
  </section>`;
}

export function openRepository(repo, from = "git-projects", view = "sync", path) {
  return navigate("git-repository", { repo, from, view, path });
}

export function cardMatches(repo, query) {
  return [repo.name, repo.localPath, repo.status?.branch, repo.status?.target?.remote, repo.status?.target?.branch, "git"].some(value => value?.toLowerCase().includes(query));
}

export function renderCard(repo, from, feedback, refresh) {
  const card = node("ui-panel", "", "project-card git-card");
  card.dataset.gitCard = repo.id;
  card.dataset.updated = repo.updated;
  card.classList.toggle("is-pinned", repo.pinned);
  card.innerHTML = `<div class="project-card__body">
    <header class="project-card__header">
      <h3 class="project-card__title"><ui-button class="project-card__name" variant="ghost" size="lg" data-git-action="open">
        <span slot="icon" class="project-icon project-card__icon git-card__icon" aria-hidden="true"><i class="ri-git-repository-line"></i></span>
        <span class="project-card__name-label"><span class="project-card__name-row" data-name></span><span data-target></span></span>
        <i class="ri-arrow-right-s-line project-card__chevron" aria-hidden="true"></i>
      </ui-button></h3>
    </header>
    <div class="project-card__location">
      <ui-button class="project-card__path" variant="ghost" size="sm" data-git-action="folder"><i slot="icon" class="ri-folder-open-line" aria-hidden="true"></i><span data-path></span></ui-button>
    </div>
    <div class="project-card__status">
      <ui-button class="project-card__sync-info" variant="ghost" size="sm" data-git-action="refresh">
        <i slot="icon" data-icon aria-hidden="true"></i>
        <span class="project-card__sync-info-text"><span data-state></span><span data-checked class="project-card__time"></span></span>
      </ui-button>
      <p data-counts class="git-card__counts"></p>
    </div>
    <footer class="project-card__actions">
      <div class="project-card__primary-actions"><ui-button variant="primary" size="sm" data-git-action="sync"><i slot="icon" class="ri-refresh-line" aria-hidden="true"></i>立即同步</ui-button></div>
      <div class="project-card__secondary-actions"><ui-button variant="ghost" size="sm" data-git-action="more"><i slot="icon" class="ri-more-2-line" aria-hidden="true"></i><span>更多操作</span></ui-button></div>
    </footer>
  </div>`;
  const get = name => field(card, name);
  const control = action => card.querySelector(`[data-git-action="${action}"]`);
  const title = get("name");
  const { status, settings } = repo;
  title.textContent = title.title = repo.name;
  get("target").textContent = status?.branch ? `Git · ${status.branch} → ${gitTarget(status)}` : "Git 仓库";
  get("target").title = get("target").textContent;
  get("path").textContent = repo.localPath;
  control("folder").title = repo.localPath;
  get("counts").textContent = gitCountSummary(status);
  const outcome = gitOutcome(status, gitWorking(repo), settings?.refreshMinutes);
  get("state").textContent = outcome.label;
  get("icon").className = outcome.icon;
  get("icon").dataset.tone = outcome.tone;
  get("checked").textContent = gitChecked(status);
  control("refresh").title = `刷新状态 · ${outcome.action}`;
  control("open").addEventListener("click", () => openRepository(repo, from));
  control("folder").addEventListener("click", () => {
    void invoke("git_project_file", { id: repo.id, action: "open", path: [] }).catch(error => feedback(String(error), true));
  });
  const run = async preview => {
    if (control("sync").disabled || !card.isConnected) return;
    control("sync").disabled = control("refresh").disabled = true;
    try {
      const result = await invoke(preview ? "refresh_git_project" : "run_git_project_sync",
        { id: repo.id, ...(preview ? {} : { mode: "sync" }) });
      if (!card.closest("body") && !document.querySelector(`[data-git-card="${CSS.escape(repo.id)}"]`)) return;
      feedback(`${repo.name} · ${gitResultText(result)}`, result.phase === "failed");
      if (!preview && result.phase === "dirty") openRepository(repo, from, "changes");
      else if (!preview && (result.phase === "noTarget" || (result.phase === "confirmTarget" && !result.target))) openEdit(repo, from);
      else if (!preview && ["confirmTarget", "detached", "unborn", "diverged", "inProgress", "missingBranch"].includes(result.phase)) {
        openRepository(repo, from);
      }
    } catch (error) {
      feedback(String(error), true);
    } finally {
      if (card.isConnected) control("sync").disabled = control("refresh").disabled = false;
      refresh();
    }
  };
  control("sync").disabled = control("refresh").disabled = repo.running;
  control("sync").addEventListener("click", () => void run(false));
  control("refresh").addEventListener("click", () => void run(true));

  queueMicrotask(() => {
    const menuTrigger = control("more").querySelector("button");
    menuTrigger?.setAttribute("aria-haspopup", "menu");
    menuTrigger?.setAttribute("aria-label", "更多操作");
    menuTrigger?.setAttribute("aria-expanded", "false");
  });
  let menu;
  function openMenu(position) {
    const menuTrigger = control("more").querySelector("button");
    menu = UiContextMenu.open({
      ...(position ?? { anchor: menuTrigger, placement: "auto" }),
      className: "git-card-menu",
      keyboardNavigation: true,
      items: [
        { label: "编辑项目", icon: "ri-pencil-line", onClick: () => openEdit(repo, from) },
        { label: repo.pinned ? "取消置顶" : "置顶", icon: "ri-pushpin-line", onClick: () => {
          void invoke("set_git_project_pinned", { id: repo.id, pinned: !repo.pinned })
            .then(refresh).catch(error => feedback(String(error), true));
        } },
        { label: "提交与历史", icon: "ri-git-commit-line", onClick: () => openRepository(repo, from, "history") },
        { label: "文件整理", icon: "ri-file-search-line", onClick: () => openRepository(repo, from, "files") },
        { divider: true },
        { label: "移除项目", icon: "ri-delete-bin-line", danger: true, disabled: repo.running, onClick: () => {
          form(`移除「${repo.name}」？`, "移除",
            "<p>移除项目记录，保留本地文件和提交历史。</p>", async () => {
              await invoke("manage_git_project", { id: repo.id, action: { kind: "remove" } });
              refresh();
            });
        } },
      ],
      onClose() {
        menuTrigger.setAttribute("aria-expanded", "false");
        menuTrigger.removeAttribute("aria-controls");
        if (menuTrigger.isConnected && menu?.contains(document.activeElement)) menuTrigger.focus();
      },
    });
    menuTrigger.setAttribute("aria-expanded", "true");
    menuTrigger.setAttribute("aria-controls", menu.id);
  }
  control("more").addEventListener("click", () => openMenu());
  control("open").addEventListener("contextmenu", event => {
    event.preventDefault();
    openMenu({ x: event.clientX, y: event.clientY });
  });
  control("open").addEventListener("keydown", event => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      openMenu();
    }
  });
  return card;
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
  const feedback = text => { if (page.isConnected) status.textContent = text; };
  function draw() {
    if (UiContextMenu.current?.classList.contains("git-card-menu")) UiContextMenu.close();
    const query = search.value.trim().toLowerCase();
    const focused = document.activeElement?.closest("[data-git-action]");
    const focusId = focused?.closest("[data-git-card]")?.dataset.gitCard;
    const cards = repos.filter(repo => cardMatches(repo, query))
      .map(repo => renderCard(repo, "git-projects", feedback, refresh));
    list.replaceChildren(...cards);
    if (focusId) restoreCardFocus(list, focusId, focused.dataset.gitAction);
    if (!cards.length) list.append(node("p", repos.length ? "没有匹配的仓库。" : "暂无 Git 仓库。", "git-path"));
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
    return;
  }
  add.addEventListener("click", () => form("添加 Git 仓库", "添加", `
    <ui-segmented-control data-mode value="import" aria-label="添加方式"></ui-segmented-control>
    <label><span data-name-label>显示名称（可选）</span><ui-input data-name></ui-input></label>
    <label data-url-field hidden>远端地址<ui-input data-url placeholder="HTTPS 或 SSH"></ui-input></label>
    <label><span data-directory-label>仓库根目录</span><div class="git-path-picker">
      <ui-input data-directory readonly></ui-input><ui-button data-browse>浏览</ui-button>
    </div></label>`, async body => {
    const payload = buildAddGitProjectArgs({
      mode: field(body, "mode").value,
      name: field(body, "name").value,
      directory: field(body, "directory").value,
      url: field(body, "url").value,
    });
    const repo = await invoke("add_git_project", payload);
    await refresh();
    return () => { if (page.isConnected) openRepository(repo); };
  }, (body, feedback) => {
    const mode = field(body, "mode");
    const directory = field(body, "directory");
    mode.options = [
      { value: "import", label: "导入本地" },
      { value: "init", label: "新建仓库" },
      { value: "clone", label: "克隆远端" },
    ];
    mode.addEventListener("change", () => {
      const clone = mode.value === "clone";
      field(body, "name-label").textContent = clone ? "新文件夹名称" : "显示名称（可选）";
      field(body, "directory-label").textContent = clone ? "保存到父目录" : "仓库根目录";
      field(body, "url-field").hidden = !clone;
      directory.value = "";
    });
    field(body, "browse").addEventListener("click", async () => {
      const requestedMode = mode.value;
      try {
        const selected = await invoke("plugin:dialog|open", { options: { directory: true, multiple: false } });
        if (selected && mode.value === requestedMode) directory.value = selected;
      } catch (error) {
        feedback.textContent = String(error);
      }
    });
  }));
  void refresh();
  if (beginAdd) add.click();
  void window.__TAURI__.event.listen(gitProjectsChanged, refresh).then(unlisten => {
    if (page.isConnected) stop = unlisten;
    else unlisten();
  }).catch(error => feedback(String(error)));
  return () => { stop?.(); };
}

export function restoreCardFocus(scope, id, action) {
  const card = scope.querySelector(`[data-git-card="${CSS.escape(id)}"]`);
  const target = card?.querySelector(`[data-git-action="${CSS.escape(action)}"]`);
  if (target?.disabled) card?.querySelector('[data-git-action="open"]')?.focus();
  else target?.focus();
}

function repoRead(repo, request) {
  return invoke("read_git_project", { id: repo.id, request });
}

function openEdit(repo, from, returnTo = "list") {
  navigate("git-project-edit", { repo, from, returnTo });
}

export function renderEdit() {
  return `<section class="git-edit git-form">
    <div class="git-toolbar"><ui-button data-back variant="ghost" size="sm"><i slot="icon" class="ri-arrow-left-line" aria-hidden="true"></i>返回</ui-button></div>
    <ui-panel heading="项目">
      <div class="git-form git-edit__fields">
        <label>项目名称<ui-input data-name aria-label="项目名称"></ui-input></label>
        <p class="git-path" data-path></p>
      </div>
    </ui-panel>
    <ui-panel heading="同步目标">
      <div class="git-form git-edit__fields">
        <p class="git-path" data-current></p>
        <label>目标来源<ui-select data-source aria-label="目标来源"></ui-select></label>
        <div class="git-edit__target" data-override hidden>
          <label>远端<ui-select data-remote aria-label="远端"></ui-select></label>
          <label>远端分支<ui-input data-branch aria-label="远端分支" placeholder="例如 main 或 release/stable"></ui-input></label>
        </div>
        <p class="git-path" data-candidate-url></p>
      </div>
    </ui-panel>
    <ui-panel heading="自动任务">
      <div class="git-form git-edit__fields">
        <div class="git-edit__schedule"><ui-switch data-auto-sync label="定时同步"></ui-switch><label>间隔 <ui-stepper data-sync-min aria-label="同步间隔（分钟）" min="1" max="1440" step="1"></ui-stepper> 分钟</label></div>
        <label data-schedule-field hidden>定时分支<ui-select data-scheduled-branch aria-label="定时分支"></ui-select></label>
        <p class="git-path" data-schedule-help></p>
        <div class="git-edit__schedule"><ui-switch data-auto-refresh label="自动刷新"></ui-switch><label>间隔 <ui-stepper data-refresh-min aria-label="刷新间隔（分钟）" min="1" max="1440" step="1"></ui-stepper> 分钟</label></div>
        <p class="git-path">刷新只检查改动和远端分支。</p>
      </div>
    </ui-panel>
    <p class="git-feedback" role="status"></p>
    <div class="git-toolbar git-edit__save"><ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-save variant="primary" disabled>保存</ui-button></div>
  </section>`;
}

function setOptions(select, options, value = select.value) {
  const current = select.options;
  if (current.length === options.length && current.every((item, index) => item.value === options[index][0] && item.label === options[index][1])) {
    if (value !== select.value && options.some(([option]) => option === value)) select.value = value;
    return;
  }
  select.options = options.map(([value, label]) => ({ value, label }));
  if (options.some(([option]) => option === value)) select.value = value;
  else if (options.length) select.value = options[0][0];
}

export function bindEdit({ repo, from = "git-projects", returnTo = "list" }) {
  const page = document.querySelector(".git-edit");
  const get = name => field(page, name);
  const feedback = page.querySelector("[role=status]");
  const back = project => returnTo !== "list" ? openRepository(project, from, returnTo) : navigate(from);
  const source = get("source");
  const remote = get("remote");
  const branch = get("branch");
  const autoSync = get("auto-sync");
  const autoRefresh = get("auto-refresh");
  const save = get("save");
  const exit = () => back(repo);
  get("path").textContent = repo.localPath;
  get("back").addEventListener("click", exit);
  get("cancel").addEventListener("click", exit);
  let overview;
  let baseline;
  let saving = false;
  let confirmed = false;

  function values() {
    return {
      name: get("name").value.trim(),
      branch: overview?.branch ?? "",
      target: source.value === "custom" ? { remote: remote.value, branch: branch.value.trim() } : null,
      expectedIdentity: resolveEditCandidateIdentity(overview, source.value, remote.value),
      autoSync: autoSync.checked,
      scheduledBranch: get("scheduled-branch").value || null,
      syncMinutes: Number(get("sync-min").value),
      autoRefresh: autoRefresh.checked,
      refreshMinutes: Number(get("refresh-min").value),
    };
  }
  function changed() { return overview && !confirmed && JSON.stringify(values()) !== baseline; }
  function state() {
    const selected = values();
    const custom = source.value === "custom";
    const upstream = overview?.upstream ?? null;
    const existingTarget = overview?.branch && Object.hasOwn(overview.settings?.targets ?? {}, overview.branch)
      ? overview.settings.targets[overview.branch]
      : null;
    const keepingExistingTarget = Boolean(
      custom
      && existingTarget
      && existingTarget.remote === selected.target?.remote
      && existingTarget.branch === selected.target?.branch,
    );
    const candidateEl = get("candidate-url");
    if (!overview?.branch) {
      candidateEl.textContent = "";
    } else if (custom) {
      candidateEl.textContent = !remote.value
        ? "请选择远端以核对地址。"
        : selected.expectedIdentity
          ? `候选远端地址 · ${selected.expectedIdentity.fetchUrl}`
          : keepingExistingTarget && !selected.autoSync
            ? "所选远端的地址身份无法核验；可先保存关闭定时同步，重新启用同步前请在 Git 中修正远端配置。"
            : "所选远端的地址身份无法核验，请在 Git 中修正远端配置。";
    } else {
      candidateEl.textContent = !upstream
        ? "当前分支未配置 Git 上游。"
        : upstream.identity
          ? `Git 上游 · ${upstream.target.remote}/${upstream.target.branch} · ${upstream.identity.fetchUrl}`
          : `Git 上游 · ${upstream.target.remote}/${upstream.target.branch}（${upstream.error || "远端地址身份无法核验"}）`;
    }
    get("override").hidden = !custom;
    get("sync-min").disabled = !autoSync.checked || saving;
    get("schedule-field").hidden = !autoSync.checked;
    get("scheduled-branch").disabled = !autoSync.checked || saving || get("scheduled-branch").options.length < 2;
    get("refresh-min").disabled = !autoRefresh.checked || saving;
    const enablingForeignScheduled = Boolean(
      selected.autoSync
      && !overview?.settings?.autoSync
      && (selected.scheduledBranch || overview?.branch) !== overview?.branch,
    );
    get("schedule-help").textContent = enablingForeignScheduled
      ? "重新启用定时同步时，请先检出所选定时分支并核对远端地址，或改选当前分支。"
      : get("scheduled-branch").value
        ? "只在定时分支已检出且工作区干净时写入。"
        : "请先检出本地分支。";
    save.disabled = saving || !canSaveGitProjectEdit(overview, selected);
  }

  guardNavigation(proceed => {
    if (saving) return false;
    if (!changed()) return true;
    form("放弃编辑？", "放弃修改", "<p>项目设置尚未保存。</p>", async () => () => {
      confirmed = true;
      proceed();
    });
    return false;
  }, () => saving || changed());
  page.addEventListener("input", state);
  page.addEventListener("change", state);
  save.addEventListener("click", async () => {
    if (save.disabled) return;
    saving = true;
    state();
    feedback.textContent = "正在保存…";
    const edit = values();
    try {
      await invoke("edit_git_project", { id: repo.id, edit });
      confirmed = true;
      saving = false;
      back({ ...repo, name: edit.name });
    } catch (error) {
      feedback.textContent = String(error);
    } finally {
      saving = false;
      state();
    }
  });

  void (async () => {
    try {
      overview = await repoRead(repo, { kind: "overview" });
      if (!page.isConnected) return;
      const settings = overview.settings;
      const explicit = Object.hasOwn(settings.targets, overview.branch) ? settings.targets[overview.branch] : null;
      const invalidExplicit = Boolean(overview.branch && settings.invalidTargets?.includes(overview.branch));
      get("name").value = repo.name;
      get("current").textContent = !overview.branch
        ? "当前为分离 HEAD"
        : invalidExplicit
          ? `当前分支 · ${overview.branch} · 原显式同步目标已失效，请重新配置或确认使用 Git 上游`
          : overview.status.phase === "confirmTarget" || (overview.status.target && !overview.status.targetIdentity)
            ? `当前分支 · ${overview.branch} · ${gitTarget(overview.status)}（${overview.status.remoteError || "同步目标需重新确认"}）`
            : `当前分支 · ${overview.branch} · 同步至 ${gitTarget(overview.status)}`;
      setOptions(source, [["upstream", "使用 Git 上游"], ["custom", "指定远端分支"]], explicit || invalidExplicit ? "custom" : "upstream");
      const remotes = overview.remotes.map(item => [item.name, item.name]);
      if (explicit?.remote && !remotes.some(([name]) => name === explicit.remote)) remotes.push([explicit.remote, `${explicit.remote}（不可用）`]);
      setOptions(remote, [["", "选择远端"], ...remotes], explicit?.remote ?? (invalidExplicit ? "" : overview.status.target?.remote ?? ""));
      branch.value = explicit?.branch ?? (invalidExplicit ? overview.branch : overview.status.target?.branch ?? overview.branch);
      source.disabled = !overview.branch;
      const scheduledBranches = [...new Set([settings.scheduledBranch, overview.branch].filter(Boolean))];
      setOptions(get("scheduled-branch"), scheduledBranches.map(branch => [branch, branch]), settings.scheduledBranch || overview.branch);
      autoSync.disabled = !scheduledBranches.length;
      autoSync.checked = settings.autoSync;
      autoRefresh.checked = settings.autoRefresh;
      get("sync-min").value = settings.syncMinutes;
      get("refresh-min").value = settings.refreshMinutes;
      baseline = JSON.stringify(values());
      state();
    } catch (error) {
      feedback.textContent = String(error);
    }
  })();
}

export function renderRepository() {
  return `<section class="git-workspace">
    <div class="git-toolbar git-workspace__header">
      <ui-button data-back variant="ghost" size="sm"><i slot="icon" class="ri-arrow-left-line" aria-hidden="true"></i>返回</ui-button>
      <p class="git-path" data-location></p>
      <ui-button data-edit variant="ghost" size="sm"><i slot="icon" class="ri-pencil-line" aria-hidden="true"></i>编辑项目</ui-button>
    </div>
    <ui-segmented-control data-view value="sync" aria-label="Git 项目页面"></ui-segmented-control>
    <p class="git-feedback" role="status"></p>
    <div data-content></div>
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

export function bindRepository({ repo, from = "git-projects", view: initial = "sync", path }) {
  const page = document.querySelector(".git-workspace");
  const get = name => field(page, name);
  const content = get("content");
  const view = get("view");
  const feedback = page.querySelector("[role=status]");
  const read = request => repoRead(repo, request);
  let overview;
  let working = "";
  let mountedView;
  let generation = 0;
  let refreshRevision = 0;
  let cleanup;
  let syncChangesStatus;
  let activeChangesController;
  let activeCommitModal;
  let stop;
  let selectedPath = path;
  let showChanges = initial === "changes";
  let branchFilter = "";
  let showRemote = false;
  let graphSelection;

  view.options = [
    { value: "sync", label: "同步" },
    { value: "history", label: "提交与历史" },
    { value: "files", label: "文件整理" },
  ];
  view.value = showChanges ? "history" : initial;
  get("location").textContent = get("location").title = repo.localPath;
  get("back").addEventListener("click", () => navigate(from));
  get("edit").addEventListener("click", () => openEdit(repo, from, showChanges && view.value === "history" ? "changes" : view.value));
  view.addEventListener("change", () => { if (overview) draw(); });
  function say(text) { if (page.isConnected) feedback.textContent = text; }

  function openChanges(file) {
    selectedPath = file;
    showChanges = true;
    view.value = "history";
    draw(true);
    content.querySelector("[data-current-changes]")?.focus();
  }

  function updateControls() {
    get("edit").disabled = Boolean(working);
    for (const control of content.querySelectorAll("[data-git-write]")) {
      control.disabled = Boolean(working) || control.hasAttribute("data-unavailable");
    }
  }

  async function refresh(force = false) {
    if (!page.isConnected) return;
    const revision = ++refreshRevision;
    try {
      const loaded = await read({ kind: "overview" });
      if (!page.isConnected || revision !== refreshRevision) return;
      const changedTip = overview?.status?.remoteHead !== loaded.status.remoteHead || overview?.status?.head !== loaded.status.head;
      overview = loaded;
      if (!force && view.value === "history" && showChanges && syncChangesStatus) {
        syncChangesStatus(loaded.status);
        return;
      }
      draw(force || (changedTip && view.value === "history" && !showChanges));
    } catch (error) {
      if (revision === refreshRevision) say(String(error));
    }
  }

  async function run(label, action, after) {
    if (working) throw new Error("请等待当前操作完成。");
    working = label;
    updateControls();
    say(label);
    let result;
    try {
      result = await action();
    } catch (error) {
      say(String(error));
      throw error;
    } finally {
      working = "";
      await refresh(Boolean(after));
      updateControls();
    }
    if (page.isConnected) {
      say(result?.phase ? (view.value === "sync" ? "" : gitResultText(result)) : "操作完成");
      after?.(result);
    }
    return result;
  }

  function doRun(label, action, after) {
    void run(label, action, after).catch(() => {});
  }

  const mutation = action => invoke("manage_git_project", { id: repo.id, action });
  const synchronize = (mode, expected) => invoke("run_git_project_sync", { id: repo.id, mode, expected });
  const refreshStatus = () => invoke("refresh_git_project", { id: repo.id });
  function writeControl(control, unavailable = false) {
    control.dataset.gitWrite = "";
    control.toggleAttribute("data-unavailable", unavailable);
    return control;
  }

  function drawSync() {
    if (mountedView !== "sync") {
      content.innerHTML = `<ui-panel class="git-overview">
        <header class="git-overview__header"><div><p class="git-path" data-target></p><h3 data-status><i aria-hidden="true"></i><span></span></h3></div>
          <div class="git-toolbar"><ui-button data-refresh size="sm" variant="ghost"><i slot="icon" class="ri-refresh-line" aria-hidden="true"></i>刷新状态</ui-button>
          <ui-button data-sync size="sm" variant="primary">立即同步</ui-button></div>
        </header>
        <dl class="git-overview__counts"><div><dt>待提交文件</dt><dd data-changed></dd></div><div><dt>待推送提交</dt><dd data-ahead></dd></div><div><dt>待拉取提交</dt><dd data-behind></dd></div></dl>
        <p class="git-path" data-checked></p><p class="git-path" data-verified></p><p class="git-path" data-scheduled></p><p class="git-feedback" data-action></p>
        <div class="git-toolbar" data-next></div>
      </ui-panel>
      <details class="git-operations"><summary>分支与远端操作</summary>
        <div class="git-toolbar"><ui-select data-local aria-label="本地分支"></ui-select><ui-button data-switch size="sm">检出分支</ui-button>
          <ui-select data-remote aria-label="获取的远端"></ui-select><ui-button data-fetch size="sm">获取</ui-button><ui-button data-add size="sm" variant="ghost">添加远端</ui-button>
          <ui-button data-pull size="sm">拉取</ui-button><ui-button data-push size="sm">推送</ui-button>
        </div>
      </details>`;
      const control = name => field(content, name);
      control("refresh").addEventListener("click", () => doRun("正在检查…", refreshStatus));
      control("sync").addEventListener("click", () => doRun("正在同步…", () => synchronize("sync", null), result => {
        if (result.phase === "dirty") openChanges();
      }));
      control("fetch").addEventListener("click", () => {
        const remote = control("remote").value;
        doRun("正在获取…", async () => {
          await mutation({ kind: "fetch", remote });
          return refreshStatus();
        }, () => {});
      });
      control("switch").addEventListener("click", () => {
        const reference = control("local").value;
        form("检出分支", "检出", "<p data-target></p>", async () => {
          await run("正在检出…", () => mutation({ kind: "switch", reference }), () => {});
        }, body => { field(body, "target").textContent = control("local").options.find(item => item.value === reference)?.label ?? reference; });
      });
      control("add").addEventListener("click", () => form("添加远端", "添加",
        '<label>远端名称<ui-input data-name value="origin" aria-label="远端名称"></ui-input></label><label>远端地址<ui-input data-url aria-label="远端地址"></ui-input></label>',
        body => {
          const action = buildAddRemoteAction({ name: field(body, "name").value, url: field(body, "url").value });
          return run("正在添加…", () => mutation(action), () => {}).then(() => undefined);
        }));
      for (const [mode, label] of [["pull", "拉取"], ["push", "推送"]]) {
        control(mode).addEventListener("click", () => confirmTransfer(mode, label));
      }
    }
    const control = name => field(content, name);
    const { status, settings } = overview;
    const outcome = gitOutcome(status, working, settings.refreshMinutes);
    control("target").textContent = `${status.branch || "分离 HEAD"} → ${gitTarget(status)}`;
    control("target").title = overview.remotes.find(remote => remote.name === status.target?.remote)?.url ?? "";
    control("status").querySelector("i").className = outcome.icon;
    control("status").querySelector("i").dataset.tone = outcome.tone;
    control("status").querySelector("span").textContent = outcome.label;
    for (const key of ["changed", "ahead", "behind"]) control(key).textContent = status[key] ?? "—";
    control("checked").textContent = gitChecked(status);
    control("verified").textContent = status.verifiedAt && (status.phase === "failed" || status.remoteError)
      ? `上次核对远端 · ${new Date(status.verifiedAt * 1000).toLocaleString()}` : "";
    control("scheduled").textContent = settings.autoSync
      ? settings.scheduledBranch === status.branch
        ? `定时同步 · 每 ${settings.syncMinutes} 分钟`
        : `定时同步等候分支 · ${settings.scheduledBranch}`
      : "";
    control("action").textContent = outcome.action;
    const next = [];
    if (status.changed) next.push(button("核对待提交文件", () => openChanges(), "secondary"));
    if ((!status.target || !status.targetIdentity || status.phase === "confirmTarget") && status.branch) {
      next.push(button(status.phase === "confirmTarget" ? "重新配置同步目标" : "设置同步目标", () => openEdit(repo, from, "sync"), "secondary"));
    }
    if (status.phase === "missingBranch" && status.head && status.targetIdentity) {
      next.push(writeControl(button("发布分支…", () => confirmTransfer("publish", "发布分支"), "secondary")));
    }
    const nextKey = `${status.phase}:${status.changed}:${Boolean(status.target)}:${Boolean(status.targetIdentity)}`;
    if (control("next").dataset.phase !== nextKey) {
      control("next").dataset.phase = nextKey;
      control("next").replaceChildren(...next);
    }
    const local = overview.branches.filter(item => !item.remote && item.name !== status.branch);
    setOptions(control("local"), local.length ? local.map(item => [item.reference, item.name]) : [["", "没有其他本地分支"]]);
    const remotes = overview.remotes.map(item => [item.name, item.name]);
    setOptions(control("remote"), remotes.length ? remotes : [["", "未配置远端"]], control("remote").value || status.target?.remote);
    writeControl(control("switch"), !local.length);
    writeControl(control("fetch"), !remotes.length);
    for (const action of ["refresh", "sync", "add"]) writeControl(control(action));
    for (const mode of ["pull", "push"]) {
      writeControl(control(mode), !status.target || !status.targetIdentity || !status.head || !status.branch);
    }
    updateControls();
  }

  function confirmTransfer(mode, label) {
    const { branch, target, targetIdentity } = overview.status;
    if (!target || !targetIdentity) return;
    form(`确认${label}`, label, '<p data-target></p><p data-effect></p>',
      async () => {
        await run(`正在${label}…`, () => synchronize(mode, { branch, target, targetIdentity }), result => {
          if (result.phase === "dirty") openChanges();
        });
      }, body => {
        field(body, "target").textContent = `${branch} → ${target.remote}/${target.branch} · ${targetIdentity?.fetchUrl ?? "地址不可用"}`;
        field(body, "effect").textContent = mode === "pull" ? "工作区干净且仅落后时快进拉取。"
          : mode === "publish" ? "在远端创建这个分支并推送当前提交。"
          : "工作区干净且仅领先时推送现有提交。";
      });
  }

  function draw(force = false) {
    if (!overview) return;
    const current = view.value;
    if (!force && current === mountedView && current !== "sync") return;
    const revision = ++generation;
    const live = () => page.isConnected && revision === generation;
    if (current !== mountedView || current !== "sync") {
      cleanup?.();
      cleanup = undefined;
      content.replaceChildren();
    }
    if (current === "sync") drawSync();
    else if (current === "files") {
      const toolbar = node("div", "", "git-toolbar git-file-toolbar");
      toolbar.append(button("查看待提交改动", () => openChanges(), "secondary"));
      const browser = node("div");
      browser.innerHTML = files.render();
      content.append(toolbar, browser);
      cleanup = files.bindEvents({ project: repo, embedded: true, scope: browser, invoke: invokeFile,
        entryAction: (entry, directory) => {
          if (!entry.gitStatus || entry.directory) return;
          openChanges([...directory, entry.name].join("/"));
        } });
    } else {
      const toolbar = node("div", "", "git-toolbar git-history-toolbar");
      const tabs = node("ui-segmented-control");
      tabs.setAttribute("aria-label", "提交记录与工作区改动");
      tabs.dataset.currentChanges = "";
      tabs.options = [{ value: "log", label: "提交图" }, { value: "changes", label: "待提交改动" }];
      tabs.value = showChanges ? "changes" : "log";
      tabs.addEventListener("change", () => {
        showChanges = tabs.value === "changes";
        draw(true);
        content.querySelector("[data-current-changes]")?.focus();
      });
      toolbar.append(tabs);
      const body = node("div");
      content.append(toolbar, body);
      if (showChanges) drawChanges(body, live);
      else drawHistory(toolbar, body, live);
    }
    mountedView = current;
    updateControls();
  }

  function splitView(body, label) {
    const split = node("div", "", "git-split");
    const list = node("div", "", "git-split__list");
    const preview = node("div", label, "git-split__preview");
    split.append(list, preview);
    body.append(split);
    return { list, preview };
  }

  function diffs(preview, live) {
    let revision = 0;
    return async (request, title) => {
      const selected = ++revision;
      preview.textContent = "正在读取差异…";
      try {
        const diff = await read(request);
        if (!live() || selected !== revision) return;
        const text = node("pre", diff.text || "没有可显示的文本差异。", "git-diff");
        text.tabIndex = 0;
        preview.replaceChildren(node("h3", title), text);
        if (diff.truncated) preview.append(node("p", "差异较长，仅显示开头。", "git-path"));
      } catch (error) {
        if (live() && selected === revision) preview.textContent = String(error);
      }
    };
  }

  function drawHistory(toolbar, body, live) {
    const branches = node("ui-select");
    branches.setAttribute("aria-label", "筛选历史分支");
    const remote = node("ui-checkbox");
    remote.setAttribute("label", "其他远端分支");
    remote.checked = showRemote;
    const target = gitTarget(overview.status);
    const available = overview.branches.filter(item => (!item.remote && item.name !== overview.branch) || (item.remote && showRemote && item.name !== target));
    const rootLabel = overview.status.target ? "当前分支及上游" : "当前分支";
    toolbar.append(branches, remote, writeControl(button("刷新", () => doRun("正在检查…", refreshStatus, () => {}))));
    setOptions(branches, [["", rootLabel], ...available.map(item => [item.reference, item.name])], branchFilter);
    branchFilter = branches.value;
    branches.addEventListener("change", () => {
      branchFilter = branches.value;
      graphSelection = undefined;
      draw(true);
      content.querySelector('[aria-label="筛选历史分支"]')?.focus();
    });
    remote.addEventListener("change", () => {
      showRemote = remote.checked;
      draw(true);
      content.querySelector('ui-checkbox[label="其他远端分支"]')?.focus();
    });
    const { list, preview } = splitView(body, "选择提交以查看文件与差异。");
    list.parentElement.classList.add("git-split--history");
    list.classList.add("git-history-list");
    const viewport = node("div", "", "git-history-list__graph");
    const selected = node("div", "", "git-commit-detail");
    const patch = node("div");
    preview.replaceChildren(selected, patch);
    list.append(viewport);
    let commits = [];
    let selectionRevision = 0;
    let graph;
    const more = button("加载更多", () => void load());
    const showDiff = diffs(patch, live);
    async function selectCommit(commit) {
      graphSelection = commit.hash;
      const revision = ++selectionRevision;
      selected.replaceChildren(node("h3", commit.subject || "（无提交说明）"), node("p", commit.hash, "git-path"), node("p", "正在读取文件…", "git-path"));
      patch.replaceChildren();
      try {
        const entries = await read({ kind: "commitFiles", hash: commit.hash });
        if (!live() || revision !== selectionRevision) return;
        selected.lastElementChild.remove();
        const paths = node("div", "", "git-commit-detail__files");
        const showFile = (entry, row) => {
          for (const button of paths.querySelectorAll("button")) button.setAttribute("aria-pressed", String(button === row));
          void showDiff({ kind: "commitDiff", hash: commit.hash, path: entry?.path ?? null }, entry?.path || "完整差异");
        };
        const all = node("button", `变更文件 · ${entries.length} · 完整差异`, "git-row");
        all.type = "button";
        all.addEventListener("click", () => showFile(null, all));
        paths.append(all);
        for (const entry of entries) {
          const row = node("button", `${entry.status} · ${entry.path}`, "git-row");
          row.type = "button";
          row.addEventListener("click", () => showFile(entry, row));
          paths.append(row);
        }
        selected.append(paths);
        showFile(entries[0], paths.children[1] ?? all);
      } catch (error) {
        if (live() && revision === selectionRevision) selected.append(node("p", String(error), "git-feedback"));
      }
    }

    async function load() {
      more.disabled = true;
      if (!commits.length) viewport.textContent = "正在载入提交…";
      try {
        const batch = await read({ kind: "history", reference: branchFilter, offset: commits.length });
        if (!live()) return;
        const existing = new Set(commits.map(({ hash }) => hash));
        commits = [...commits, ...batch.filter(({ hash }) => !existing.has(hash))];
        if (!commits.length) {
          viewport.textContent = "此分支暂无提交。";
          return;
        }
        if (graph) graph.update({ commits, selectedHash: graphSelection });
        else {
          const selection = commits.find(commit => commit.hash === graphSelection) ?? commits[0];
          graph = createCommitGraph(viewport, { commits, selectedHash: selection.hash, onSelect: selectCommit });
          void selectCommit(selection);
        }
        if (batch.length === 40) list.append(more);
        else {
          if (more.contains(document.activeElement)) viewport.querySelector("[role=listbox]")?.focus();
          more.remove();
        }
      } catch (error) {
        if (live()) {
          if (graph) say(String(error));
          else viewport.textContent = String(error);
        }
      } finally {
        more.disabled = false;
      }
    }
    cleanup = () => graph?.destroy();
    void load();
  }

  function drawChanges(body, live) {
    const footer = node("div", "", "git-toolbar git-commit-actions");
    const noticeEl = node("p", "", "git-feedback");
    noticeEl.dataset.changesNotice = "";
    noticeEl.hidden = true;
    body.append(footer, noticeEl);
    const { list, preview } = splitView(body, "选择文件以核对差异。");
    const showDiff = diffs(preview, live);
    list.textContent = "正在读取改动…";
    void (async () => {
      try {
        const { changes, status, index } = await read({ kind: "changes" });
        if (!live()) return;
        const staged = changes.filter(item => ![" ", "?"].includes(item.index));
        const unstaged = changes.filter(item => item.worktree !== " ");
        const stageButtons = [];
        let commitButton;
        let commitSyncButton;
        const controller = createChangesStatusController({
          initialStatus: status,
          stagedCount: staged.length,
          index,
          onButtons(state) {
            if (commitButton) writeControl(commitButton, state.commitDisabled);
            if (commitSyncButton) writeControl(commitSyncButton, state.commitSyncDisabled);
            for (const stageButton of stageButtons) writeControl(stageButton, !state.canEdit);
            updateControls();
          },
          onNotice(text) {
            noticeEl.textContent = text;
            noticeEl.hidden = !text;
          },
          onModalUpdate(modal, modalState) {
            modal.scopeEl.textContent = modalState.scopeText;
            modal.saveEl.disabled = modalState.saveDisabled;
            if (modalState.noticeText) {
              modal.statusEl.textContent = modalState.noticeText;
              modal.showingNotice = true;
            } else if (modal.showingNotice) {
              modal.statusEl.textContent = "";
              modal.showingNotice = false;
            }
          },
        });
        footer.append(node("span", `已暂存 ${staged.length} · 工作区 ${unstaged.length}`, "git-path"));
        for (const [sync, label, variant] of [[false, "仅提交", "secondary"], [true, "提交并同步", "primary"]]) {
          const actionButton = button(label, () => {
            let dialogModal;
            form(label, label,
              '<p data-scope></p><label>提交说明<ui-textarea data-message aria-label="提交说明"></ui-textarea></label>',
              async dialog => {
                const message = field(dialog, "message").value.trim();
                if (!message) throw new Error("请输入提交说明。");
                const submission = activeChangesController?.getModalSubmission(dialogModal);
                if (!submission) throw new Error("当前分支或同步目标已改变，请重新打开确认框核对。");
                await run("正在提交…", () => mutation({
                  kind: "commitReviewed",
                  message,
                  expectedBranch: submission.expectedBranch,
                  expectedHead: submission.expectedHead,
                  expectedIndex: submission.expectedIndex ?? index,
                  sync,
                  expected: submission.expected,
                }), () => {});
              }, (dialog, modalStatus, footerEl) => {
                dialogModal = {
                  sync,
                  scopeEl: field(dialog, "scope"),
                  statusEl: modalStatus,
                  saveEl: field(footerEl, "save"),
                  isConnected: () => dialog.isConnected,
                  showingNotice: false,
                };
                activeCommitModal = dialogModal;
                controller.openModal(dialogModal);
                return {
                  close: () => {
                    if (activeCommitModal === dialogModal) activeCommitModal = undefined;
                    activeChangesController?.closeModal(dialogModal);
                    controller.closeModal(dialogModal);
                  },
                  refresh: () => {
                    if (!dialog.isConnected) return;
                    if (activeChangesController) activeChangesController.refreshModal(dialogModal, { preserveStatus: true });
                    else controller.refreshModal(dialogModal, { preserveStatus: true });
                  },
                };
              });
          }, variant);
          if (sync) commitSyncButton = actionButton;
          else commitButton = actionButton;
          footer.append(writeControl(actionButton, true));
        }
        list.replaceChildren();
        let restore;
        for (const [heading, entries, isStaged] of [["已暂存", staged, true], ["工作区改动", unstaged, false]]) {
          list.append(node("h3", `${heading} · ${entries.length}`));
          for (const entry of entries) {
            const line = node("div", "", "git-change");
            const row = node("button", entry.path, "git-row");
            row.type = "button";
            row.title = entry.path;
            row.setAttribute("aria-pressed", "false");
            row.prepend(node("span", isStaged ? entry.index : entry.worktree, "git-change__code"));
            const choose = () => {
              for (const item of list.querySelectorAll(".git-row")) item.setAttribute("aria-pressed", String(item === row));
              selectedPath = entry.path;
              void showDiff({ kind: "diff", path: entry.path, staged: isStaged }, `${heading} · ${entry.path}`);
            };
            row.addEventListener("click", choose);
            if (entry.path === selectedPath) restore = { row, choose };
            const label = isStaged ? "取消暂存" : "暂存";
            const stage = writeControl(button(label, () => {
              selectedPath = entry.path;
              doRun(`正在${label}…`, () => mutation({ kind: isStaged ? "unstage" : "stage", path: entry.path }), () => {});
            }), true);
            stage.setAttribute("title", `${label} ${entry.path}`);
            stageButtons.push(stage);
            line.append(row, stage);
            list.append(line);
          }
        }
        if (restore) restore.choose();
        if (!changes.length) preview.textContent = "工作区干净。";
        activeChangesController = controller;
        controller.apply(status);
        if (activeCommitModal?.isConnected?.()) {
          controller.adoptModal(activeCommitModal);
        }
        syncChangesStatus = nextStatus => {
          if (live()) controller.apply(nextStatus);
        };
        cleanup = () => {
          syncChangesStatus = undefined;
          if (activeChangesController === controller) activeChangesController = undefined;
          controller.dispose();
        };
      } catch (error) {
        if (live()) list.textContent = String(error);
      }
    })();
  }

  if (core()) {
    say("正在读取仓库…");
    void refresh().then(() => { if (overview && feedback.textContent === "正在读取仓库…") say(""); });
    void window.__TAURI__.event.listen(gitProjectsChanged, () => {
      if (!working) void refresh();
    }).then(unlisten => {
      if (page.isConnected) stop = unlisten;
      else unlisten();
    }).catch(error => say(String(error)));
  } else say("请在桌面应用中打开 Git 仓库。");
  return () => { generation++; cleanup?.(); stop?.(); };
}
