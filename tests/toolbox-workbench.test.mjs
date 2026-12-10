import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { syncVerificationModeDisabled } from "../src/js/features/file-verification.js";
import { isSupportedImagePath } from "../src/js/features/tool-images.js";
import { resolveDropTarget } from "../src/js/features/toolbox-drop.js";
import {
  clearRecentTasks,
  formatBytes,
  formatRelativeTime,
  getLastToolUsage,
  loadRecentTasks,
  MAX_RECENT_TASKS,
  recordToolboxTask,
  TOOLBOX_HISTORY_KEY,
} from "../src/js/features/toolbox-history.js";
import {
  appendSafeHighlightedSegments,
  buildBatchFilterChips,
  buildDiskBreadcrumbItems,
  checkPathContainment,
  computeHashDiffSegments,
  computeRenameExample,
  createDebouncedScheduler,
  splitPathParts,
  summarizeParentFolders,
} from "../src/js/features/toolbox-workbench.js";

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}

test("checkPathContainment blocks identical and nested paths without false sibling positives", () => {
  assert.notEqual(checkPathContainment("D:\\Photos", "D:\\Photos", { caseInsensitive: true }), "");
  assert.notEqual(checkPathContainment("D:\\Photos", "d:/photos/", { caseInsensitive: true }), "");
  assert.notEqual(checkPathContainment("D:\\Photos", "D:\\Photos\\2026", { caseInsensitive: true }), "");
  assert.notEqual(checkPathContainment("D:\\Photos\\2026", "D:\\Photos", { caseInsensitive: true }), "");
  // Sibling with shared prefix must be allowed
  assert.equal(checkPathContainment("D:\\Photos", "D:\\Photos2026", { caseInsensitive: true }), "");
  assert.equal(checkPathContainment("/tmp/a", "/tmp/ab", { caseInsensitive: false }), "");
  assert.equal(checkPathContainment("D:\\In", "", { caseInsensitive: true }), "");
});

test("computeRenameExample handles all 6 modes and keeps XSS-like filenames as plain text segments", () => {
  const replace = computeRenameExample("IMG_2041.JPG", {
    mode: "replace",
    find: "IMG_",
    replacement: "京都_",
    preserveExtension: true,
  });
  assert.equal(replace.error, "");
  assert.deepEqual(replace.segments, [
    { text: "京都_", highlight: true },
    { text: "2041", highlight: false },
    { text: ".JPG", highlight: false },
  ]);

  const insert = computeRenameExample("photo.png", {
    mode: "insert",
    start: "1",
    step: "1",
    digits: "3",
    position: "0",
    preserveExtension: true,
  });
  assert.equal(insert.error, "");
  assert.equal(insert.segments.map((s) => s.text).join(""), "001photo.png");

  const number = computeRenameExample("photo.png", {
    mode: "number",
    start: "5",
    step: "1",
    digits: "2",
    preserveExtension: true,
  });
  assert.equal(number.segments.map((s) => s.text).join(""), "05.png");

  const xss = computeRenameExample("<img src=x onerror=alert(1)>.txt", {
    mode: "prefix",
    text: "<b>",
    preserveExtension: true,
  });
  assert.equal(xss.error, "");
  assert.equal(xss.segments[0].text, "<b>");
  assert.equal(xss.segments[0].highlight, true);
  assert.equal(xss.segments[1].text, "<img src=x onerror=alert(1)>.txt");

  const invalidPos = computeRenameExample("ab.txt", {
    mode: "insert",
    start: "1",
    step: "1",
    digits: "2",
    position: "5",
    preserveExtension: true,
  });
  assert.ok(invalidPos.error.includes("超出"));
});

test("computeHashDiffSegments accurately isolates mismatched characters case-insensitively", () => {
  const exact = computeHashDiffSegments("abcdef1234", "ABCDEF1234");
  assert.deepEqual(exact, [{ text: "abcdef1234", diff: false }]);

  const diff = computeHashDiffSegments("9f86a1c9007e11", "9f86d08100ff11");
  assert.deepEqual(diff, [
    { text: "9f86", diff: false },
    { text: "a1c9", diff: true },
    { text: "00", diff: false },
    { text: "7e", diff: true },
    { text: "11", diff: false },
  ]);

  const noExpected = computeHashDiffSegments("abc123", "");
  assert.deepEqual(noExpected, [{ text: "abc123", diff: false }]);
});

test("toolbox-history persists up to 20 recent tasks, tracks last tool usage, and clears cleanly", () => {
  const storage = createMemoryStorage();
  for (let i = 1; i <= 25; i += 1) {
    recordToolboxTask({
      id: `task-${i}`,
      tool: i % 2 === 0 ? "batch-rename" : "tool-images",
      title: `任务 ${i}`,
      detail: `明细 ${i}`,
      summary: `${i} 个文件`,
      badges: [{ tone: "success", label: `完成 ${i}` }],
      timestamp: 1_700_000_000_000 + i * 1000,
    }, { storage, notify: false });
  }

  const tasks = loadRecentTasks(storage);
  assert.equal(tasks.length, MAX_RECENT_TASKS);
  assert.equal(tasks[0].id, "task-25");
  assert.equal(tasks[19].id, "task-6");

  const lastRename = getLastToolUsage("batch-rename", tasks);
  assert.equal(lastRename.id, "task-24");

  clearRecentTasks(storage);
  assert.deepEqual(loadRecentTasks(storage), []);
});

test("splitPathParts, summarizeParentFolders, buildDiskBreadcrumbItems, and formatters", () => {
  assert.deepEqual(splitPathParts("D:\\Photos\\Day1\\IMG_01.JPG"), {
    name: "IMG_01.JPG",
    parent: "D:\\Photos\\Day1",
  });
  assert.equal(
    summarizeParentFolders(["D:\\A\\1.jpg", "D:\\A\\2.jpg"]),
    "D:\\A",
  );
  assert.equal(
    summarizeParentFolders(["D:\\A\\1.jpg", "D:\\B\\2.jpg"]),
    "A 等 2 个文件夹",
  );

  const crumbs = buildDiskBreadcrumbItems([
    { directoryId: 0, label: "D:\\Code", name: "Code" },
    { directoryId: 3, label: "gogoSync", name: "gogoSync" },
  ]);
  assert.deepEqual(crumbs, [
    { value: "0", label: "D:\\Code", icon: "ri-hard-drive-2-line" },
    { value: "3", label: "gogoSync", icon: "" },
  ]);

  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1536), "1.5 KiB");
  const now = new Date(2026, 11, 10, 12, 0, 0).getTime();
  assert.equal(formatRelativeTime(now - 20_000, now), "刚刚");
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), "5 分钟前");
});

test("createDebouncedScheduler coalesces rapid rule changes and supports flush/cancel", async () => {
  const calls = [];
  const scheduler = createDebouncedScheduler((arg) => calls.push(arg), 40);
  scheduler.schedule("first");
  scheduler.schedule("second");
  scheduler.schedule("third");
  assert.equal(scheduler.pending, true);
  assert.deepEqual(calls, []);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(scheduler.pending, false);
  assert.deepEqual(calls, ["third"]);

  scheduler.schedule("cancelled");
  scheduler.cancel();
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(calls, ["third"]);

  scheduler.flush("immediate");
  assert.deepEqual(calls, ["third", "immediate"]);
});

test("buildBatchFilterChips maps preview conflicts to failed/danger and switches to outcomes after run", () => {
  const previewChips = buildBatchFilterChips({
    total: 128,
    counts: { ready: 124, failed: 2, skipped: 2 },
    phase: "ready",
    tool: "rename",
    readyLabel: "将改名",
  });
  assert.deepEqual(previewChips.map((c) => c.value), ["", "ready", "failed", "skipped"]);
  const conflictChip = previewChips.find((c) => c.value === "failed");
  assert.equal(conflictChip.label, "冲突");
  assert.equal(conflictChip.tone, "danger");
  assert.equal(conflictChip.count, "2");

  const doneChips = buildBatchFilterChips({
    total: 128,
    counts: { done: 124, failed: 2, skipped: 2 },
    phase: "finished",
    tool: "rename",
    doneLabel: "已重命名",
  });
  assert.deepEqual(doneChips.map((c) => c.value), ["", "done", "skipped", "failed"]);
});

test("appendSafeHighlightedSegments writes strictly via DOM textContent without HTML parsing", () => {
  const created = [];
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement(tag) {
      const node = { tag, className: "", textContent: "" };
      created.push(node);
      return node;
    },
    createTextNode(text) {
      const node = { tag: "#text", textContent: text };
      created.push(node);
      return node;
    },
  };
  try {
    const parent = { children: [], appendChild(n) { this.children.push(n); } };
    const segments = computeHashDiffSegments("<script>ab", "<script>cd");
    appendSafeHighlightedSegments(parent, segments, { markTag: "mark", markClass: "", key: "diff" });
    assert.equal(parent.children.length, 2);
    assert.equal(parent.children[0].tag, "#text");
    assert.equal(parent.children[0].textContent, "<script>");
    assert.equal(parent.children[1].tag, "mark");
    assert.equal(parent.children[1].textContent, "ab");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("P0-1 regression: recordToolboxTask wraps toast content in a plain text DOM node to block HTML/XSS injection", () => {
  const storage = createMemoryStorage();
  const prevDoc = globalThis.document;
  const shown = [];
  globalThis.document = {
    createElement(tag) {
      return { tag, textContent: "", children: [], innerHTML: "" };
    },
  };
  try {
    const xssPayload = '替换 “<img src=x onerror=alert(1)>” → “<b>safe</b>”';
    recordToolboxTask({
      tool: "batch-rename",
      title: "批量重命名",
      detail: xssPayload,
      summary: "2 个文件",
      badges: [{ tone: "success", label: "完成 2" }],
    }, {
      storage,
      notify: true,
      toastContent: xssPayload,
      toastShow: (payload) => shown.push(payload),
    });
    assert.equal(shown.length, 1);
    assert.equal(typeof shown[0].content, "object");
    assert.equal(shown[0].content.tag, "span");
    assert.equal(shown[0].content.textContent, xssPayload);
    assert.equal(shown[0].content.children.length, 0);
    assert.equal(shown[0].content.innerHTML, "");
  } finally {
    globalThis.document = prevDoc;
  }
});

test("P1-1 regression: syncVerificationModeDisabled toggles HTML disabled attribute on ui-segmented-control", () => {
  const attrs = new Set();
  const fakeSegmented = {
    toggleAttribute(name, force) {
      if (force) attrs.add(name);
      else attrs.delete(name);
      return attrs.has(name);
    },
    hasAttribute(name) {
      return attrs.has(name);
    },
  };
  syncVerificationModeDisabled(fakeSegmented, true);
  assert.equal(fakeSegmented.hasAttribute("disabled"), true);
  syncVerificationModeDisabled(fakeSegmented, false);
  assert.equal(fakeSegmented.hasAttribute("disabled"), false);
});

test("P2-2 regression: resolveDropTarget does not fall back to stale activeTarget when drop has explicit coordinates in empty space", () => {
  const stale = { id: "previous-field" };
  const fresh = { id: "current-field" };
  assert.equal(resolveDropTarget({ x: 500, y: 500 }, stale, () => null), null);
  assert.equal(resolveDropTarget({ x: 100, y: 100 }, stale, () => fresh), fresh);
  assert.equal(resolveDropTarget(null, stale, () => null), stale);
  assert.equal(resolveDropTarget(undefined, stale, () => null), stale);
});

test("P2-3 regression: isSupportedImagePath rejects extensionless directory paths and unsupported extensions", () => {
  assert.equal(isSupportedImagePath("D:\\Photos\\sunset.jpg"), true);
  assert.equal(isSupportedImagePath("D:\\Photos\\banner.PNG"), true);
  assert.equal(isSupportedImagePath("/tmp/pic.webp"), true);
  assert.equal(isSupportedImagePath("D:\\Photos\\sample.jpeg"), true);
  assert.equal(isSupportedImagePath("D:\\Photos"), false);
  assert.equal(isSupportedImagePath("/tmp/my-folder"), false);
  assert.equal(isSupportedImagePath("D:\\my.folder\\sub"), false);
  assert.equal(isSupportedImagePath("D:\\Photos\\.png"), false);
  assert.equal(isSupportedImagePath("D:\\Photos\\live.heic"), false);
});

test("P2-4 regression: toolbox-history enforces icon class whitelist when deserializing localStorage", () => {
  const storage = createMemoryStorage();
  storage.setItem(TOOLBOX_HISTORY_KEY, JSON.stringify([
    { id: "1", tool: "batch-rename", title: "A", icon: "ri-edit-2-line injected-class" },
    { id: "2", tool: "unknown-tool", title: "B", icon: "<script>alert(1)</script>" },
    { id: "3", tool: "unknown-tool", title: "C", icon: "ri-shield-check-line" },
  ]));
  const tasks = loadRecentTasks(storage);
  assert.equal(tasks[0].icon, "ri-edit-2-line");
  assert.equal(tasks[1].icon, "ri-tools-line");
  assert.equal(tasks[2].icon, "ri-shield-check-line");
});

test("organize size bounds and image crop dimensions use allow-empty ui-stepper instead of native type=number inputs", () => {
  const organizeSrc = readFileSync(new URL("../src/js/features/file-toolbox/organize.js", import.meta.url), "utf8");
  const imagesSrc = readFileSync(new URL("../src/js/features/tool-images.js", import.meta.url), "utf8");

  assert.doesNotMatch(organizeSrc, /type=["']number["']/);
  assert.match(organizeSrc, /<ui-stepper[^>]*data-field="minimum"[^>]*allow-empty[^>]*placeholder="不限"/);
  assert.match(organizeSrc, /<ui-stepper[^>]*data-field="maximum"[^>]*allow-empty[^>]*placeholder="不限"/);
  assert.doesNotMatch(imagesSrc, /type=["']number["']/);
  assert.match(imagesSrc, /<ui-stepper[^>]*data-number="cropWidth"[^>]*allow-empty/);
  assert.match(imagesSrc, /<ui-stepper[^>]*data-number="cropHeight"[^>]*allow-empty/);
});
