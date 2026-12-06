import { openModal } from "../components/modal.js";
import { navigate } from "../core/router.js";
import * as files from "./file-browser.js";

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
  openModal({
    title, size: "sm",
    body: '<div class="git-form">' + body + '<p class="git-feedback" role="status"></p></div>',
    footer: '<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-save variant="primary"><span data-save-label></span></ui-button>',
    onOpen({ bodyEl, footerEl, close }) {
      const save = field(footerEl, "save");
      const status = bodyEl.querySelector("[role=status]");
      field(save, "save-label").textContent = label;
      field(footerEl, "cancel").addEventListener("click", close);
      setup?.(bodyEl, status);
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
        }
      });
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

export function bindEvents() {
  const page = document.querySelector(".git-projects");
  const list = field(page, "repositories");
  const search = field(page, "search");
  const status = page.querySelector("[role=status]");
  const add = document.getElementById("add-git-project");
  let repos = [];
  function draw() {
    const query = search.value.trim().toLowerCase();
    const cards = repos.filter(repo => [repo.name, repo.localPath].some(value => value.toLowerCase().includes(query))).map(repo => {
      const card = node("ui-panel", "", "project-card");
      const body = node("div", "", "project-card__body");
      const title = node("h3", repo.name, "git-card-title");
      const icon = node("i", "", "ri-git-repository-line");
      icon.setAttribute("aria-hidden", "true");
      title.prepend(icon);
      const path = node("p", repo.localPath, "git-path");
      const actions = node("div", "", "git-toolbar");
      actions.append(button("打开仓库", () => navigate("git-repository", { repo }), "primary"),
        button("移除", () => form("移除「" + repo.name + "」？", "移除",
          "<p>从列表移除仓库，保留本地文件和提交历史。</p>", async () => {
            await invoke("manage_git_project", { id: repo.id, action: { kind: "remove" } });
            await refresh();
          })));
      body.append(title, path, actions);
      card.append(body);
      return card;
    });
    list.replaceChildren(...cards);
    if (!cards.length) list.append(node("p", repos.length ? "没有匹配的仓库。" : "暂无 Git 仓库。", "git-path"));
  }
  async function refresh() {
    status.textContent = "正在读取仓库…";
    try {
      repos = await invoke("list_git_projects");
      draw();
      status.textContent = "";
    } catch (error) {
      status.textContent = String(error);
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
    const mode = field(body, "mode").value;
    const name = field(body, "name").value.trim();
    const directory = field(body, "directory").value;
    const url = field(body, "url").value.trim();
    if (!directory) throw new Error("请选择本地目录。");
    if (mode === "clone" && (!name || !url)) throw new Error("请填写文件夹名称和远端地址。");
    const repo = await invoke("add_git_project", { mode, name, directory, url: url || null });
    await refresh();
    return () => { if (page.isConnected) navigate("git-repository", { repo }); };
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
}

export function renderRepository() {
  return `<section class="git-workspace">
    <div class="git-toolbar git-workspace__toolbar">
      <ui-button data-back variant="ghost" size="sm"><i slot="icon" class="ri-arrow-left-line" aria-hidden="true"></i>返回</ui-button>
      <label>远端<ui-select data-remote aria-label="选择远端" disabled></ui-select></label>
      <label>浏览分支<ui-select data-branch aria-label="浏览分支" disabled></ui-select></label>
      <ui-checkbox data-show-remote label="显示远端分支"></ui-checkbox>
      <ui-button data-switch variant="ghost" size="sm" disabled>检出分支</ui-button>
      <div class="git-toolbar git-workspace__actions">
        <ui-button data-add-remote variant="ghost" size="sm" disabled>添加远端</ui-button>
        <ui-button data-fetch variant="ghost" size="sm" disabled>获取</ui-button>
        <ui-button data-pull size="sm" disabled><i slot="icon" class="ri-download-line" aria-hidden="true"></i>拉取</ui-button>
        <ui-button data-push variant="primary" size="sm" disabled><i slot="icon" class="ri-upload-line" aria-hidden="true"></i>推送</ui-button>
      </div>
    </div>
    <p class="git-path" data-location></p>
    <div class="git-toolbar">
      <ui-segmented-control data-view value="history" aria-label="仓库内容"></ui-segmented-control>
      <ui-button data-refresh variant="ghost" size="sm"><i slot="icon" class="ri-refresh-line" aria-hidden="true"></i>刷新</ui-button>
    </div>
    <p class="git-feedback" role="status"></p>
    <div data-content></div>
  </section>`;
}

function setOptions(select, options) {
  const previous = select.value;
  select.options = options.map(([value, label]) => ({ value, label, selected: value === previous }));
  select.disabled = options.length <= 1;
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

export function bindRepository({ repo }) {
  const page = document.querySelector(".git-workspace");
  const get = name => field(page, name);
  const content = get("content");
  const remote = get("remote");
  const branch = get("branch");
  const view = get("view");
  const status = page.querySelector("[role=status]");
  const read = request => invoke("read_git_project", { id: repo.id, request });
  let overview;
  let working = false;
  let revision = 0;
  let disposeFiles;
  view.options = [
    { value: "history", label: "提交记录" },
    { value: "changes", label: "变更" },
    { value: "files", label: "本地文件" },
  ];

  function updateControls() {
    const selected = overview?.branches.find(item => item.reference === branch.value);
    get("add-remote").disabled = working || !overview;
    get("fetch").disabled = working || !overview || !remote.value;
    get("pull").disabled = working || !remote.value || !overview?.branch;
    get("push").disabled = get("pull").disabled || !overview?.branches.some(item => item.reference === "refs/heads/" + overview.branch);
    get("switch").disabled = working || !selected || selected.remote;
    get("refresh").disabled = working || !core();
    content.inert = working;
  }

  function updateBranches() {
    const current = overview.branch ? "当前分支 · " + overview.branch : "当前提交 · 分离 HEAD";
    const branches = overview.branches.filter(item => item.remote
      ? get("show-remote").checked && item.name.startsWith(remote.value + "/")
      : item.name !== overview.branch);
    setOptions(branch, [["", current], ...branches.map(item => [item.reference, item.name])]);
    const address = overview.remotes.find(item => item.name === remote.value)?.url;
    get("location").textContent = [repo.localPath, current, address].filter(Boolean).join(" · ");
    updateControls();
  }

  async function refresh(message = "") {
    if (!page.isConnected) return;
    working = true;
    updateControls();
    status.textContent = message || "正在读取仓库…";
    try {
      overview = await read({ kind: "overview" });
      if (!page.isConnected) return;
      const remotes = overview.remotes.map(item => [item.name, item.name]);
      setOptions(remote, remotes.length ? remotes : [["", "未配置远端"]]);
      updateBranches();
      await drawView();
      status.textContent = message;
    } catch (error) {
      overview = undefined;
      status.textContent = String(error);
    } finally {
      working = false;
      updateControls();
    }
  }

  async function mutate(action, label) {
    if (working || !overview) throw new Error("请等待当前操作完成。");
    working = true;
    updateControls();
    status.textContent = "正在" + label + "…";
    let message = label + "完成。";
    try {
      await invoke("manage_git_project", { id: repo.id, action });
      if (action.kind === "switch") branch.value = "";
    } catch (error) {
      message = String(error);
      throw error;
    } finally {
      await refresh(message);
      working = false;
      updateControls();
    }
  }

  function resetFiles() {
    disposeFiles?.();
    disposeFiles = undefined;
  }

  async function drawView() {
    const token = ++revision;
    const live = () => page.isConnected && token === revision;
    if (view.value === "files" && disposeFiles) return;
    resetFiles();
    if (view.value === "files") {
      content.innerHTML = files.render();
      disposeFiles = files.bindEvents({ project: repo, embedded: true, scope: content, invoke: invokeFile });
      return;
    }

    const split = node("div", "", "git-split");
    const list = node("div", "正在读取…", "git-split__list");
    const preview = node("div", "请选择一项查看差异。", "git-split__preview");
    split.append(list, preview);
    content.replaceChildren(split);
    let diffRevision = 0;
    function diffRow(title, request) {
      const row = node("button", title, "git-row");
      row.type = "button";
      row.setAttribute("aria-pressed", "false");
      row.addEventListener("click", async () => {
        const requestId = ++diffRevision;
        const current = () => live() && requestId === diffRevision;
        for (const item of list.querySelectorAll(".git-row")) item.setAttribute("aria-pressed", String(item === row));
        preview.textContent = "正在读取差异…";
        try {
          const result = await read(request);
          if (!current()) return;
          const diff = node("pre", result.text || "没有可显示的文本差异。", "git-diff");
          diff.tabIndex = 0;
          preview.replaceChildren(diff);
          if (result.truncated) preview.append(node("p", "差异较长，仅显示开头。", "git-path"));
        } catch (error) {
          if (current()) preview.textContent = String(error);
        }
      });
      return row;
    }
    try {
      if (view.value === "history") {
        const reference = branch.value;
        let offset = 0;
        const more = button("加载更多", loadHistory);
        async function loadHistory() {
          more.disabled = true;
          try {
            const commits = await read({ kind: "history", reference, offset });
            if (!live()) return;
            if (!offset) list.replaceChildren();
            more.remove();
            for (const commit of commits) {
              const row = diffRow(commit.subject || "（无提交说明）", { kind: "commitDiff", hash: commit.hash });
              row.append(node("small", [commit.hash.slice(0, 8), commit.author, new Date(commit.date).toLocaleString()].join(" · ")));
              list.append(row);
            }
            if (!offset && !commits.length) list.textContent = "此分支暂无提交。";
            offset += commits.length;
            if (commits.length === 40) list.append(more);
          } catch (error) {
            if (!live()) return;
            if (offset) status.textContent = String(error);
            else list.textContent = String(error);
          } finally {
            more.disabled = false;
          }
        }
        await loadHistory();
      } else {
        const changes = await read({ kind: "changes" });
        if (!live()) return;
        const staged = changes.filter(item => ![" ", "?"].includes(item.index));
        const unstaged = changes.filter(item => item.worktree !== " ");
        const commit = button("提交暂存内容", () => form("提交变更", "提交",
          '<label>提交说明<ui-input data-message></ui-input></label>', body =>
            mutate({ kind: "commit", message: field(body, "message").value }, "提交")), "primary");
        commit.disabled = !staged.length;
        list.replaceChildren(commit);
        for (const [label, items, isStaged] of [["已暂存", staged, true], ["工作区变更", unstaged, false]]) {
          list.append(node("h3", label + " · " + items.length));
          for (const item of items) {
            const line = node("div", "", "git-change");
            const row = diffRow(item.path, { kind: "diff", path: item.path, staged: isStaged });
            row.title = item.path;
            row.prepend(node("span", isStaged ? item.index : item.worktree, "git-change__code"));
            const label = isStaged ? "取消暂存" : "暂存";
            line.append(row, button(label, () => {
              void mutate({ kind: isStaged ? "unstage" : "stage", path: item.path }, label).catch(error => {
                status.textContent = String(error);
              });
            }));
            list.append(line);
          }
        }
        if (!changes.length) preview.textContent = "工作区干净。";
      }
    } catch (error) {
      if (live()) list.textContent = String(error);
    }
  }

  function run(action, label) {
    void mutate(action, label).catch(error => { status.textContent = String(error); });
  }
  get("back").addEventListener("click", () => navigate("git-projects"));
  get("refresh").addEventListener("click", () => { resetFiles(); void refresh(); });
  view.addEventListener("change", () => { if (overview) void drawView(); });
  branch.addEventListener("change", () => {
    updateControls();
    if (view.value === "history") void drawView();
  });
  for (const control of [remote, get("show-remote")]) {
    control.addEventListener("change", () => {
      if (!overview) return;
      updateBranches();
      if (view.value === "history") void drawView();
    });
  }
  get("switch").addEventListener("click", () => {
    resetFiles();
    run({ kind: "switch", reference: branch.value }, "检出分支");
  });
  get("fetch").addEventListener("click", () => run({ kind: "fetch", remote: remote.value }, "获取"));
  for (const [kind, label] of [["pull", "拉取"], ["push", "推送"]]) {
    get(kind).addEventListener("click", () => {
      const action = { kind, remote: remote.value, branch: overview.branch };
      form("确认" + label, label, '<p data-target></p><p>' +
        (kind === "pull" ? "仅快进更新。分支有分叉时会停止。" : "推送当前分支已提交的内容。") + "</p>", () => {
        if (kind === "pull") resetFiles();
        return mutate(action, label);
      }, body => {
        field(body, "target").textContent = label + "当前分支 " + action.branch + " · 远端 " + action.remote;
      });
    });
  }
  get("add-remote").addEventListener("click", () => form("添加远端", "添加",
    '<label>远端名称<ui-input data-name value="origin"></ui-input></label><label>远端地址<ui-input data-url></ui-input></label>', async body => {
      const name = field(body, "name").value.trim();
      const url = field(body, "url").value.trim();
      await mutate({ kind: "addRemote", name, url }, "添加远端");
      remote.value = name;
      if (overview) updateBranches();
    }));
  if (core()) void refresh();
  else status.textContent = "请在桌面应用中打开 Git 仓库。";
  return () => { revision++; resetFiles(); };
}
