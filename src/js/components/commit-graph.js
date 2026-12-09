import { layoutCommitGraph } from './commit-graph-layout.js';

const ROW_HEIGHT = 52;
const LANE_WIDTH = 18;
const SVG = 'http://www.w3.org/2000/svg';
let nextGraphId = 0;

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function drawGraph(row, width, last) {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('width', String(width * LANE_WIDTH + 8));
  svg.setAttribute('height', String(ROW_HEIGHT));
  svg.setAttribute('aria-hidden', 'true');
  const x = lane => 13 + lane * LANE_WIDTH;
  const path = (d, lane, dashed = false) => {
    const line = document.createElementNS(SVG, 'path');
    line.setAttribute('d', d);
    line.setAttribute('class', `commit-graph__line commit-graph__lane-${lane % 6}`);
    if (dashed) line.setAttribute('stroke-dasharray', '3 3');
    svg.append(line);
  };
  row.incoming.forEach((hash, lane) => {
    if (hash) path(`M ${x(lane)} 0 V 26`, lane);
  });
  row.outgoing.forEach((hash, lane) => {
    if (hash && lane !== row.lane && row.incoming[lane] === hash) {
      path(`M ${x(lane)} 26 V 52`, lane, last);
    }
  });
  row.edges.forEach(edge => {
    path(`M ${x(edge.from)} 26 C ${x(edge.from)} 39 ${x(edge.to)} 39 ${x(edge.to)} 52`, edge.to, last);
  });
  const dot = document.createElementNS(SVG, 'circle');
  dot.setAttribute('cx', String(x(row.lane)));
  dot.setAttribute('cy', '26');
  dot.setAttribute('r', '4');
  dot.setAttribute('class', `commit-graph__dot commit-graph__lane-${row.lane % 6}`);
  svg.append(dot);
  return svg;
}

/** Mount a virtualized graph. Call update with accumulated pages in topological order. */
export function createCommitGraph(container, options) {
  const graphId = `commit-graph-${++nextGraphId}`;
  let { commits = [], selectedHash = null, onSelect = () => {} } = options;
  let layout = layoutCommitGraph(commits);
  let focusIndex = Math.max(0, commits.findIndex(commit => commit.hash === selectedHash));
  const viewport = element('div', 'commit-graph');
  viewport.setAttribute('role', 'listbox');
  viewport.setAttribute('aria-label', '提交历史');
  viewport.tabIndex = 0;
  const canvas = element('div', 'commit-graph__canvas');
  viewport.append(canvas);
  container.replaceChildren(viewport);

  function render() {
    canvas.style.height = `${commits.length * ROW_HEIGHT}px`;
    canvas.style.minWidth = `${layout.width * LANE_WIDTH + 220}px`;
    const start = Math.max(0, Math.floor(viewport.scrollTop / ROW_HEIGHT) - 5);
    const end = Math.min(commits.length, Math.ceil((viewport.scrollTop + (viewport.clientHeight || 520)) / ROW_HEIGHT) + 5);
    const fragment = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      const row = layout.rows[i];
      const commit = row.commit;
      const button = element('div', 'commit-graph__row');
      button.id = `${graphId}-row-${i}`;
      if (i === focusIndex) button.dataset.focused = 'true';
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(commit.hash === selectedHash));
      button.style.top = `${i * ROW_HEIGHT}px`;
      const graph = element('span', 'commit-graph__graph');
      graph.append(drawGraph(row, layout.width, i === commits.length - 1));
      const content = element('span', 'commit-graph__content');
      const summary = element('span', 'commit-graph__summary', commit.subject || '（无提交说明）');
      summary.title = commit.subject || '';
      const refs = element('span', 'commit-graph__refs');
      for (const ref of commit.refs || []) {
        const badge = element('span', 'commit-graph__ref', ref.name);
        badge.dataset.kind = ref.kind || '';
        badge.title = ref.name;
        refs.append(badge);
      }
      const meta = element('span', 'commit-graph__meta');
      const date = new Date(commit.date);
      const dateText = Number.isNaN(date.getTime()) ? (commit.date || '') : date.toLocaleString();
      meta.textContent = [commit.hash.slice(0, 8), commit.author, dateText].filter(Boolean).join(' · ');
      content.append(summary, refs, meta);
      button.append(graph, content);
      button.addEventListener('click', () => { focusIndex = i; select(i); viewport.focus(); });
      fragment.append(button);
    }
    canvas.replaceChildren(fragment);
    const active = canvas.querySelector(`#${graphId}-row-${focusIndex}`);
    if (active) viewport.setAttribute('aria-activedescendant', active.id);
    else viewport.removeAttribute('aria-activedescendant');
  }
  function select(index) {
    const commit = commits[index];
    if (!commit) return;
    selectedHash = commit.hash;
    render();
    onSelect(commit);
  }
  viewport.addEventListener('scroll', render, { passive: true });
  const resize = new ResizeObserver(render);
  resize.observe(viewport);
  viewport.addEventListener('keydown', event => {
    if (!commits.length) return;
    let next = focusIndex;
    if (event.key === 'ArrowDown') next++;
    else if (event.key === 'ArrowUp') next--;
    else if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = commits.length - 1;
    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(focusIndex); return; }
    else return;
    event.preventDefault();
    focusIndex = Math.max(0, Math.min(commits.length - 1, next));
    const top = focusIndex * ROW_HEIGHT;
    if (top < viewport.scrollTop) viewport.scrollTop = top;
    else if (top + ROW_HEIGHT > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = top + ROW_HEIGHT - viewport.clientHeight;
    render();
  });
  render();
  return {
    update(next) {
      const focusedHash = commits[focusIndex]?.hash;
      if ('commits' in next) { commits = next.commits; layout = layoutCommitGraph(commits); }
      if ('selectedHash' in next) selectedHash = next.selectedHash;
      const nextFocus = commits.findIndex(commit => commit.hash === (focusedHash ?? selectedHash));
      focusIndex = Math.max(0, Math.min(commits.length - 1, nextFocus >= 0 ? nextFocus : focusIndex));
      render();
    },
    destroy() { resize.disconnect(); viewport.remove(); },
  };
}
