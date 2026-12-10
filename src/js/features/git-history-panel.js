/**
 * GitHistoryGraph — 精简提交历史面板。
 * - 默认显示当前分支与同步目标，提供「其他分支」胶囊开关与非零「N 未推送」徽章；
 * - 行高 38px，虚线圈标注未推送，点击行原位展开变更文件列表，再点击文件进入右侧完整差异面板。
 */

import { createCommitGraph } from "../components/commit-graph.js";
import { computeUnpushedHashes } from "../components/commit-graph-layout.js";
import { renderUnifiedDiff } from "./git-diff-view.js";
import { gitFileKind, gitTarget } from "./git-status.js";

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== "") node.textContent = text;
  return node;
}

function setOptions(select, options, value = select.value) {
  select.options = options.map(([val, label]) => ({ value: val, label }));
  if (options.some(([opt]) => opt === value)) select.value = value;
  else if (options.length) select.value = options[0][0];
}

export function mountGitHistoryPanel(container, {
  overview,
  read,
  getBranchFilter,
  setBranchFilter,
  getShowRemote,
  setShowRemote,
  getSelectedHash,
  setSelectedHash,
  onReloadView,
  say,
} = {}) {
  let alive = true;
  let commits = [];
  let graph = null;
  let diffRevision = 0;
  let activeDiffKey = "";
  const filesCache = new Map();

  const shell = el("div", "gs-history-shell");
  const mainCard = el("div", "gs-history-card");

  // ---------- 顶部工具栏 ----------
  const toolbar = el("div", "gs-history-toolbar");
  const branchSelect = document.createElement("ui-select");
  branchSelect.setAttribute("aria-label", "筛选历史分支");

  const otherChip = document.createElement("ui-tag");
  otherChip.setAttribute("variant", "filter");
  otherChip.setAttribute("icon", "ri-eye-line");
  otherChip.setAttribute("label", "其他分支");
  otherChip.toggleAttribute("selected", Boolean(getShowRemote?.()));

  const targetName = gitTarget(overview.status);
  const showRemote = Boolean(getShowRemote?.());
  const available = (overview.branches ?? []).filter(
    (item) => (!item.remote && item.name !== overview.branch) || (item.remote && showRemote && item.name !== targetName),
  );
  const rootOptionValue = "__current__";
  const rootLabel = overview.status?.target && overview.branch
    ? `${overview.branch} 与 ${targetName}`
    : overview.branch || "当前分支";
  const initialFilter = getBranchFilter?.() || rootOptionValue;

  toolbar.append(branchSelect, otherChip, el("span", "gs-grow"));
  const aheadCount = Number(overview.status?.ahead) || 0;
  if (aheadCount > 0 && initialFilter === rootOptionValue) {
    const unpushedBadge = document.createElement("ui-status-badge");
    unpushedBadge.setAttribute("tone", "info");
    unpushedBadge.setAttribute("size", "sm");
    unpushedBadge.setAttribute("icon", "ri-arrow-up-line");
    unpushedBadge.setAttribute("label", `${aheadCount} 未推送`);
    toolbar.append(unpushedBadge);
  }

  const graphViewport = el("div", "gs-history-graph");
  const footBar = el("div", "gs-history-foot");
  const footInfo = el("span", "gs-muted gs-xs", "正在载入提交…");
  const moreBtn = document.createElement("ui-button");
  moreBtn.setAttribute("variant", "ghost");
  moreBtn.setAttribute("size", "sm");
  moreBtn.textContent = "加载更多";
  moreBtn.hidden = true;
  footBar.append(footInfo, el("span", "gs-grow"), moreBtn);

  mainCard.append(toolbar, graphViewport, footBar);

  // ---------- 右侧完整差异抽屉（点击文件或「完整差异」后显示） ----------
  const diffPanel = el("div", "gs-history-diff");
  diffPanel.hidden = true;
  const diffBar = el("div", "gs-split__bar gs-diff__bar");
  const diffTitle = el("b", "gs-ellipsis gs-diff__path", "提交差异");
  const closeDiffBtn = document.createElement("ui-icon-button");
  closeDiffBtn.title = "关闭差异预览";
  closeDiffBtn.setAttribute("aria-label", "关闭差异预览");
  closeDiffBtn.innerHTML = '<i class="ri-close-line" aria-hidden="true"></i>';
  diffBar.append(diffTitle, el("span", "gs-grow"), closeDiffBtn);
  const diffBody = el("div", "gs-diff__body");
  diffPanel.append(diffBar, diffBody);

  shell.append(mainCard, diffPanel);
  container.replaceChildren(shell);

  setOptions(branchSelect, [[rootOptionValue, rootLabel], ...available.map((item) => [item.reference, item.name])], initialFilter);
  const resolvedRef = () => (branchSelect.value === rootOptionValue ? "" : branchSelect.value);
  setBranchFilter?.(resolvedRef());

  closeDiffBtn.addEventListener("click", () => {
    activeDiffKey = "";
    diffPanel.hidden = true;
    shell.classList.remove("has-diff");
    graph?.refreshExpanded();
  });

  async function openCommitDiff(commit, entryPath = null) {
    const key = `${commit.hash}:${entryPath ?? "*"}`;
    activeDiffKey = key;
    diffPanel.hidden = false;
    shell.classList.add("has-diff");
    diffTitle.textContent = entryPath || `完整差异 · ${commit.hash.slice(0, 7)}`;
    diffTitle.title = entryPath || commit.subject || commit.hash;
    diffBody.replaceChildren(el("p", "gs-diff__empty", "正在读取差异…"));
    graph?.refreshExpanded();

    const rev = ++diffRevision;
    try {
      const diff = await read({ kind: "commitDiff", hash: commit.hash, path: entryPath });
      if (!alive || rev !== diffRevision) return;
      diffBody.replaceChildren(renderUnifiedDiff(diff?.text, { truncated: Boolean(diff?.truncated) }));
    } catch (error) {
      if (alive && rev === diffRevision) {
        diffBody.replaceChildren(el("p", "gs-diff__empty", String(error)));
      }
    }
  }

  async function loadCommitFiles(commit) {
    if (filesCache.has(commit.hash)) return;
    filesCache.set(commit.hash, { loading: true, entries: [], error: "" });
    graph?.refreshExpanded();
    try {
      const entries = await read({ kind: "commitFiles", hash: commit.hash });
      if (!alive) return;
      filesCache.set(commit.hash, { loading: false, entries: entries ?? [], error: "" });
      graph?.refreshExpanded();
    } catch (error) {
      if (!alive) return;
      filesCache.set(commit.hash, { loading: false, entries: [], error: String(error) });
      graph?.refreshExpanded();
    }
  }

  function renderExpandedCommit(commit) {
    const detail = el("div", "gs-commit-detail");
    const state = filesCache.get(commit.hash);
    if (!state) {
      void loadCommitFiles(commit);
      detail.append(el("div", "gs-muted gs-xs", "正在读取变更文件…"));
      return detail;
    }
    if (state.loading) {
      detail.append(el("div", "gs-muted gs-xs", "正在读取变更文件…"));
      return detail;
    }
    if (state.error) {
      detail.append(el("div", "git-feedback", state.error));
      return detail;
    }

    const head = el("div", "gs-commit-detail__head");
    const meta = el("span", "gs-muted gs-xs", `${state.entries.length} 个文件 · ${commit.hash.slice(0, 7)}`);
    const fullBtn = document.createElement("ui-button");
    fullBtn.setAttribute("size", "sm");
    fullBtn.setAttribute("variant", "ghost");
    fullBtn.textContent = "查看完整差异";
    fullBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      void openCommitDiff(commit, null);
    });
    head.append(meta, fullBtn);
    detail.append(head);

    if (!state.entries.length) {
      detail.append(el("p", "gs-muted gs-xs", "此提交没有文件差异。"));
      return detail;
    }

    for (const entry of state.entries) {
      const kindInfo = gitFileKind(entry.status);
      const row = document.createElement("button");
      row.type = "button";
      row.className = "gs-commit-detail__file";
      const fileKey = `${commit.hash}:${entry.path}`;
      if (activeDiffKey === fileKey) row.classList.add("is-active");
      row.append(
        el("span", `gs-kind gs-kind--${kindInfo.kind}`, kindInfo.label),
        el("span", "gs-ellipsis gs-commit-detail__path", entry.path),
      );
      row.title = entry.path;
      row.addEventListener("click", (e) => {
        e.stopPropagation();
        void openCommitDiff(commit, entry.path);
      });
      detail.append(row);
    }
    return detail;
  }

  branchSelect.addEventListener("change", () => {
    setBranchFilter?.(resolvedRef());
    setSelectedHash?.(null);
    onReloadView?.();
  });

  otherChip.addEventListener("click", () => {
    const next = !Boolean(getShowRemote?.());
    setShowRemote?.(next);
    otherChip.toggleAttribute("selected", next);
    onReloadView?.();
  });

  async function loadBatch() {
    moreBtn.disabled = true;
    if (!commits.length) {
      graphViewport.replaceChildren(el("p", "gs-diff__empty", "正在载入提交…"));
    }
    try {
      const ref = resolvedRef();
      const batch = await read({ kind: "history", reference: ref, offset: commits.length });
      if (!alive) return;
      const existing = new Set(commits.map(({ hash }) => hash));
      commits = [...commits, ...(batch ?? []).filter(({ hash }) => !existing.has(hash))];
      if (!commits.length) {
        footInfo.textContent = "暂无提交记录";
        moreBtn.hidden = true;
        const empty = document.createElement("ui-empty-state");
        empty.setAttribute("size", "sm");
        empty.setAttribute("icon", "ri-history-line");
        empty.setAttribute("heading", "此分支暂无提交");
        empty.setAttribute("desc", "在「待提交」分页创建首个提交后，记录会显示在这里。");
        graphViewport.replaceChildren(empty);
        return;
      }
      const unpushed = !ref ? computeUnpushedHashes(commits, overview.status) : new Set();
      const selectedHash = getSelectedHash?.() ?? null;
      if (graph) {
        graph.update({ commits, selectedHash, unpushedHashes: unpushed });
      } else {
        graph = createCommitGraph(graphViewport, {
          commits,
          selectedHash,
          unpushedHashes: unpushed,
          renderExpanded: renderExpandedCommit,
          onSelect: (commit) => {
            setSelectedHash?.(commit?.hash ?? null);
            if (commit) void loadCommitFiles(commit);
          },
        });
        if (selectedHash) {
          const hit = commits.find((c) => c.hash === selectedHash);
          if (hit) void loadCommitFiles(hit);
        }
      }
      footInfo.textContent = `显示最近 ${commits.length} 条`;
      moreBtn.hidden = batch.length < 40;
    } catch (error) {
      if (alive) {
        if (graph) say?.(String(error));
        else graphViewport.replaceChildren(el("p", "gs-diff__empty", String(error)));
      }
    } finally {
      if (alive) moreBtn.disabled = false;
    }
  }

  moreBtn.addEventListener("click", () => void loadBatch());
  void loadBatch();

  return {
    destroy() {
      alive = false;
      graph?.destroy();
    },
  };
}
