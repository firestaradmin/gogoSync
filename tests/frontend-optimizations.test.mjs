import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

import { createCommitGraph } from "../src/js/components/commit-graph.js";
import { createIpcClient, formatIpcError, IpcError, normalizeIpcError } from "../src/js/core/ipc.js";
import { createFileEntryBatcher, createFileSelectionState, DEFAULT_ENTRY_BATCH_SIZE } from "../src/js/features/file-browser-batcher.js";
import { createKeyedCardPool, reconcileSectionChildren } from "../src/js/features/home-cards.js";
import { createDebouncedScheduler } from "../src/js/features/toolbox-workbench.js";

function createFakeDom() {
  function attachParent(parent, item) {
    if (!item) return [];
    if (item.tagName === "#FRAGMENT") {
      const moved = item.children.slice();
      item.children = [];
      for (const child of moved) child.parentElement = parent;
      return moved;
    }
    if (item.parentElement && item.parentElement !== parent) {
      const idx = item.parentElement.children.indexOf(item);
      if (idx >= 0) item.parentElement.children.splice(idx, 1);
    } else if (item.parentElement === parent) {
      const idx = parent.children.indexOf(item);
      if (idx >= 0) parent.children.splice(idx, 1);
    }
    item.parentElement = parent;
    return [item];
  }

  function makeNode(tag) {
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      id: "",
      className: "",
      dataset: {},
      style: {},
      attrs: {},
      children: [],
      parentElement: null,
      textContent: "",
      title: "",
      tabIndex: -1,
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      removeAttribute(k) { delete this.attrs[k]; },
      append(...items) {
        for (const item of items) {
          this.children.push(...attachParent(this, item));
        }
      },
      replaceChildren(...items) {
        for (const child of this.children) child.parentElement = null;
        this.children = [];
        this.append(...items);
      },
      insertBefore(item, ref) {
        const nodes = attachParent(this, item);
        if (!ref) {
          this.children.push(...nodes);
          return item;
        }
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, ...nodes);
        else this.children.push(...nodes);
        return item;
      },
      removeChild(child) {
        const idx = this.children.indexOf(child);
        if (idx >= 0) {
          this.children.splice(idx, 1);
          child.parentElement = null;
        }
        return child;
      },
      remove() {
        if (this.parentElement) this.parentElement.removeChild(this);
      },
      after(...items) {
        if (!this.parentElement) return;
        const idx = this.parentElement.children.indexOf(this);
        if (idx < 0) return;
        let offset = 1;
        for (const item of items) {
          const nodes = attachParent(this.parentElement, item);
          this.parentElement.children.splice(idx + offset, 0, ...nodes);
          offset += nodes.length;
        }
      },
      get nextSibling() {
        if (!this.parentElement) return null;
        const idx = this.parentElement.children.indexOf(this);
        return idx >= 0 ? (this.parentElement.children[idx + 1] ?? null) : null;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      contains(target) {
        if (target === this) return true;
        for (const child of this.children) {
          if (child === target || child.contains?.(target)) return true;
        }
        return false;
      },
      closest() { return null; },
      dispatch(type, event = {}) {
        let defaultPrevented = false;
        const evt = {
          preventDefault() { defaultPrevented = true; },
          stopPropagation() {},
          get defaultPrevented() { return defaultPrevented; },
          ...event,
        };
        for (const fn of listeners.get(type) ?? []) fn(evt);
        return evt;
      },
      querySelector(sel) {
        const id = sel.startsWith("#") ? sel.slice(1) : null;
        const walk = (root) => {
          for (const child of root.children) {
            if (id && child.id === id) return child;
            const found = walk(child);
            if (found) return found;
          }
          return null;
        };
        return walk(this);
      },
      scrollIntoView() {},
      focus() {},
    };
    return node;
  }

  return {
    makeNode,
    document: {
      createElement: (tag) => makeNode(tag),
      createElementNS: (_ns, tag) => makeNode(tag),
      createDocumentFragment: () => makeNode("#FRAGMENT"),
      createTextNode: (text) => ({ tagName: "#TEXT", textContent: String(text), children: [] }),
    },
  };
}

test("G-06: commit-graph updates focus, selection, and expanded details in-place without rebuilding rows or SVGs", () => {
  const { makeNode, document: fakeDoc } = createFakeDom();
  const prevDoc = globalThis.document;
  globalThis.document = fakeDoc;

  try {
    const commits = Array.from({ length: 50 }, (_, idx) => ({
      hash: `${String(idx).padStart(4, "0")}${"a".repeat(36)}`,
      parents: idx < 49 ? [`${String(idx + 1).padStart(4, "0")}${"a".repeat(36)}`] : [],
      date: "2026-12-10T10:00:00Z",
      author: `User ${idx}`,
      subject: `Commit #${idx}`,
      refs: [],
    }));

    let expandedRenderCount = 0;
    const selectedEvents = [];
    const container = makeNode("div");
    const graph = createCommitGraph(container, {
      commits,
      onSelect: (commit) => selectedEvents.push(commit?.hash ?? null),
      renderExpanded: (commit) => {
        expandedRenderCount += 1;
        const detail = fakeDoc.createElement("div");
        detail.className = "gs-commit-detail";
        detail.textContent = `detail:${commit.hash.slice(0, 4)}#${expandedRenderCount}`;
        return detail;
      },
    });

    const viewport = container.children[0];
    const list = viewport.children[0];
    assert.equal(list.children.length, 50);

    // Snapshot original row & SVG node identities
    const originalRows = list.children.slice();
    const originalSvgs = originalRows.map((row) => row.children[0].children[0]);
    assert.equal(originalSvgs[0].tagName, "SVG");

    // Keyboard navigation moves focus in-place without recreating any DOM row or SVG
    viewport.dispatch("keydown", { key: "ArrowDown" });
    viewport.dispatch("keydown", { key: "ArrowDown" });
    assert.equal(originalRows[0].dataset.focused, undefined);
    assert.equal(originalRows[2].dataset.focused, "true");
    assert.equal(viewport.getAttribute("aria-activedescendant"), originalRows[2].id);
    for (let i = 0; i < 50; i += 1) {
      assert.strictEqual(list.children[i], originalRows[i]);
      assert.strictEqual(list.children[i].children[0].children[0], originalSvgs[i]);
    }

    // End / Home jump in-place
    viewport.dispatch("keydown", { key: "End" });
    assert.equal(originalRows[49].dataset.focused, "true");
    assert.equal(viewport.getAttribute("aria-activedescendant"), originalRows[49].id);
    viewport.dispatch("keydown", { key: "Home" });
    assert.equal(originalRows[0].dataset.focused, "true");

    // Enter selects row 0 and inserts expanded detail node right after row 0 without rebuilding rows
    viewport.dispatch("keydown", { key: "Enter" });
    assert.equal(selectedEvents.at(-1), commits[0].hash);
    assert.equal(originalRows[0].getAttribute("aria-selected"), "true");
    assert.equal(originalRows[0].getAttribute("aria-expanded"), "true");
    assert.equal(list.children.length, 51);
    assert.strictEqual(list.children[0], originalRows[0]);
    assert.equal(list.children[1].className, "gs-commit-detail");
    assert.equal(list.children[1].textContent, "detail:0000#1");
    assert.strictEqual(list.children[2], originalRows[1]);

    // refreshExpanded replaces only the expanded detail node, keeping every row & SVG intact
    graph.refreshExpanded();
    assert.equal(list.children.length, 51);
    assert.strictEqual(list.children[0], originalRows[0]);
    assert.equal(list.children[1].textContent, "detail:0000#2");
    assert.strictEqual(list.children[0].children[0].children[0], originalSvgs[0]);

    // update({ selectedHash }) switches selection in-place when commits list is unchanged
    graph.update({ selectedHash: commits[1].hash });
    assert.equal(originalRows[0].getAttribute("aria-selected"), "false");
    assert.equal(originalRows[1].getAttribute("aria-selected"), "true");
    assert.strictEqual(list.children[0], originalRows[0]);
    assert.strictEqual(list.children[1], originalRows[1]);
    assert.equal(list.children[2].className, "gs-commit-detail");
    // P2-2: Enter/Space on an interactive button inside expanded detail must NOT be hijacked by commit-graph
    const detailBtn = fakeDoc.createElement("button");
    list.children[2].append(detailBtn);
    const selectedBefore = selectedEvents.length;
    const enterEvt = viewport.dispatch("keydown", { key: "Enter", target: detailBtn });
    const spaceEvt = viewport.dispatch("keydown", { key: " ", target: detailBtn });
    assert.equal(enterEvt.defaultPrevented, false);
    assert.equal(spaceEvt.defaultPrevented, false);
    assert.equal(selectedEvents.length, selectedBefore);
    assert.equal(originalRows[1].getAttribute("aria-selected"), "true");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("G-05: home card pool reuses keyed DOM nodes across refreshes/reorders and search debounce fires once", async () => {
  const { makeNode } = createFakeDom();
  let createCalls = 0;
  let updateCalls = 0;

  const pool = createKeyedCardPool({
    create(project) {
      createCalls += 1;
      const card = makeNode("ui-panel");
      card.dataset.project = project.id;
      return { card, label: "" };
    },
    update(entry, project) {
      updateCalls += 1;
      entry.label = project.name;
      entry.card.textContent = project.name;
    },
  });

  const section = makeNode("div");
  const firstBatch = [
    { id: "p1", name: "Alpha" },
    { id: "p2", name: "Beta" },
    { id: "p3", name: "Gamma" },
  ];
  const nodes1 = firstBatch.map((p) => pool.acquire(p.id, p).card);
  reconcileSectionChildren(section, nodes1);

  assert.equal(createCalls, 3);
  assert.equal(updateCalls, 3);
  assert.deepEqual(section.children.map((c) => c.dataset.project), ["p1", "p2", "p3"]);

  // Refresh & reorder: same DOM node instances must be reused in-place
  const secondBatch = [
    { id: "p3", name: "Gamma" },
    { id: "p2", name: "Beta Updated" },
    { id: "p1", name: "Alpha" },
  ];
  const nodes2 = secondBatch.map((p) => pool.acquire(p.id, p).card);
  reconcileSectionChildren(section, nodes2);

  assert.equal(createCalls, 3, "existing project cards must not be recreated");
  assert.equal(updateCalls, 6);
  assert.strictEqual(section.children[0], nodes1[2]);
  assert.strictEqual(section.children[1], nodes1[1]);
  assert.strictEqual(section.children[2], nodes1[0]);
  assert.equal(section.children[1].textContent, "Beta Updated");

  // Prune removed project and reconcile subset
  pool.prune(new Set(["p3", "p2"]));
  reconcileSectionChildren(section, [nodes2[0], nodes2[1]]);
  assert.equal(pool.size, 2);
  assert.equal(section.children.length, 2);
  assert.strictEqual(section.children[0], nodes1[2]);
  assert.strictEqual(section.children[1], nodes1[1]);

  // Debounced search coalesces rapid typing into a single draw callback
  let draws = 0;
  const searchScheduler = createDebouncedScheduler(() => { draws += 1; }, 40);
  for (let i = 0; i < 6; i += 1) searchScheduler.schedule();
  assert.equal(draws, 0);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(draws, 1);
});

test("G-07: file-browser batcher paginates 2,000 entries and appends incrementally without rebuilding mounted rows", () => {
  const { makeNode, document: fakeDoc } = createFakeDom();
  const prevDoc = globalThis.document;
  globalThis.document = fakeDoc;

  try {
    const entriesEl = makeNode("div");
    const states = [];
    const batcher = createFileEntryBatcher({
      entriesEl,
      batchSize: DEFAULT_ENTRY_BATCH_SIZE,
      createHeader: () => {
        const header = fakeDoc.createElement("div");
        header.className = "file-browser__columns";
        return header;
      },
      renderRow: (entry) => {
        const row = fakeDoc.createElement("button");
        row.className = "file-browser__entry";
        row.dataset.entry = entry.name;
        return row;
      },
      onBatchChange: (info) => states.push(info),
    });

    const items = Array.from({ length: 2000 }, (_, i) => ({
      name: `file_${String(i).padStart(4, "0")}.txt`,
      directory: false,
      size: 1024 + i,
    }));

    batcher.reset(items, "details");
    assert.equal(batcher.getRenderedCount(), 200);
    assert.equal(batcher.getTotalCount(), 2000);
    assert.equal(batcher.hasMore(), true);
    // 1 header + 200 entry rows
    assert.equal(entriesEl.children.length, 201);
    assert.equal(entriesEl.children[0].className, "file-browser__columns");
    const firstRow = entriesEl.children[1];
    assert.equal(firstRow.dataset.entry, "file_0000.txt");

    // Appending next batch preserves previously mounted nodes
    const added = batcher.appendNextBatch();
    assert.equal(added, 200);
    assert.equal(batcher.getRenderedCount(), 400);
    assert.equal(entriesEl.children.length, 401);
    assert.strictEqual(entriesEl.children[1], firstRow);
    assert.equal(entriesEl.children[400].dataset.entry, "file_0399.txt");

    // Load all remaining entries
    const remainingAdded = batcher.loadAll();
    assert.equal(remainingAdded, 1600);
    assert.equal(batcher.getRenderedCount(), 2000);
    assert.equal(batcher.hasMore(), false);
    assert.equal(entriesEl.children.length, 2001);
    assert.strictEqual(entriesEl.children[1], firstRow);
    assert.equal(states.at(-1).hasMore, false);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("P1-2: file-browser selectAll, batch scroll sync, range selection, and F2 off-batch mount cover all entries (>200)", () => {
  const { makeNode, document: fakeDoc } = createFakeDom();
  const prevDoc = globalThis.document;
  globalThis.document = fakeDoc;

  try {
    const entriesEl = makeNode("div");
    const countEl = makeNode("span");
    const mountedRows = () => entriesEl.children.filter((el) => el.dataset.entry != null);
    let currentDir = ["photos"];

    let selection;
    const batcher = createFileEntryBatcher({
      entriesEl,
      batchSize: 200,
      createHeader: () => {
        const header = fakeDoc.createElement("div");
        header.className = "file-browser__columns";
        return header;
      },
      renderRow: (entry) => {
        const row = fakeDoc.createElement("button");
        row.className = "file-browser__entry";
        row.dataset.entry = entry.name;
        row.dataset.directory = String(entry.directory);
        return row;
      },
      onBatchChange() {
        selection?.syncMountedRows(mountedRows(), countEl);
      },
    });

    selection = createFileSelectionState({
      getEntries: () => batcher.getItems(),
      getPath: () => currentDir,
    });

    const items = Array.from({ length: 500 }, (_, i) => ({
      name: `img_${String(i).padStart(4, "0")}.jpg`,
      directory: false,
      size: 2048 + i,
    }));

    batcher.reset(items, "details");
    assert.equal(mountedRows().length, 200);

    // 1. Select all on 500-item directory with only 200 DOM rows mounted
    const selectedCount = selection.selectAll();
    selection.syncMountedRows(mountedRows(), countEl);
    assert.equal(selectedCount, 500);
    assert.equal(selection.size, 500);
    assert.equal(countEl.textContent, "已选 500 项");
    const allPaths = selection.paths();
    assert.equal(allPaths.length, 500);
    assert.deepEqual(allPaths[0], ["photos", "img_0000.jpg"]);
    assert.deepEqual(allPaths[499], ["photos", "img_0499.jpg"]);
    assert.equal(mountedRows().every((r) => r.getAttribute("aria-pressed") === "true"), true);

    // 2. Loading batch 2 (items 200..399) automatically marks newly mounted rows selected & keeps count 500
    batcher.appendNextBatch();
    assert.equal(mountedRows().length, 400);
    assert.equal(countEl.textContent, "已选 500 项");
    assert.equal(mountedRows()[200].dataset.entry, "img_0200.jpg");
    assert.equal(mountedRows()[200].getAttribute("aria-pressed"), "true");
    assert.equal(mountedRows()[399].getAttribute("aria-pressed"), "true");

    // 3. Single selection survives re-sort to off-batch index (350) and ensureIndexRendered mounts it for F2 rename
    selection.reset();
    selection.selectEntry("img_0350.jpg");
    batcher.reset(items, "details");
    assert.equal(mountedRows().length, 200);
    assert.equal(selection.size, 1);
    assert.equal(countEl.textContent, "已选 1 项");
    assert.equal(mountedRows().find((r) => r.dataset.entry === "img_0350.jpg"), undefined);

    const idx = batcher.getItems().findIndex((it) => it.name === selection.singleName);
    assert.equal(idx, 350);
    assert.equal(batcher.ensureIndexRendered(idx), true);
    assert.equal(mountedRows().length, 400);
    const targetRow = mountedRows().find((r) => r.dataset.entry === "img_0350.jpg");
    assert.ok(targetRow);
    assert.equal(targetRow.getAttribute("aria-pressed"), "true");

    // 4. Shift+click range selection across full ordered dataset (index 10..250 -> 241 items)
    selection.reset();
    selection.selectEntry("img_0010.jpg");
    selection.selectEntry("img_0250.jpg", { shiftKey: true });
    assert.equal(selection.size, 241);
    assert.equal(selection.names.has("img_0205.jpg"), true);
  } finally {
    globalThis.document = prevDoc;
  }
});

test("G-01 & G-13: ipc wrapper normalizes KitError, JSON string, prefixed string, plain string, timeout, and AbortSignal", async () => {
  // 1. Structured KitError object
  const kitErr = normalizeIpcError({ code: "Busy", message: "同步正在执行", retryable: true });
  assert.ok(kitErr instanceof IpcError);
  assert.equal(kitErr.code, "Busy");
  assert.equal(kitErr.message, "同步正在执行");
  assert.equal(kitErr.retryable, true);
  assert.equal(String(kitErr), "同步正在执行");

  // 2. JSON-serialized KitError string
  const jsonErr = normalizeIpcError('{"code":"Conflict","message":"目标已存在","retryable":false}');
  assert.equal(jsonErr.code, "Conflict");
  assert.equal(jsonErr.message, "目标已存在");
  assert.equal(jsonErr.retryable, false);

  // 3. Rust Display prefixed string
  const prefixErr = normalizeIpcError("[PermissionDenied] 无法写入目录");
  assert.equal(prefixErr.code, "PermissionDenied");
  assert.equal(prefixErr.message, "无法写入目录");
  assert.equal(prefixErr.retryable, false);

  // 4. Plain string error (backward compatibility with String(err))
  const plainErr = normalizeIpcError("找不到本地项目目录");
  assert.equal(plainErr.code, "Unknown");
  assert.equal(plainErr.message, "找不到本地项目目录");
  assert.equal(String(plainErr), "找不到本地项目目录");
  assert.equal(formatIpcError(null, "默认文案"), "默认文案");

  // 5. Unavailable desktop runtime
  const offlineIpc = createIpcClient({ getRuntime: () => null });
  assert.equal(offlineIpc.isDesktop(), false);
  await assert.rejects(
    () => offlineIpc.invoke("list_sync_projects"),
    (err) => err instanceof IpcError && err.code === "Unavailable",
  );

  // 6. Structured rejection, timeout, and AbortSignal listen cleanup
  let unlistenCalls = 0;
  let resolveDeferredListen;
  const mockIpc = createIpcClient({
    getRuntime: () => ({
      core: {
        invoke(cmd) {
          if (cmd === "fail_kit") return Promise.reject({ code: "Busy", message: "正在更新", retryable: true });
          if (cmd === "slow_cmd") return new Promise(() => {});
          return Promise.resolve({ ok: true });
        },
      },
      event: {
        listen(name) {
          if (name === "deferred") {
            return new Promise((resolve) => {
              resolveDeferredListen = () => resolve(() => { unlistenCalls += 1; });
            });
          }
          return Promise.resolve(() => { unlistenCalls += 1; });
        },
      },
    }),
  });

  assert.equal(mockIpc.isDesktop(), true);
  assert.deepEqual(await mockIpc.invoke("ok_cmd"), { ok: true });
  await assert.rejects(
    () => mockIpc.invoke("fail_kit"),
    (err) => err instanceof IpcError && err.code === "Busy" && err.retryable === true && String(err) === "正在更新",
  );
  await assert.rejects(
    () => mockIpc.invoke("slow_cmd", {}, { timeoutMs: 30 }),
    (err) => err instanceof IpcError && err.code === "Timeout" && err.retryable === true,
  );

  // Abort after listen resolves
  const ac1 = new AbortController();
  await mockIpc.listen("immediate", () => {}, { signal: ac1.signal });
  assert.equal(unlistenCalls, 0);
  ac1.abort();
  assert.equal(unlistenCalls, 1);

  // Abort BEFORE async listen resolves must still unlisten once resolved
  const ac2 = new AbortController();
  const pending = mockIpc.listen("deferred", () => {}, { signal: ac2.signal });
  ac2.abort();
  resolveDeferredListen();
  await pending;
  assert.equal(unlistenCalls, 2);
});

test("T-01 / K-10 / K-11 / X-04 / G-02 / G-09 / G-14: shell deduplication, public Kit APIs, dynamic debug routes, light tray, and strict CSP", () => {
  // Deleted duplicate shell/modal/panel/color files
  const removed = [
    "../src/js/core/theme.js",
    "../src/js/core/window.js",
    "../src/js/core/wallpaper.js",
    "../src/js/core/glassSettings.js",
    "../src/js/components/modal.js",
    "../src/js/components/panel.js",
    "../src/js/utils/color.js",
  ];
  for (const rel of removed) {
    assert.equal(existsSync(new URL(rel, import.meta.url)), false, `expected duplicate ${rel} to be removed`);
  }

  // Zero Kit internal DOM queries in migrated host modules
  const homeSrc = readFileSync(new URL("../src/js/features/home.js", import.meta.url), "utf8");
  const diskSrc = readFileSync(new URL("../src/js/features/disk-usage.js", import.meta.url), "utf8");
  const progressSrc = readFileSync(new URL("../src/js/features/sync-progress.js", import.meta.url), "utf8");
  const gitCardSrc = readFileSync(new URL("../src/js/features/git-sync-card.js", import.meta.url), "utf8");
  const batchDialogSrc = readFileSync(new URL("../src/js/features/project-batch-dialog.js", import.meta.url), "utf8");
  const pathHostSrc = readFileSync(new URL("../src/js/features/path-field-host.js", import.meta.url), "utf8");
  const toolboxDropSrc = readFileSync(new URL("../src/js/features/toolbox-drop.js", import.meta.url), "utf8");
  const mainSrc = readFileSync(new URL("../src/js/main.js", import.meta.url), "utf8");
  const traySrc = readFileSync(new URL("../src/js/features/tray-popup.js", import.meta.url), "utf8");
  const syncReportSrc = readFileSync(new URL("../src/js/features/sync-report.js", import.meta.url), "utf8");
  const viteCfgSrc = readFileSync(new URL("../vite.config.js", import.meta.url), "utf8");
  const fbSrc = readFileSync(new URL("../src/js/features/file-browser.js", import.meta.url), "utf8");
  const fbActionsSrc = readFileSync(new URL("../src/js/features/file-browser-actions.js", import.meta.url), "utf8");

  assert.doesNotMatch(homeSrc, /\.ui-split-button__main\s+button/);
  assert.doesNotMatch(homeSrc, /\[data-action="more"\]\s+button/);
  assert.match(homeSrc, /split\.mainTitle\s*=/);

  assert.doesNotMatch(gitCardSrc, /\.ui-split-button__main\s+button/);
  assert.match(gitCardSrc, /split\.mainTitle\s*=/);

  assert.doesNotMatch(diskSrc, /\.ui-data-table__row/);
  assert.match(diskSrc, /table\.rowClass\s*=/);
  assert.match(diskSrc, /addEventListener\("row-hover"/);

  assert.doesNotMatch(progressSrc, /stop\.querySelector\("button"\)/);
  assert.doesNotMatch(batchDialogSrc, /createTextNode/);

  // P2-1: sync-report no longer queries Kit private .ui-dialog__title / .ui-dialog__close
  assert.doesNotMatch(syncReportSrc, /\.ui-dialog__(title|close)/);

  // P1-2: file-browser wires full ordered list + off-batch mount callback into actions
  assert.match(fbSrc, /getEntries:\s*\(\)\s*=>\s*batcher\.getItems\(\)/);
  assert.match(fbSrc, /ensureEntryMounted\(name\)/);
  assert.match(fbActionsSrc, /createFileSelectionState/);
  assert.match(fbActionsSrc, /ensureEntryMounted/);

  // Single unified drop bridge via Kit createTauriDropBridge
  assert.match(toolboxDropSrc, /createTauriDropBridge/);
  assert.doesNotMatch(pathHostSrc, /tauri:\/\/drag-/);
  assert.match(pathHostSrc, /retainTauriDropBridge/);

  // P1-1: compile-time debug route gate & no public demo pics copied into production dist
  assert.match(viteCfgSrc, /__INCLUDE_DEBUG_ROUTES__/);
  assert.match(mainSrc, /if\s*\(__INCLUDE_DEBUG_ROUTES__\)/);
  assert.equal(existsSync(new URL("../src/public/assets/pics", import.meta.url)), false);
  assert.doesNotMatch(mainSrc, /import\s+\*\s+as\s+controlsView\s+from/);
  assert.match(mainSrc, /import\("\.\/features\/controls\.js"\)/);
  assert.match(mainSrc, /import\s+"my-tauri-ui-kit\/core"/);
  assert.doesNotMatch(traySrc, /import\s+"my-tauri-ui-kit"\s*;/);

  // Strict CSP & tightened assetProtocol scope
  const tauriConf = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const csp = tauriConf.app?.security?.csp;
  assert.equal(typeof csp, "string");
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /img-src[^;]*asset:/);
  assert.match(csp, /connect-src[^;]*ipc:/);
  assert.deepEqual(tauriConf.app?.security?.assetProtocol?.scope, ["$APPDATA/wallpapers/**"]);
});
