/**
 * GitChangesPanel — 待提交文件整理 ＋ 差异/全文预览 ＋ 底部固定内联提交区。
 * - 隐藏「暂存区」术语：勾选框直接映射 manage_git_project 的 stage / unstage；
 * - 支持按文件夹分组、三态全选、方向键导航与空格勾选；
 * - 保留 f7e818f 全量提交快照核对（expectedBranch/expectedHead/expectedIndex/expected）、
 *   后台刷新漂移禁用、草稿保留与 targetBlocked 时保留「仅提交」能力。
 */

import { UiContextMenu } from "my-tauri-ui-kit";
import { renderFullFilePreview, renderUnifiedDiff } from "./git-diff-view.js";
import { createInlineCommitController, gitFileKind } from "./git-status.js";

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== "") node.textContent = text;
  return node;
}

function iconEl(name) {
  const i = document.createElement("i");
  i.className = name;
  i.setAttribute("aria-hidden", "true");
  return i;
}

function splitDirAndName(filePath) {
  const normalized = String(filePath || "").replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: normalized };
  return { dir: normalized.slice(0, idx), name: normalized.slice(idx + 1) };
}

/** 归一化改动条目，区分已勾选（staged）与工作区新改动（unstaged）。 */
export function normalizeChangeEntries(changes = []) {
  return changes.map((item) => {
    const isStaged = ![" ", "?"].includes(item.index);
    const hasUnstaged = item.worktree !== " ";
    const code = isStaged ? item.index : item.worktree;
    const { dir, name } = splitDirAndName(item.path);
    return {
      path: item.path,
      dir,
      name,
      index: item.index,
      worktree: item.worktree,
      isStaged,
      hasUnstaged,
      partiallyStaged: isStaged && hasUnstaged,
      kindInfo: gitFileKind(code),
    };
  });
}

export function mountGitChangesPanel(container, {
  repo,
  read,
  mutation,
  invokeFile,
  run,
  isWorking,
  getSelectedPath,
  setSelectedPath,
  getDraft,
  setDraft,
  getGroupByFolder,
  setGroupByFolder,
  onSyncStatusReady,
  onReloadRequest,
  say,
} = {}) {
  let alive = true;
  let controller = null;
  let entries = [];
  let diffMode = "diff";
  let diffRevision = 0;
  let submitting = false;

  const split = el("div", "gs-split");
  const listPane = el("div", "gs-split__list");
  const diffPane = el("div", "gs-diff");
  split.append(listPane, diffPane);
  container.replaceChildren(split);

  // ---------- 左侧列表头 ----------
  const listBar = el("div", "gs-split__bar");
  const selectAllBox = document.createElement("ui-checkbox");
  selectAllBox.setAttribute("aria-label", "全选或取消全选待提交文件");
  const countLabel = el("span", "gs-split__count", "正在读取改动…");
  const grow = el("span", "gs-grow");
  const groupBtn = document.createElement("ui-icon-button");
  groupBtn.title = "按文件夹分组";
  groupBtn.setAttribute("aria-label", "按文件夹分组");
  groupBtn.innerHTML = '<i class="ri-node-tree" aria-hidden="true"></i>';
  const moreBtn = document.createElement("ui-icon-button");
  moreBtn.title = "更多操作";
  moreBtn.setAttribute("aria-label", "更多文件操作");
  moreBtn.innerHTML = '<i class="ri-more-2-line" aria-hidden="true"></i>';
  listBar.append(selectAllBox, countLabel, grow, groupBtn, moreBtn);

  // ---------- 左侧文件滚动列表 ----------
  const filesList = el("div", "gs-files");
  filesList.setAttribute("role", "listbox");
  filesList.setAttribute("aria-label", "待提交文件列表");
  filesList.tabIndex = 0;

  // ---------- 底部固定内联提交区 ----------
  const commitBox = el("div", "gs-commit");
  const driftBanner = el("div", "gs-commit__banner");
  driftBanner.setAttribute("role", "alert");
  driftBanner.hidden = true;
  const driftText = el("span", "gs-commit__banner-text");
  const recheckBtn = document.createElement("ui-button");
  recheckBtn.setAttribute("size", "sm");
  recheckBtn.setAttribute("variant", "ghost");
  recheckBtn.textContent = "重新核对";
  driftBanner.append(iconEl("ri-error-warning-line"), driftText, recheckBtn);

  const msgArea = document.createElement("ui-textarea");
  msgArea.className = "gs-commit__textarea";
  msgArea.setAttribute("placeholder", "填写本次提交说明（Ctrl+Enter 快速提交）");
  msgArea.setAttribute("aria-label", "提交说明");
  msgArea.setAttribute("rows", "2");
  msgArea.value = getDraft?.() ?? "";

  const commitRow = el("div", "gs-commit__row");
  const scopeEl = el("p", "gs-commit__scope");
  scopeEl.setAttribute("aria-live", "polite");
  const commitSplit = document.createElement("ui-split-button");
  commitSplit.setAttribute("variant", "primary");
  commitSplit.setAttribute("size", "sm");
  commitSplit.setAttribute("menu-label", "更多提交方式");
  commitSplit.innerHTML = '<i slot="icon" class="ri-upload-cloud-2-line" data-commit-icon aria-hidden="true"></i><span data-commit-label>提交并同步</span>';
  commitSplit.items = [
    { value: "commit-only", label: "仅提交（暂不同步）", icon: "ri-git-commit-line" },
  ];
  commitRow.append(scopeEl, commitSplit);
  commitBox.append(driftBanner, msgArea, commitRow);

  listPane.append(listBar, filesList, commitBox);

  // ---------- 右侧差异预览 ----------
  const diffBar = el("div", "gs-split__bar gs-diff__bar");
  const diffKindEl = el("span", "gs-kind");
  diffKindEl.hidden = true;
  const diffPathEl = el("b", "gs-ellipsis gs-diff__path", "选择文件查看改动");
  const diffGrow = el("span", "gs-grow");
  const diffModeControl = document.createElement("ui-segmented-control");
  diffModeControl.setAttribute("size", "sm");
  diffModeControl.setAttribute("aria-label", "预览模式");
  diffModeControl.options = [
    { value: "diff", label: "改动片段" },
    { value: "full", label: "全文" },
  ];
  diffModeControl.value = diffMode;
  const revealBtn = document.createElement("ui-icon-button");
  revealBtn.title = "在资源管理器中显示";
  revealBtn.setAttribute("aria-label", "在资源管理器中显示");
  revealBtn.innerHTML = '<i class="ri-folder-open-line" aria-hidden="true"></i>';
  revealBtn.disabled = true;
  diffBar.append(diffKindEl, diffPathEl, diffGrow, diffModeControl, revealBtn);

  const diffBody = el("div", "gs-diff__body");
  diffPane.append(diffBar, diffBody);

  // ---------- 辅助函数 ----------
  function currentEntry() {
    const selected = getSelectedPath?.();
    return entries.find((item) => item.path === selected) ?? entries[0] ?? null;
  }

  function updateGroupButton() {
    const grouped = getGroupByFolder?.() !== false;
    groupBtn.classList.toggle("is-active", grouped);
    groupBtn.title = grouped ? "已按文件夹分组（点击切换平铺）" : "当前平铺显示（点击按文件夹分组）";
    groupBtn.querySelector("button")?.setAttribute("aria-pressed", String(grouped));
  }

  function syncCommitUI(state) {
    if (!alive || !state) return;
    scopeEl.textContent = state.scopeText;

    const busy = Boolean(isWorking?.()) || submitting;
    const showNotice = Boolean(state.notice);
    driftBanner.hidden = !showNotice;
    driftText.textContent = state.notice || "";
    recheckBtn.hidden = !state.drifted;
    recheckBtn.disabled = busy;

    // 当目标被阻断或同步目标漂移但「仅提交」仍合法时，主按钮切为「仅提交」并禁用菜单中的「提交并同步」
    const syncBlockedOnly = !state.commitDisabled && state.commitSyncDisabled;
    const commitLabel = commitSplit.querySelector("[data-commit-label]");
    const commitIcon = commitSplit.querySelector("[data-commit-icon]");
    if (syncBlockedOnly) {
      commitSplit.setAttribute("variant", "secondary");
      if (commitLabel) commitLabel.textContent = "仅提交";
      if (commitIcon) commitIcon.className = "ri-git-commit-line";
      commitSplit.dataset.primaryMode = "commit-only";
      commitSplit.items = [
        {
          value: "commit-sync",
          label: state.syncDrifted ? "提交并同步（目标已变化，请先重新核对）" : "提交并同步（目标未核验）",
          icon: "ri-upload-cloud-2-line",
          disabled: true,
        },
      ];
      commitSplit.disabled = busy || state.commitDisabled;
    } else {
      commitSplit.setAttribute("variant", "primary");
      if (commitLabel) commitLabel.textContent = "提交并同步";
      if (commitIcon) commitIcon.className = "ri-upload-cloud-2-line";
      commitSplit.dataset.primaryMode = "commit-sync";
      commitSplit.items = [
        {
          value: "commit-only",
          label: "仅提交（暂不同步）",
          icon: "ri-git-commit-line",
          disabled: busy || state.commitDisabled,
        },
      ];
      commitSplit.disabled = busy || state.commitSyncDisabled;
    }

    const canStage = state.canEdit && !busy;
    selectAllBox.disabled = !canStage || !entries.length;
    for (const cb of filesList.querySelectorAll("ui-checkbox[data-file-check]")) {
      cb.disabled = !canStage;
    }
    for (const btn of filesList.querySelectorAll("[data-stage-latest]")) {
      btn.disabled = !canStage;
    }
  }

  async function loadPreview(entry) {
    const rev = ++diffRevision;
    if (!entry) {
      diffKindEl.hidden = true;
      diffPathEl.textContent = entries.length ? "选择文件查看改动" : "工作区干净";
      diffPathEl.title = "";
      revealBtn.disabled = true;
      diffBody.replaceChildren(el("p", "gs-diff__empty", entries.length ? "点击左侧任意文件查看改动详情。" : "当前没有待提交的文件改动。"));
      return;
    }
    diffKindEl.hidden = false;
    diffKindEl.className = `gs-kind gs-kind--${entry.kindInfo.kind}`;
    diffKindEl.textContent = entry.kindInfo.label;
    diffPathEl.textContent = entry.path;
    diffPathEl.title = entry.path;
    revealBtn.disabled = false;
    diffBody.replaceChildren(el("p", "gs-diff__empty", "正在读取内容…"));

    try {
      if (diffMode === "full") {
        if (entry.kindInfo.kind === "del") {
          diffBody.replaceChildren(el("p", "gs-diff__empty", "该文件已被删除，请切换回「改动片段」查看删除的内容。"));
          return;
        }
        const preview = await invokeFile("preview_sync_project_file", {
          id: repo.id,
          path: entry.path.split("/").filter(Boolean),
        });
        if (!alive || rev !== diffRevision) return;
        diffBody.replaceChildren(renderFullFilePreview(preview, entry.name));
      } else {
        const diff = await read({ kind: "diff", path: entry.path, staged: entry.isStaged });
        if (!alive || rev !== diffRevision) return;
        diffBody.replaceChildren(renderUnifiedDiff(diff?.text, { truncated: Boolean(diff?.truncated) }));
      }
    } catch (error) {
      if (alive && rev === diffRevision) {
        diffBody.replaceChildren(el("p", "gs-diff__empty", String(error)));
      }
    }
  }

  function renderFileList() {
    const grouped = getGroupByFolder?.() !== false;
    updateGroupButton();

    const stagedCount = entries.filter((item) => item.isStaged).length;
    const total = entries.length;
    countLabel.innerHTML = total
      ? `本次提交 <b>${stagedCount}</b> / ${total} 个文件`
      : "没有待提交改动";
    selectAllBox.checked = total > 0 && stagedCount === total;
    queueMicrotask(() => {
      const input = selectAllBox.querySelector("input");
      if (input) input.indeterminate = stagedCount > 0 && stagedCount < total;
    });

    if (!total) {
      const empty = document.createElement("ui-empty-state");
      empty.setAttribute("size", "sm");
      empty.setAttribute("icon", "ri-checkbox-circle-line");
      empty.setAttribute("heading", "工作区干净");
      empty.setAttribute("desc", "所有文件均已提交，没有待整理的改动。");
      filesList.replaceChildren(empty);
      void loadPreview(null);
      return;
    }

    const active = currentEntry();
    if (active) setSelectedPath?.(active.path);

    const fragment = document.createDocumentFragment();
    const appendRow = (entry) => {
      const row = el("div", "gs-file");
      row.dataset.filePath = entry.path;
      row.setAttribute("role", "option");
      const isSelected = active?.path === entry.path;
      row.setAttribute("aria-selected", String(isSelected));
      if (isSelected) row.classList.add("is-selected");
      if (!entry.isStaged) row.classList.add("is-off");

      const check = document.createElement("ui-checkbox");
      check.dataset.fileCheck = entry.path;
      check.checked = entry.isStaged;
      check.setAttribute("aria-label", `${entry.isStaged ? "取消纳入" : "纳入本次提交"} ${entry.path}`);
      check.addEventListener("click", (e) => e.stopPropagation());
      check.addEventListener("change", (e) => {
        e.stopPropagation();
        void toggleSingleFile(entry, check.checked);
      });

      const kind = el("span", `gs-kind gs-kind--${entry.kindInfo.kind}`, entry.kindInfo.label);
      const nameWrap = el("span", "gs-file__name");
      const nameTitle = el("b", "", grouped ? entry.name : entry.path);
      nameTitle.title = entry.path;
      nameWrap.append(nameTitle);
      if (!entry.isStaged) {
        nameWrap.append(el("span", "", "未勾选 · 留在本地，不进入本次提交"));
      } else if (entry.partiallyStaged) {
        nameWrap.append(el("span", "", "已勾选部分改动 · 工作区仍有新修改"));
      } else if (!grouped && entry.dir) {
        nameWrap.append(el("span", "", entry.dir));
      }

      row.append(check, kind, nameWrap);
      if (entry.partiallyStaged) {
        const updateBtn = document.createElement("ui-icon-button");
        updateBtn.dataset.stageLatest = entry.path;
        updateBtn.title = "纳入工作区最新改动";
        updateBtn.setAttribute("aria-label", `将 ${entry.name} 的最新改动纳入本次提交`);
        updateBtn.innerHTML = '<i class="ri-add-circle-line" aria-hidden="true"></i>';
        updateBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          void toggleSingleFile(entry, true);
        });
        row.append(updateBtn);
      }

      row.addEventListener("click", () => selectRow(entry));
      fragment.append(row);
    };

    if (grouped) {
      const byDir = new Map();
      for (const entry of entries) {
        const key = entry.dir || ".";
        if (!byDir.has(key)) byDir.set(key, []);
        byDir.get(key).push(entry);
      }
      const sortedDirs = [...byDir.keys()].sort((a, b) => (a === "." ? -1 : b === "." ? 1 : a.localeCompare(b)));
      for (const dir of sortedDirs) {
        const heading = el("div", "gs-group");
        heading.append(iconEl("ri-folder-3-line"), el("span", "gs-ellipsis", dir === "." ? "仓库根目录" : dir));
        heading.title = dir === "." ? "仓库根目录" : dir;
        fragment.append(heading);
        for (const entry of byDir.get(dir)) appendRow(entry);
      }
    } else {
      for (const entry of entries) appendRow(entry);
    }

    filesList.replaceChildren(fragment);
    if (active) void loadPreview(active);
  }

  function selectRow(entry) {
    setSelectedPath?.(entry.path);
    for (const row of filesList.querySelectorAll(".gs-file")) {
      const selected = row.dataset.filePath === entry.path;
      row.classList.toggle("is-selected", selected);
      row.setAttribute("aria-selected", String(selected));
    }
    void loadPreview(entry);
  }

  async function toggleSingleFile(entry, nextChecked) {
    setSelectedPath?.(entry.path);
    const kind = nextChecked ? "stage" : "unstage";
    const label = nextChecked ? "正在纳入提交…" : "正在移出本次提交…";
    try {
      await run(label, () => mutation({ kind, path: entry.path }), () => {});
    } catch {
      // run() 已播报错误，重新同步勾选框状态
      if (alive) renderFileList();
    }
  }

  async function toggleAllFiles(stageAll) {
    const targets = stageAll
      ? entries.filter((entry) => !entry.isStaged || entry.partiallyStaged)
      : entries.filter((entry) => entry.isStaged);
    if (!targets.length) return;
    const kind = stageAll ? "stage" : "unstage";
    const label = stageAll ? "正在勾选全部文件…" : "正在取消勾选全部文件…";
    try {
      await run(label, async () => {
        for (const item of targets) {
          await mutation({ kind, path: item.path });
        }
      }, () => {});
    } catch {
      if (alive) renderFileList();
    }
  }

  async function submitCommit(sync) {
    if (submitting || !controller) return;
    const message = String(msgArea.value ?? "").trim();
    if (!message) {
      say?.("请输入提交说明。");
      msgArea.querySelector("textarea")?.focus();
      return;
    }
    const submission = controller.getSubmission(sync);
    if (!submission) {
      say?.("同步目标或待提交文件已变化，请先点击「重新核对」。");
      return;
    }
    submitting = true;
    syncCommitUI(controller.getState());
    try {
      await run(sync ? "正在提交并同步…" : "正在提交…", () => mutation({
        kind: "commitReviewed",
        message,
        expectedBranch: submission.expectedBranch,
        expectedHead: submission.expectedHead,
        expectedIndex: submission.expectedIndex,
        sync,
        expected: submission.expected,
      }), () => {
        // 仅在提交真正成功后清空草稿；失败时草稿完整保留！
        setDraft?.("");
        if (alive) msgArea.value = "";
      });
    } catch {
      // 提交失败时保留草稿并维持漂移/状态校验
    } finally {
      submitting = false;
      if (alive && controller) syncCommitUI(controller.getState());
    }
  }

  // ---------- 绑定交互 ----------
  msgArea.addEventListener("input", () => {
    setDraft?.(msgArea.value);
  });
  msgArea.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      const sync = commitSplit.dataset.primaryMode !== "commit-only";
      void submitCommit(sync);
    }
  });

  commitSplit.addEventListener("activate", () => {
    const sync = commitSplit.dataset.primaryMode !== "commit-only";
    void submitCommit(sync);
  });
  commitSplit.addEventListener("select", ({ detail }) => {
    if (detail.value === "commit-only") void submitCommit(false);
    else if (detail.value === "commit-sync") void submitCommit(true);
  });

  recheckBtn.addEventListener("click", () => {
    onReloadRequest?.();
  });

  selectAllBox.addEventListener("change", () => {
    void toggleAllFiles(selectAllBox.checked);
  });

  groupBtn.addEventListener("click", () => {
    setGroupByFolder?.(!(getGroupByFolder?.() !== false));
    renderFileList();
  });

  moreBtn.addEventListener("click", () => {
    const active = currentEntry();
    const trigger = moreBtn.querySelector("button") || moreBtn;
    const canEdit = Boolean(controller?.getState()?.canEdit) && !isWorking?.();
    UiContextMenu.open({
      anchor: trigger,
      placement: "auto",
      keyboardNavigation: true,
      items: [
        {
          label: "全部勾选",
          icon: "ri-checkbox-multiple-line",
          disabled: !canEdit || !entries.length,
          onClick: () => void toggleAllFiles(true),
        },
        {
          label: "全部取消勾选",
          icon: "ri-checkbox-blank-line",
          disabled: !canEdit || !entries.some((item) => item.isStaged),
          onClick: () => void toggleAllFiles(false),
        },
        { divider: true },
        {
          label: "在资源管理器中显示当前文件",
          icon: "ri-folder-open-line",
          disabled: !active,
          onClick: () => {
            if (!active) return;
            void invokeFile("reveal_sync_project_file", {
              id: repo.id,
              path: active.path.split("/").filter(Boolean),
            }).catch((error) => say?.(String(error)));
          },
        },
        {
          label: "复制相对路径",
          icon: "ri-file-copy-line",
          disabled: !active,
          onClick: () => {
            if (!active) return;
            void navigator.clipboard?.writeText(active.path).then(() => say?.(`已复制路径：${active.path}`)).catch(() => {});
          },
        },
      ],
    });
  });

  diffModeControl.addEventListener("change", () => {
    diffMode = diffModeControl.value;
    void loadPreview(currentEntry());
  });

  revealBtn.addEventListener("click", () => {
    const active = currentEntry();
    if (!active) return;
    void invokeFile("reveal_sync_project_file", {
      id: repo.id,
      path: active.path.split("/").filter(Boolean),
    }).catch((error) => say?.(String(error)));
  });

  // 文件列表键盘导航：上下键移动、空格勾选
  filesList.addEventListener("keydown", (event) => {
    if (!entries.length) return;
    const active = currentEntry();
    const idx = Math.max(0, entries.findIndex((item) => item.path === active?.path));
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = entries[Math.min(entries.length - 1, idx + 1)];
      if (next) {
        selectRow(next);
        filesList.querySelector(`[data-file-path="${CSS.escape(next.path)}"]`)?.scrollIntoView({ block: "nearest" });
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev = entries[Math.max(0, idx - 1)];
      if (prev) {
        selectRow(prev);
        filesList.querySelector(`[data-file-path="${CSS.escape(prev.path)}"]`)?.scrollIntoView({ block: "nearest" });
      }
    } else if (event.key === " " && event.target === filesList) {
      event.preventDefault();
      if (active && controller?.getState()?.canEdit && !isWorking?.()) {
        void toggleSingleFile(active, !active.isStaged);
      }
    }
  });

  // ---------- 初始加载 ----------
  void (async () => {
    try {
      const { changes, status, index } = await read({ kind: "changes" });
      if (!alive) return;
      entries = normalizeChangeEntries(changes);
      const stagedCount = entries.filter((item) => item.isStaged).length;
      renderFileList();
      controller = createInlineCommitController({
        initialStatus: status,
        stagedCount,
        index,
        onUpdate: syncCommitUI,
      });
      syncCommitUI(controller.getState());
      onSyncStatusReady?.((nextStatus) => {
        if (alive && controller) controller.apply(nextStatus);
      });
    } catch (error) {
      if (alive) {
        countLabel.textContent = "读取改动失败";
        filesList.replaceChildren(el("p", "gs-diff__empty", String(error)));
      }
    }
  })();

  return {
    syncControls() {
      if (alive && controller) syncCommitUI(controller.getState());
    },
    destroy() {
      alive = false;
      controller?.dispose();
    },
  };
}
