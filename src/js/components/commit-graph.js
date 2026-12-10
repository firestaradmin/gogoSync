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

/**
 * 紧凑 38px 提交历史图，支持点击行原位展开文件列表（renderExpanded）。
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

  const viewport = element("div", "commit-graph");
  viewport.setAttribute("role", "listbox");
  viewport.setAttribute("aria-label", "提交历史");
  viewport.tabIndex = 0;
  const listEl = element("div", "commit-graph__list");
  viewport.append(listEl);
  container.replaceChildren(viewport);

  function render() {
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < layout.rows.length; i += 1) {
      const row = layout.rows[i];
      const commit = row.commit;
      const isSelected = commit.hash === selectedHash;
      const isUnpushed = unpushedHashes?.has?.(commit.hash) ?? false;

      const rowEl = element("div", "commit-graph__row");
      rowEl.id = `${graphId}-row-${i}`;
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
      rowEl.addEventListener("pointerdown", () => {
        viewport.dataset.focusMode = "pointer";
      });
      rowEl.addEventListener("click", () => {
        viewport.dataset.focusMode = "pointer";
        focusIndex = i;
        toggleSelect(i);
        viewport.focus({ preventScroll: true });
      });
      fragment.append(rowEl);

      if (isSelected && typeof renderExpanded === "function") {
        const detail = renderExpanded(commit);
        if (detail) fragment.append(detail);
      }
    }
    listEl.replaceChildren(fragment);
    const active = listEl.querySelector(`#${graphId}-row-${focusIndex}`);
    if (active) viewport.setAttribute("aria-activedescendant", active.id);
    else viewport.removeAttribute("aria-activedescendant");
  }

  function toggleSelect(index) {
    const commit = commits[index];
    if (!commit) return;
    selectedHash = selectedHash === commit.hash ? null : commit.hash;
    render();
    onSelect(selectedHash ? commit : null);
  }

  viewport.addEventListener("blur", () => {
    delete viewport.dataset.focusMode;
  });

  viewport.addEventListener("keydown", (event) => {
    if (!commits.length) return;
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
    focusIndex = Math.max(0, Math.min(commits.length - 1, next));
    render();
    listEl.querySelector(`#${graphId}-row-${focusIndex}`)?.scrollIntoView({ block: "nearest" });
  });

  render();

  return {
    update(next) {
      const focusedHash = commits[focusIndex]?.hash;
      if ("commits" in next) {
        commits = next.commits;
        layout = layoutCommitGraph(commits);
      }
      if ("selectedHash" in next) selectedHash = next.selectedHash;
      if ("unpushedHashes" in next) unpushedHashes = next.unpushedHashes;
      const nextFocus = commits.findIndex((commit) => commit.hash === (focusedHash ?? selectedHash));
      focusIndex = Math.max(0, Math.min(commits.length - 1, nextFocus >= 0 ? nextFocus : focusIndex));
      render();
    },
    refreshExpanded() {
      render();
    },
    destroy() {
      viewport.remove();
    },
  };
}
