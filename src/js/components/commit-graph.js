import { layoutCommitGraph } from "./commit-graph-layout.js";
import { formatRelativeTime } from "../features/git-status.js";

const ROW_HEIGHT = 38;
const MID_Y = ROW_HEIGHT / 2;
const LANE_WIDTH = 16;
const SVG = "http://www.w3.org/2000/svg";
const AVATAR_COLORS = ["#f97316", "#3b82f6", "#14b8a6", "#8b5cf6", "#ec4899", "#64748b", "#0ea5e9"];
let nextGraphId = 0;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function authorAvatar(author) {
  const trimmed = String(author || "").trim();
  if (!trimmed) return null;
  const initial = [...trimmed][0];
  let hash = 0;
  for (const ch of trimmed) hash = (hash * 31 + ch.codePointAt(0)) % 997;
  const badge = element("span", "gs-avatar", initial);
  badge.style.background = AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
  badge.title = trimmed;
  badge.setAttribute("aria-hidden", "true");
  return badge;
}

function drawGraph(row, width, last, isUnpushed) {
  const svg = document.createElementNS(SVG, "svg");
  const svgWidth = Math.max(36, width * LANE_WIDTH + 10);
  svg.setAttribute("width", String(svgWidth));
  svg.setAttribute("height", String(ROW_HEIGHT));
  svg.setAttribute("aria-hidden", "true");
  const x = (lane) => 14 + lane * LANE_WIDTH;
  const path = (d, lane, dashed = false) => {
    const line = document.createElementNS(SVG, "path");
    line.setAttribute("d", d);
    line.setAttribute("class", `commit-graph__line commit-graph__lane-${lane % 6}`);
    if (dashed) line.setAttribute("stroke-dasharray", "3 3");
    svg.append(line);
  };
  row.incoming.forEach((hash, lane) => {
    if (hash) path(`M ${x(lane)} 0 V ${MID_Y}`, lane);
  });
  row.outgoing.forEach((hash, lane) => {
    if (hash && lane !== row.lane && row.incoming[lane] === hash) {
      path(`M ${x(lane)} ${MID_Y} V ${ROW_HEIGHT}`, lane, last);
    }
  });
  row.edges.forEach((edge) => {
    const ctrl = MID_Y + (ROW_HEIGHT - MID_Y) * 0.55;
    path(`M ${x(edge.from)} ${MID_Y} C ${x(edge.from)} ${ctrl} ${x(edge.to)} ${ctrl} ${x(edge.to)} ${ROW_HEIGHT}`, edge.to, last);
  });
  const dot = document.createElementNS(SVG, "circle");
  dot.setAttribute("cx", String(x(row.lane)));
  dot.setAttribute("cy", String(MID_Y));
  dot.setAttribute("r", isUnpushed ? "5" : "4.5");
  dot.setAttribute(
    "class",
    `commit-graph__dot${isUnpushed ? " commit-graph__dot--unpushed" : ""} commit-graph__lane-${row.lane % 6}`,
  );
  if (isUnpushed) dot.setAttribute("stroke-dasharray", "3 2");
  svg.append(dot);
  return svg;
}

function renderRefs(commit, isUnpushed) {
  const refs = element("span", "commit-graph__refs");
  const rawRefs = commit.refs || [];
  const hasLocal = rawRefs.some((r) => r.kind === "local");
  for (const ref of rawRefs) {
    if (ref.kind === "head" && hasLocal) continue;
    const kind = ref.kind || "";
    const badge = element("span", "commit-graph__ref");
    badge.dataset.kind = kind;
    badge.title = ref.name;
    if (kind === "remote") {
      const icon = document.createElement("i");
      icon.className = "ri-cloud-line";
      icon.setAttribute("aria-hidden", "true");
      badge.append(icon, document.createTextNode(ref.name.replace(/\s*↑$/, "")));
    } else if (kind === "tag") {
      const icon = document.createElement("i");
      icon.className = "ri-price-tag-3-line";
      icon.setAttribute("aria-hidden", "true");
      badge.append(icon, document.createTextNode(ref.name));
    } else {
      badge.textContent = ref.name;
    }
    refs.append(badge);
  }
  if (isUnpushed) {
    const unpushedBadge = document.createElement("ui-status-badge");
    unpushedBadge.setAttribute("tone", "info");
    unpushedBadge.setAttribute("size", "sm");
    unpushedBadge.setAttribute("label", "未推送");
    refs.append(unpushedBadge);
  }
  return refs;
}

function removeNodeFromParent(node, parent) {
  if (!node) return;
  if (typeof node.remove === "function") {
    node.remove();
    return;
  }
  if (Array.isArray(parent?.children)) {
    const idx = parent.children.indexOf(node);
    if (idx >= 0) parent.children.splice(idx, 1);
  }
}

function insertNodeAfter(parent, reference, node) {
  if (!parent || !reference || !node) return;
  if (typeof reference.after === "function") {
    reference.after(node);
    return;
  }
  if (typeof parent.insertBefore === "function") {
    parent.insertBefore(node, reference.nextSibling ?? null);
    return;
  }
  if (Array.isArray(parent.children)) {
    const idx = parent.children.indexOf(reference);
    if (idx >= 0) parent.children.splice(idx + 1, 0, node);
    else parent.children.push(node);
  }
}

/**
 * 紧凑 38px 提交历史图（G-06 优化版）：
 * - 方向键移动焦点、点击切换选中、refreshExpanded 均原位更新 DOM，不重建行与 SVG；
 * - 仅在提交列表或未推送集合变更时重建行。
 */
export function createCommitGraph(container, options) {
  const graphId = `commit-graph-${++nextGraphId}`;
  let {
    commits = [],
    selectedHash = null,
    unpushedHashes = new Set(),
    onSelect = () => {},
    renderExpanded = null,
  } = options;
  let layout = layoutCommitGraph(commits);
  let focusIndex = Math.max(0, commits.findIndex((commit) => commit.hash === selectedHash));
  let rowEls = [];
  let rowByHash = new Map();
  let expandedEl = null;

  const viewport = element("div", "commit-graph");
  viewport.setAttribute("role", "listbox");
  viewport.setAttribute("aria-label", "提交历史");
  viewport.tabIndex = 0;
  const listEl = element("div", "commit-graph__list");
  viewport.append(listEl);
  container.replaceChildren(viewport);

  function syncFocusInPlace(nextIndex, { scroll = false } = {}) {
    const clamped = commits.length ? Math.max(0, Math.min(commits.length - 1, nextIndex)) : 0;
    const prevRow = rowEls[focusIndex];
    if (prevRow && prevRow !== rowEls[clamped]) {
      delete prevRow.dataset.focused;
    }
    focusIndex = clamped;
    const active = rowEls[focusIndex];
    if (active) {
      active.dataset.focused = "true";
      viewport.setAttribute("aria-activedescendant", active.id);
      if (scroll) active.scrollIntoView?.({ block: "nearest" });
    } else {
      viewport.removeAttribute("aria-activedescendant");
    }
  }

  function syncExpandedInPlace() {
    if (expandedEl) {
      removeNodeFromParent(expandedEl, listEl);
      expandedEl = null;
    }
    if (!selectedHash || typeof renderExpanded !== "function") return;
    const entry = rowByHash.get(selectedHash);
    if (!entry) return;
    const detail = renderExpanded(entry.commit);
    if (detail) {
      expandedEl = detail;
      insertNodeAfter(listEl, entry.rowEl, detail);
    }
  }

  function setSelectedInPlace(nextHash) {
    const prevHash = selectedHash;
    if (prevHash && prevHash !== nextHash) {
      const prevEntry = rowByHash.get(prevHash);
      if (prevEntry) {
        prevEntry.rowEl.setAttribute("aria-selected", "false");
        prevEntry.rowEl.setAttribute("aria-expanded", "false");
      }
    }
    selectedHash = nextHash;
    if (selectedHash) {
      const nextEntry = rowByHash.get(selectedHash);
      if (nextEntry) {
        nextEntry.rowEl.setAttribute("aria-selected", "true");
        nextEntry.rowEl.setAttribute("aria-expanded", "true");
      }
    }
    syncExpandedInPlace();
  }

  function renderAll() {
    const fragment = document.createDocumentFragment();
    rowEls = [];
    rowByHash = new Map();
    expandedEl = null;

    for (let i = 0; i < layout.rows.length; i += 1) {
      const row = layout.rows[i];
      const commit = row.commit;
      const isSelected = commit.hash === selectedHash;
      const isUnpushed = unpushedHashes?.has?.(commit.hash) ?? false;

      const rowEl = element("div", "commit-graph__row");
      rowEl.id = `${graphId}-row-${i}`;
      rowEl.dataset.index = String(i);
      if (i === focusIndex) rowEl.dataset.focused = "true";
      rowEl.setAttribute("role", "option");
      rowEl.setAttribute("aria-selected", String(isSelected));
      rowEl.setAttribute("aria-expanded", String(isSelected));

      const graph = element("span", "commit-graph__graph");
      graph.append(drawGraph(row, layout.width, i === commits.length - 1, isUnpushed));

      const content = element("span", "commit-graph__content");
      const subjectWrap = element("span", "commit-graph__subject");
      const summary = element("b", "commit-graph__summary", commit.subject || "（无提交说明）");
      summary.title = `${commit.subject || "（无提交说明）"}\n${commit.hash}`;
      subjectWrap.append(summary, renderRefs(commit, isUnpushed));

      const rightMeta = element("span", "commit-graph__right");
      const avatar = authorAvatar(commit.author);
      if (avatar) rightMeta.append(avatar);

      const date = new Date(commit.date);
      const relTime = formatRelativeTime(commit.date, { compact: true }) || (commit.date || "");
      const timeEl = element("time", "commit-graph__time", relTime);
      if (!Number.isNaN(date.getTime())) timeEl.title = date.toLocaleString();
      rightMeta.append(timeEl);

      content.append(subjectWrap, rightMeta);
      rowEl.append(graph, content);
      rowEl.addEventListener("click", () => {
        viewport.dataset.focusMode = "pointer";
        syncFocusInPlace(i);
        toggleSelect(i);
        viewport.focus?.({ preventScroll: true });
      });

      rowEls.push(rowEl);
      rowByHash.set(commit.hash, { rowEl, index: i, commit });
      fragment.append(rowEl);

      if (isSelected && typeof renderExpanded === "function") {
        const detail = renderExpanded(commit);
        if (detail) {
          expandedEl = detail;
          fragment.append(detail);
        }
      }
    }
    listEl.replaceChildren(fragment);
    const active = rowEls[focusIndex];
    if (active) viewport.setAttribute("aria-activedescendant", active.id);
    else viewport.removeAttribute("aria-activedescendant");
  }

  function toggleSelect(index) {
    const commit = commits[index];
    if (!commit) return;
    const nextHash = selectedHash === commit.hash ? null : commit.hash;
    setSelectedInPlace(nextHash);
    onSelect(selectedHash ? commit : null);
  }

  viewport.addEventListener("pointerdown", () => {
    viewport.dataset.focusMode = "pointer";
  });

  viewport.addEventListener("blur", () => {
    delete viewport.dataset.focusMode;
  });

  viewport.addEventListener("keydown", (event) => {
    if (!commits.length) return;
    // P2-2：放行展开详情区及内部交互控件的按键，避免吞掉详情按钮的 Enter / Space
    if (event.target && event.target !== viewport) {
      if (expandedEl && (event.target === expandedEl || expandedEl.contains?.(event.target))) return;
      if (event.target.closest?.(".gs-commit-detail, button, a[href], input, select, textarea, ui-button, ui-icon-button")) return;
    }
    viewport.dataset.focusMode = "keyboard";
    let next = focusIndex;
    if (event.key === "ArrowDown") next += 1;
    else if (event.key === "ArrowUp") next -= 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = commits.length - 1;
    else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleSelect(focusIndex);
      return;
    } else return;
    event.preventDefault();
    syncFocusInPlace(next, { scroll: true });
  });

  renderAll();

  return {
    update(next) {
      const focusedHash = commits[focusIndex]?.hash;
      const commitsChanged = "commits" in next && next.commits !== commits;
      const unpushedChanged = "unpushedHashes" in next && next.unpushedHashes !== unpushedHashes;

      if (!commitsChanged && !unpushedChanged) {
        if ("selectedHash" in next) {
          setSelectedInPlace(next.selectedHash);
        }
        return;
      }

      if (commitsChanged) {
        commits = next.commits;
        layout = layoutCommitGraph(commits);
      }
      if ("selectedHash" in next) selectedHash = next.selectedHash;
      if (unpushedChanged) unpushedHashes = next.unpushedHashes;
      const nextFocus = commits.findIndex((commit) => commit.hash === (focusedHash ?? selectedHash));
      focusIndex = Math.max(0, Math.min(commits.length - 1, nextFocus >= 0 ? nextFocus : focusIndex));
      renderAll();
    },
    refreshExpanded() {
      syncExpandedInPlace();
    },
    destroy() {
      removeNodeFromParent(viewport, container);
    },
  };
}
