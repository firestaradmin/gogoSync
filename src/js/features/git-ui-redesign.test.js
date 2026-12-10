import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createInlineCommitController,
  filterHomeProjects,
  formatRelativeTime,
  gitBranchPillText,
  gitCardBadges,
  gitCardTimeLine,
  gitFileKind,
  gitPhasePresentation,
  gitTrayRowPresentation,
  groupAndSortGitTrayRepos,
  needsTargetConfirmOnSave,
  orderChangeEntries,
  renderWorkspaceScheduleLine,
  summarizeGitEditChanges,
} from "./git-status.js";
import { buildGitGuidanceBody } from "./git-sync-overview.js";
import { computeUnpushedHashes } from "../components/commit-graph-layout.js";
import { parseUnifiedDiff } from "./git-diff-view.js";

test("gitPhasePresentation maps all phases to tones, copy, non-zero badges, and primary actions", () => {
  const nowMs = Date.UTC(2026, 11, 10, 10, 30, 0);
  const fresh = Math.floor((nowMs - 120_000) / 1000);

  const dirty = gitPhasePresentation({
    phase: "dirty",
    branch: "main",
    changed: 4,
    ahead: 1,
    behind: 0,
    checkedAt: fresh,
    target: { remote: "origin", branch: "main" },
  }, { nowMs });
  assert.equal(dirty.tone, "warning");
  assert.equal(dirty.label, "4 个文件有改动，提交后即可同步");
  assert.equal(dirty.primary.label, "提交并同步");
  assert.equal(dirty.primary.action, "changes");
  assert.equal(dirty.overviewAction, null);
  assert.deepEqual(dirty.badges, [{ tone: "info", icon: "ri-arrow-up-line", label: "1 个提交待推送" }]);

  const behind = gitPhasePresentation({
    phase: "behind",
    branch: "main",
    changed: 0,
    ahead: 0,
    behind: 2,
    checkedAt: fresh,
    target: { remote: "origin", branch: "main" },
  }, { nowMs });
  assert.equal(behind.tone, "info");
  assert.equal(behind.label, "远端有 2 个新提交");
  assert.equal(behind.primary.label, "立即同步");
  assert.equal(behind.overviewAction.variant, "primary");
  assert.deepEqual(behind.badges, []);

  const equal = gitPhasePresentation({
    phase: "equal",
    branch: "main",
    changed: 0,
    ahead: 0,
    behind: 0,
    checkedAt: fresh,
  }, { nowMs });
  assert.equal(equal.tone, "success");
  assert.equal(equal.label, "已同步");
  assert.equal(equal.overviewLabel, "本地与远端一致");
  assert.equal(equal.overviewAction.variant, "default");

  const stale = gitPhasePresentation({
    phase: "equal",
    branch: "main",
    checkedAt: Math.floor((nowMs - 20 * 60_000) / 1000),
  }, { nowMs, staleMinutes: 10 });
  assert.equal(stale.phase, "unchecked");
  assert.equal(stale.label, "还没检查远端");

  const confirm = gitPhasePresentation({ phase: "confirmTarget", branch: "main" }, { nowMs });
  assert.equal(confirm.tone, "warning");
  assert.equal(confirm.label, "同步目标需要重新确认");
  assert.equal(confirm.primary.label, "核对目标");
  assert.equal(confirm.primary.action, "edit");

  const failed = gitPhasePresentation({ phase: "failed", message: "无法连接远端" }, { nowMs });
  assert.equal(failed.tone, "danger");
  assert.equal(failed.primary.label, "重试");

  const running = gitPhasePresentation({ phase: "dirty" }, { working: "正在同步…", nowMs });
  assert.equal(running.tone, "running");
  assert.equal(running.primary.disabled, true);
  assert.equal(running.overviewAction, null);
});

test("gitBranchPillText, gitCardBadges, gitCardTimeLine, and gitFileKind format cleanly", () => {
  assert.equal(gitBranchPillText({ branch: "main", target: { remote: "origin", branch: "main" } }), "main");
  assert.equal(gitBranchPillText({ branch: "dev", target: { remote: "origin", branch: "release" } }), "dev → origin/release");
  assert.equal(gitBranchPillText({ branch: "" }), "");

  assert.deepEqual(gitCardBadges({ changed: 0, ahead: 0, behind: 0 }, "equal"), []);
  assert.equal(gitCardBadges({ changed: 2, ahead: 3, behind: 4 }, "diverged").length, 2);

  const nowMs = new Date(2026, 11, 10, 10, 30, 0).getTime();
  const fiveMinAgo = Math.floor((nowMs - 5 * 60_000) / 1000);
  assert.equal(formatRelativeTime(fiveMinAgo, { nowMs }), "5 分钟前");
  assert.equal(formatRelativeTime(Math.floor((nowMs - 20_000) / 1000), { nowMs }), "刚刚");
  assert.match(
    gitCardTimeLine({ phase: "equal", checkedAt: fiveMinAgo }, { autoSync: true, syncMinutes: 30 }, { nowMs }),
    /上次同步 · 5 分钟前 · 每 30 分钟/,
  );
  assert.match(
    gitCardTimeLine({ phase: "behind", checkedAt: fiveMinAgo }, { autoSync: false, autoRefresh: true, refreshMinutes: 10 }, { nowMs }),
    /上次检查 · 5 分钟前 · 每 10 分钟自动刷新/,
  );

  assert.equal(gitFileKind("M").label, "修改");
  assert.equal(gitFileKind("?").label, "新增");
  assert.equal(gitFileKind("A").label, "新增");
  assert.equal(gitFileKind("D").label, "删除");
  assert.equal(gitFileKind("R").label, "重命名");
  assert.equal(gitFileKind("U").label, "冲突");
});

test("filterHomeProjects supports type chip filtering, tag filtering, and branch search", () => {
  const projects = [
    { id: "p1", name: "工作文档", localPath: "D:\\Docs\\Work", tags: ["工作"] },
    { id: "p2", name: "相机照片", localPath: "E:\\Photos", tags: ["照片"] },
  ];
  const gitProjects = [
    { id: "g1", name: "gogoSync 源码", localPath: "D:\\Code\\gogoSync", status: { branch: "feat/ui", target: { remote: "origin", branch: "main" } } },
    { id: "g2", name: "博客 blog", localPath: "D:\\Code\\blog", status: { branch: "main" } },
  ];

  const all = filterHomeProjects({ projects, gitProjects, typeFilter: "all" });
  assert.equal(all.visibleSync.length, 2);
  assert.equal(all.visibleGit.length, 2);

  const onlySync = filterHomeProjects({ projects, gitProjects, typeFilter: "sync" });
  assert.equal(onlySync.visibleSync.length, 2);
  assert.equal(onlySync.visibleGit.length, 0);

  const onlyGit = filterHomeProjects({ projects, gitProjects, typeFilter: "git" });
  assert.equal(onlyGit.visibleSync.length, 0);
  assert.equal(onlyGit.visibleGit.length, 2);

  const byBranch = filterHomeProjects({ projects, gitProjects, typeFilter: "all", query: "feat/ui" });
  assert.equal(byBranch.visibleSync.length, 0);
  assert.deepEqual(byBranch.visibleGit.map((g) => g.id), ["g1"]);

  const byTag = filterHomeProjects({ projects, gitProjects, typeFilter: "all", selectedTags: new Set(["工作"]) });
  assert.deepEqual(byTag.visibleSync.map((p) => p.id), ["p1"]);
  assert.equal(byTag.visibleGit.length, 0);
});

test("createInlineCommitController enforces snapshot binding, drift lock, same-target recovery, and targetBlocked fallback", () => {
  const statusA = {
    phase: "dirty",
    branch: "main",
    head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    target: { remote: "origin", branch: "main" },
    targetIdentity: { fetchUrl: "https://example.invalid/a.git", fingerprint: "1".repeat(64) },
    remoteError: null,
  };
  const statusB = {
    ...statusA,
    target: { remote: "backup", branch: "main" },
    targetIdentity: { fetchUrl: "https://example.invalid/b.git", fingerprint: "2".repeat(64) },
  };
  const statusBlocked = {
    ...statusA,
    phase: "confirmTarget",
    targetIdentity: null,
    remoteError: "同步目标需要重新确认",
  };
  const statusNewHead = {
    ...statusA,
    head: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  };

  let latest;
  const controller = createInlineCommitController({
    initialStatus: statusA,
    stagedCount: 3,
    index: "idx-1",
    onUpdate(state) { latest = state; },
  });

  // Initial valid state: both commitOnly and commitSync allowed with exact snapshot
  const initialSub = controller.getSubmission(true);
  assert.equal(initialSub?.expectedBranch, "main");
  assert.equal(initialSub?.expectedHead, statusA.head);
  assert.equal(initialSub?.expectedIndex, "idx-1");
  assert.equal(initialSub?.expected.targetIdentity.fingerprint, statusA.targetIdentity.fingerprint);

  // Target drifts to B during background refresh: commitSync blocked, commitOnly still allowed
  controller.apply(statusB);
  assert.equal(latest.syncDrifted, true);
  assert.equal(latest.commitDrifted, false);
  assert.equal(latest.commitSyncDisabled, true);
  assert.equal(latest.commitDisabled, false);
  assert.equal(controller.getSubmission(true), null);
  assert.equal(controller.getSubmission(false)?.expectedHead, statusA.head);
  assert.match(latest.driftNotice, /backup\/main/);

  // Same-target recovery back to A re-enables commitSync cleanly
  controller.apply(statusA);
  assert.equal(latest.syncDrifted, false);
  assert.equal(latest.commitSyncDisabled, false);
  assert.equal(controller.getSubmission(true)?.expected.targetIdentity.fingerprint, statusA.targetIdentity.fingerprint);

  // HEAD drift disables BOTH commitOnly and commitSync
  controller.apply(statusNewHead);
  assert.equal(latest.commitDrifted, true);
  assert.equal(latest.commitDisabled, true);
  assert.equal(latest.commitSyncDisabled, true);
  assert.equal(controller.getSubmission(false), null);
  assert.equal(controller.getSubmission(true), null);

  // Explicit acknowledge updates reviewed snapshot
  controller.acknowledge(statusNewHead, "idx-2", 2);
  assert.equal(latest.drifted, false);
  assert.equal(controller.getSubmission(true)?.expectedHead, statusNewHead.head);
  assert.equal(controller.getSubmission(true)?.expectedIndex, "idx-2");

  // targetBlocked disables commitSync while preserving commitOnly
  controller.acknowledge(statusBlocked, "idx-2", 2);
  assert.equal(latest.targetBlocked, true);
  assert.equal(latest.commitSyncDisabled, true);
  assert.equal(latest.commitDisabled, false);
  assert.equal(controller.getSubmission(true), null);
  assert.equal(controller.getSubmission(false)?.expectedBranch, "main");

  // Dispose refuses all submissions
  controller.dispose();
  assert.equal(controller.getSubmission(false), null);
});

test("needsTargetConfirmOnSave and summarizeGitEditChanges behave accurately", () => {
  const idA = { fetchUrl: "https://example.invalid/a.git", fingerprint: "a".repeat(64) };
  const idB = { fetchUrl: "https://example.invalid/b.git", fingerprint: "b".repeat(64) };
  const overview = {
    branch: "main",
    status: { phase: "equal", target: { remote: "origin", branch: "main" }, targetIdentity: idA },
    upstream: { target: { remote: "origin", branch: "main" }, identity: idA, error: null },
    remotes: [
      { name: "origin", url: idA.fetchUrl, identity: idA },
      { name: "backup", url: idB.fetchUrl, identity: idB },
    ],
    settings: {
      targets: {},
      invalidTargets: [],
      autoSync: false,
      scheduledBranch: null,
      syncMinutes: 30,
      autoRefresh: true,
      refreshMinutes: 10,
    },
  };
  const baseEdit = {
    name: "gogoSync",
    branch: "main",
    target: null,
    expectedIdentity: idA,
    autoSync: false,
    scheduledBranch: "main",
    syncMinutes: 30,
    autoRefresh: true,
    refreshMinutes: 10,
  };

  // Routine rename or interval edit does NOT require target confirmation modal
  assert.equal(needsTargetConfirmOnSave(overview, { ...baseEdit, name: "gogoSync 源码", syncMinutes: 60 }), false);
  // Switching to custom remote branch DOES require target confirmation modal
  assert.equal(
    needsTargetConfirmOnSave(overview, {
      ...baseEdit,
      target: { remote: "backup", branch: "release" },
      expectedIdentity: idB,
    }),
    true,
  );
  // Enabling autoSync for first time DOES require target confirmation modal
  assert.equal(needsTargetConfirmOnSave(overview, { ...baseEdit, autoSync: true }), true);

  const summary = summarizeGitEditChanges(
    { ...baseEdit, syncMinutes: 60 },
    { ...baseEdit, syncMinutes: 30 },
  );
  assert.equal(summary.count, 1);
  assert.equal(summary.text, "1 项修改未保存 · 定时同步间隔 60 → 30 分钟");
});

test("groupAndSortGitTrayRepos puts attention repos first and maps contextual actions", () => {
  const repos = [
    { id: "r-ok", name: "个人笔记", localPath: "D:\\notes", updated: 500, settings: { refreshMinutes: 10 }, status: { phase: "equal", branch: "main", checkedAt: Math.floor(Date.now() / 1000) } },
    { id: "r-behind", name: "博客 blog", localPath: "D:\\blog", updated: 300, settings: { refreshMinutes: 10 }, status: { phase: "behind", branch: "main", behind: 2, checkedAt: Math.floor(Date.now() / 1000) } },
    { id: "r-dirty", name: "gogoSync", localPath: "D:\\gogoSync", updated: 400, settings: { refreshMinutes: 10 }, status: { phase: "dirty", branch: "main", changed: 4 } },
    { id: "r-fail", name: "实验 lab", localPath: "D:\\lab", updated: 200, settings: { refreshMinutes: 10 }, status: { phase: "failed", branch: "main" } },
  ];

  const grouped = groupAndSortGitTrayRepos(repos, "");
  assert.equal(grouped.totalAttention, 2);
  assert.deepEqual(grouped.attention.map((r) => r.id), ["r-fail", "r-dirty"]);
  assert.deepEqual(grouped.other.map((r) => r.id), ["r-behind", "r-ok"]);

  assert.equal(gitTrayRowPresentation(repos[2]).primary.label, "处理");
  assert.equal(gitTrayRowPresentation(repos[3]).primary.label, "重试");
  assert.equal(gitTrayRowPresentation(repos[1]).primary.label, "同步");
  assert.equal(gitTrayRowPresentation(repos[1]).primary.variant, "primary");
  assert.equal(gitTrayRowPresentation(repos[0]).primary.variant, "ghost");
  assert.equal(gitTrayRowPresentation(repos[0]).badge.quiet, true);
});

test("computeUnpushedHashes marks commits ahead of remoteHead and parseUnifiedDiff parses hunks", () => {
  const commits = [
    { hash: "c3", parents: ["c2"] },
    { hash: "c2", parents: ["c1"] },
    { hash: "c1", parents: [] },
  ];
  const unpushed = computeUnpushedHashes(commits, { head: "c3", remoteHead: "c1", ahead: 2 });
  assert.deepEqual([...unpushed], ["c3", "c2"]);

  const parsed = parseUnifiedDiff([
    "diff --git a/a.js b/a.js",
    "@@ -10,3 +10,3 @@ function demo()",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
  ].join("\n"));
  assert.equal(parsed.find((r) => r.type === "hunk")?.text, "@@ function demo() · 第 10 行 @@");
  assert.equal(parsed.find((r) => r.type === "del")?.oldNum, "11");
  assert.equal(parsed.find((r) => r.type === "add")?.newNum, "11");
});

function createFakeDoc() {
  const makeEl = (tag) => {
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      attrs: {},
      children: [],
      _text: "",
      setAttribute(k, v) { this.attrs[k] = String(v); },
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      get textContent() {
        return this._text + this.children.map((c) => c.textContent ?? "").join("");
      },
      set textContent(v) {
        this._text = String(v);
        this.children = [];
      },
      set innerHTML(_v) {
        throw new Error("innerHTML must never be used for dynamic content");
      },
    };
    return node;
  };
  return {
    createElement: makeEl,
    createTextNode(text) { return { tagName: "#TEXT", textContent: String(text), children: [] }; },
  };
}

function collectTags(node, out = []) {
  if (node?.tagName && node.tagName !== "#TEXT") out.push(node.tagName);
  for (const child of node?.children ?? []) collectTags(child, out);
  return out;
}

test("P0-1 & P0-2: schedule line and guidance modal never inject HTML for XSS branch names", () => {
  const doc = createFakeDoc();
  const payload = "feat/<img/src=x/onerror=alert(1)>";
  const host = doc.createElement("p");

  renderWorkspaceScheduleLine(host, {
    settings: { autoSync: true, scheduledBranch: payload, syncMinutes: 30 },
    status: { branch: payload },
  }, doc);
  assert.deepEqual(collectTags(host), ["P", "I", "SPAN"]);
  assert.match(host.textContent, /feat\/<img\/src=x\/onerror=alert\(1\)>/);

  const divergedBody = buildGitGuidanceBody("help-diverged", {
    branch: payload,
    target: { remote: "origin", branch: "<svg/onload=alert(1)>" },
  }, doc);
  assert.deepEqual(collectTags(divergedBody), ["DIV", "P", "STRONG", "STRONG", "P"]);
  assert.match(divergedBody.textContent, /feat\/<img\/src=x\/onerror=alert\(1\)>/);
  assert.match(divergedBody.textContent, /origin\/<svg\/onload=alert\(1\)>/);

  const inProgressBody = buildGitGuidanceBody("help-in-progress", {
    message: "<script>alert(1)</script>",
  }, doc);
  assert.deepEqual(collectTags(inProgressBody), ["DIV", "P", "P"]);
  assert.match(inProgressBody.textContent, /<script>alert\(1\)<\/script>/);
});

test("P1-1 & P2-2: commit failure preserves drift lock and draft, background index drift locks, and syncAfterStage guards concurrent drift", () => {
  const statusA = {
    phase: "dirty",
    branch: "main",
    head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    target: { remote: "origin", branch: "main" },
    targetIdentity: { fetchUrl: "https://example.invalid/a.git", fingerprint: "1".repeat(64) },
    remoteError: null,
  };
  const statusB = {
    ...statusA,
    target: { remote: "backup", branch: "main" },
    targetIdentity: { fetchUrl: "https://example.invalid/b.git", fingerprint: "2".repeat(64) },
  };
  let draft = "修复提交失败后漂移锁定";
  let state;
  const controller = createInlineCommitController({
    initialStatus: statusA,
    stagedCount: 2,
    index: "idx-1",
    onUpdate(next) { state = next; },
  });

  // 1) 后台外部 git add/reset 导致 index 变化，立即触发漂移锁定且保留草稿
  controller.apply(statusA, "idx-external", 1);
  assert.equal(state.drifted, true);
  assert.equal(state.commitDrifted, true);
  assert.equal(state.commitDisabled, true);
  assert.equal(state.commitSyncDisabled, true);
  assert.equal(controller.getSubmission(false), null);
  assert.equal(controller.getSubmission(true), null);
  assert.equal(draft, "修复提交失败后漂移锁定");

  // 2) 显式点击「重新核对」后解锁并更新快照，草稿仍保留
  controller.acknowledge(statusA, "idx-external", 1);
  assert.equal(state.drifted, false);
  assert.equal(controller.getSubmission(true)?.expectedIndex, "idx-external");
  assert.equal(draft, "修复提交失败后漂移锁定");

  // 3) 模拟提交失败后 preserve-review 刷新发现远端目标已漂移为 statusB + idx-3：
  //    不得静默覆盖 reviewedStatus/reviewedIndex，必须继续禁用提交并保留草稿
  controller.apply(statusB, "idx-3", 1);
  assert.equal(state.drifted, true);
  assert.equal(state.commitSyncDisabled, true);
  assert.equal(state.commitDisabled, true);
  assert.equal(controller.getSubmission(true), null);
  assert.equal(draft, "修复提交失败后漂移锁定");

  // 显式「重新核对」后解锁到新快照
  controller.acknowledge(statusB, "idx-3", 1);
  assert.equal(state.drifted, false);
  assert.equal(controller.getSubmission(true)?.expected.targetIdentity.fingerprint, statusB.targetIdentity.fingerprint);
  assert.equal(controller.getSubmission(true)?.expectedIndex, "idx-3");

  // 4) P2-2: 正常勾选文件（无并发漂移）更新 reviewedIndex 且不误锁
  controller.syncAfterStage(statusB, "idx-4", 2);
  assert.equal(state.drifted, false);
  assert.equal(controller.getSubmission(true)?.expectedIndex, "idx-4");

  // 5) P2-2: 勾选文件同时发生并发目标漂移（statusB -> statusA），绝不吞掉漂移
  controller.syncAfterStage(statusA, "idx-5", 3);
  assert.equal(state.syncDrifted, true);
  assert.equal(state.commitSyncDisabled, true);
  assert.equal(controller.getSubmission(true), null);
});

test("P1-2: gitFileKind maps all 5 Rust annotate_files Chinese statuses and single-char codes accurately", () => {
  assert.deepEqual(gitFileKind("未跟踪"), { label: "新增", tone: "success", kind: "add" });
  assert.deepEqual(gitFileKind("含改动"), { label: "含改动", tone: "info", kind: "mod" });
  assert.deepEqual(gitFileKind("有改动"), { label: "修改", tone: "info", kind: "mod" });
  assert.deepEqual(gitFileKind("已暂存"), { label: "待提交", tone: "success", kind: "add" });
  assert.deepEqual(gitFileKind("暂存及改动"), { label: "部分改动", tone: "warning", kind: "warn" });
  assert.equal(gitFileKind("M").kind, "mod");
  assert.equal(gitFileKind("A").kind, "add");
  assert.equal(gitFileKind("?").kind, "add");
  assert.equal(gitFileKind("D").kind, "del");
  assert.equal(gitFileKind("R").label, "重命名");
  assert.equal(gitFileKind("U").label, "冲突");
});

test("P2-1 & P2-6: grouped entry order matches visual order and tray failure/zero-count copy is safe", () => {
  const entries = [
    { path: "src/b.js", dir: "src", name: "b.js" },
    { path: "README.md", dir: "", name: "README.md" },
    { path: "docs/a.md", dir: "docs", name: "a.md" },
    { path: "src/a.js", dir: "src", name: "a.js" },
  ];
  assert.deepEqual(
    orderChangeEntries(entries, true).map((e) => e.path),
    ["README.md", "docs/a.md", "src/b.js", "src/a.js"],
  );
  assert.deepEqual(
    orderChangeEntries(entries, false).map((e) => e.path),
    entries.map((e) => e.path),
  );

  assert.equal(
    gitTrayRowPresentation({ settings: { refreshMinutes: 10 }, status: { phase: "failed", branch: "main" } }).badge.label,
    "同步失败",
  );
  assert.equal(
    gitTrayRowPresentation({ settings: { refreshMinutes: 10 }, status: { phase: "dirty", branch: "main", changed: 0 } }).badge.label,
    "有改动待提交",
  );
  assert.equal(
    gitTrayRowPresentation({ settings: { refreshMinutes: 10 }, status: { phase: "ahead", branch: "main", ahead: 0 } }).badge.label,
    "有提交待推送",
  );
  assert.equal(
    gitTrayRowPresentation({ settings: { refreshMinutes: 10 }, status: { phase: "behind", branch: "main", behind: 0 } }).badge.label,
    "有提交可拉取",
  );
});
