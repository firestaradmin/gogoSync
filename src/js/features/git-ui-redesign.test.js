import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  mergeLocalStatusIntoOverview,
  needsTargetConfirmOnSave,
  orderChangeEntries,
  renderWorkspaceScheduleLine,
  summarizeGitEditChanges,
} from "./git-status.js";
import { buildGitGuidanceBody } from "./git-sync-overview.js";
import { computeUnpushedHashes } from "../components/commit-graph-layout.js";
import { createCommitGraph } from "../components/commit-graph.js";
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

test("final review P1-1: mergeLocalStatusIntoOverview preserves remote check fields only when context matches", () => {
  const idA = { fetchUrl: "https://example.com/a.git", fingerprint: "1".repeat(64) };
  const idB = { fetchUrl: "https://example.com/b.git", fingerprint: "2".repeat(64) };
  const prevStatus = {
    phase: "dirty",
    branch: "main",
    head: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    target: { remote: "origin", branch: "main" },
    targetIdentity: idA,
    remoteHead: "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222",
    ahead: 2,
    behind: 1,
    changed: 4,
    staged: 2,
    checkedAt: 1700000100,
    verifiedAt: 1700000050,
    remoteError: null,
    message: null,
  };
  const localFromChanges = {
    phase: "dirty",
    branch: "main",
    head: prevStatus.head,
    target: { remote: "origin", branch: "main" },
    targetIdentity: { ...idA },
    remoteHead: null,
    ahead: null,
    behind: null,
    changed: 4,
    staged: 3,
    checkedAt: null,
    verifiedAt: null,
    remoteError: null,
    message: null,
  };

  // (a) 同 branch/head/target/identity 下，完整保留原远端字段并更新本地 staged/changed
  const kept = mergeLocalStatusIntoOverview(prevStatus, localFromChanges);
  assert.equal(kept.staged, 3);
  assert.equal(kept.ahead, 2);
  assert.equal(kept.behind, 1);
  assert.equal(kept.remoteHead, prevStatus.remoteHead);
  assert.equal(kept.checkedAt, 1700000100);
  assert.equal(kept.verifiedAt, 1700000050);

  // 本地无改动时 Read::Changes 返回 phase:"unchecked"，若原状态为远端检查结果则保留 phase/message
  const prevAhead = { ...prevStatus, phase: "ahead", changed: 0, staged: 0, behind: 0, message: null };
  const cleanLocal = { ...localFromChanges, phase: "unchecked", changed: 0, staged: 0 };
  const keptClean = mergeLocalStatusIntoOverview(prevAhead, cleanLocal);
  assert.equal(keptClean.phase, "ahead");
  assert.equal(keptClean.ahead, 2);
  assert.equal(keptClean.checkedAt, 1700000100);

  // 新状态本身带有明确 0 值时不被旧值覆盖
  const freshRemote = mergeLocalStatusIntoOverview(prevStatus, {
    ...localFromChanges,
    ahead: 0,
    behind: 0,
    remoteHead: prevStatus.head,
    checkedAt: 1700000999,
    verifiedAt: 1700000999,
  });
  assert.equal(freshRemote.ahead, 0);
  assert.equal(freshRemote.behind, 0);
  assert.equal(freshRemote.checkedAt, 1700000999);

  // (b) HEAD 变化时绝不沿用旧远端字段
  const headChanged = mergeLocalStatusIntoOverview(prevStatus, {
    ...localFromChanges,
    head: "cccc3333cccc3333cccc3333cccc3333cccc3333",
  });
  assert.equal(headChanged.ahead, null);
  assert.equal(headChanged.behind, null);
  assert.equal(headChanged.remoteHead, null);
  assert.equal(headChanged.checkedAt, null);
  assert.equal(headChanged.verifiedAt, null);

  // targetIdentity 变化时绝不沿用旧远端字段
  const identityChanged = mergeLocalStatusIntoOverview(prevStatus, {
    ...localFromChanges,
    targetIdentity: idB,
  });
  assert.equal(identityChanged.ahead, null);
  assert.equal(identityChanged.remoteHead, null);
  assert.equal(identityChanged.checkedAt, null);

  // branch 或 target 变化时绝不沿用旧远端字段
  const targetChanged = mergeLocalStatusIntoOverview(prevStatus, {
    ...localFromChanges,
    target: { remote: "backup", branch: "main" },
  });
  assert.equal(targetChanged.ahead, null);
  assert.equal(targetChanged.checkedAt, null);
});

test("final review P1: dirty-to-clean preserves missingBranch when verified remoteHead is null and keeps regular dirty-to-clean phases", () => {
  const nowMs = Date.UTC(2026, 11, 10, 10, 30, 0);
  const fresh = Math.floor((nowMs - 60_000) / 1000);
  const idA = { fetchUrl: "https://example.com/a.git", fingerprint: "1".repeat(64) };
  const baseDirty = {
    phase: "dirty",
    branch: "feature/new-branch",
    head: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
    target: { remote: "origin", branch: "feature/new-branch" },
    targetIdentity: idA,
    changed: 2,
    staged: 1,
    checkedAt: fresh,
    verifiedAt: fresh,
    remoteError: null,
    message: null,
  };
  const cleanLocal = {
    phase: "unchecked",
    branch: "feature/new-branch",
    head: baseDirty.head,
    target: { remote: "origin", branch: "feature/new-branch" },
    targetIdentity: { ...idA },
    remoteHead: null,
    ahead: null,
    behind: null,
    changed: 0,
    staged: 0,
    checkedAt: null,
    verifiedAt: null,
    remoteError: null,
    message: null,
  };

  // 远端分支不存在：dirty + remoteHead: null + verifiedAt 非空 -> 脏转干净后应恢复为 missingBranch
  const missingBranchMerged = mergeLocalStatusIntoOverview(
    { ...baseDirty, remoteHead: null, ahead: 3, behind: 0 },
    cleanLocal,
  );
  assert.equal(missingBranchMerged.phase, "missingBranch");
  assert.equal(missingBranchMerged.remoteHead, null);
  assert.equal(missingBranchMerged.ahead, 3);
  assert.equal(missingBranchMerged.behind, 0);
  assert.equal(missingBranchMerged.checkedAt, fresh);
  assert.equal(missingBranchMerged.verifiedAt, fresh);

  const missingPresentation = gitPhasePresentation(missingBranchMerged, { nowMs });
  assert.equal(missingPresentation.phase, "missingBranch");
  assert.equal(missingPresentation.label, "远端还没有这个分支");
  assert.equal(missingPresentation.overviewAction?.label, "发布分支…");
  assert.equal(missingPresentation.overviewAction?.action, "publish");

  // 常规存在 remoteHead 的 dirty -> clean 路径无回归：ahead / behind / equal / diverged
  const remoteHead = "bbbb2222bbbb2222bbbb2222bbbb2222bbbb2222";
  for (const [ahead, behind, expectedPhase] of [
    [2, 0, "ahead"],
    [0, 3, "behind"],
    [0, 0, "equal"],
    [2, 1, "diverged"],
  ]) {
    const merged = mergeLocalStatusIntoOverview(
      { ...baseDirty, remoteHead, ahead, behind },
      cleanLocal,
    );
    assert.equal(merged.phase, expectedPhase);
    assert.equal(merged.remoteHead, remoteHead);
  }
});

test("final review P2-1: commit graph shows focus ring on initial Tab entry and suppresses only during pointer click", () => {
  const css = readFileSync(new URL("../../css/features/git-commit-graph.css", import.meta.url), "utf8");
  assert.match(
    css,
    /\.commit-graph:not\(\[data-focus-mode="pointer"\]\):focus-visible\s+\.commit-graph__row\[data-focused="true"\]/,
  );
  assert.doesNotMatch(css, /\.commit-graph\[data-focus-mode="keyboard"\]:focus-visible/);

  const prevDocument = globalThis.document;
  function makeNode(tag) {
    const attrs = new Map();
    const listeners = new Map();
    const node = {
      tagName: String(tag).toUpperCase(),
      className: "",
      id: "",
      title: "",
      tabIndex: 0,
      textContent: "",
      style: {},
      dataset: {},
      children: [],
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === "id") this.id = String(v);
        if (k === "data-focused") this.dataset.focused = String(v);
      },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      append(...items) {
        for (const item of items) {
          if (item?.tagName === "#FRAGMENT") this.children.push(...item.children);
          else if (item) this.children.push(item);
        }
      },
      replaceChildren(...items) {
        this.children = [];
        this.append(...items);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) fn({ preventDefault() {}, ...event });
      },
      focus() {},
      scrollIntoView() {},
      querySelector(selector) {
        const idMatch = /^#(.+)$/.exec(selector);
        if (!idMatch) return null;
        const targetId = idMatch[1];
        const stack = [...this.children];
        while (stack.length) {
          const cur = stack.shift();
          if (cur.id === targetId) return cur;
          if (cur.children?.length) stack.push(...cur.children);
        }
        return null;
      },
    };
    return node;
  }
  globalThis.document = {
    createElement: (tag) => makeNode(tag),
    createElementNS: (_ns, tag) => makeNode(tag),
    createDocumentFragment: () => makeNode("#FRAGMENT"),
  };

  try {
    const container = makeNode("div");
    createCommitGraph(container, {
      commits: [
        { hash: "a".repeat(40), parents: ["b".repeat(40)], date: "2026-12-10T10:00:00Z", author: "A", subject: "First", refs: [] },
        { hash: "b".repeat(40), parents: [], date: "2026-12-09T10:00:00Z", author: "B", subject: "Second", refs: [] },
      ],
      onSelect() {},
    });
    const viewport = container.children[0];
    const list = viewport.children[0];

    // Tab 初次进入时未设 pointer，且第 0 行 data-focused="true"，命中 :not([data-focus-mode="pointer"]):focus-visible
    assert.notEqual(viewport.dataset.focusMode, "pointer");
    assert.equal(list.children[0].dataset.focused, "true");

    // 鼠标按下/点击置为 pointer，抑制焦点环
    viewport.dispatch("pointerdown");
    assert.equal(viewport.dataset.focusMode, "pointer");

    // 键盘方向键切换为 keyboard 且移动焦点行
    viewport.dispatch("keydown", { key: "ArrowDown" });
    assert.equal(viewport.dataset.focusMode, "keyboard");
    assert.equal(list.children[1].dataset.focused, "true");

    // 失焦清除 focusMode，下次 Tab 切入立即恢复焦点环
    viewport.dispatch("pointerdown");
    assert.equal(viewport.dataset.focusMode, "pointer");
    viewport.dispatch("blur");
    assert.equal(viewport.dataset.focusMode, undefined);
  } finally {
    globalThis.document = prevDocument;
  }
});

test("sidebar sync-projects route sits above git-projects, debug builds register controls, and syncOnly omits Git UI", () => {
  const mainSrc = readFileSync(new URL("../main.js", import.meta.url), "utf8");
  const homeIdx = mainSrc.indexOf('path: "home"');
  const pinnedIdx = mainSrc.indexOf('path: "pinned-projects"');
  const syncIdx = mainSrc.indexOf('path: "sync-projects"');
  const gitIdx = mainSrc.indexOf('path: "git-projects"');
  assert.ok(homeIdx > 0 && pinnedIdx > homeIdx && syncIdx > pinnedIdx && gitIdx > syncIdx,
    "同步管理顺序应为 主页 → 置顶项目 → 同步项目 → Git 仓库");
  assert.match(mainSrc, /path:\s*"sync-projects"[\s\S]*?title:\s*"同步项目"[\s\S]*?navGroup:\s*"同步管理"[\s\S]*?icon:\s*"ri-folder-3-line"/);
  assert.match(mainSrc, /invoke\("is_debug_build"\)/);
  assert.match(mainSrc, /if\s*\(debugBuild\)\s*\{[\s\S]*?path:\s*"controls"/);

  const homeSrc = readFileSync(new URL("./home.js", import.meta.url), "utf8");
  assert.match(homeSrc, /syncOnly\s*\?\s*"添加同步项目"\s*:\s*"添加项目"/);
  assert.match(homeSrc, /syncOnly\s*\?\s*""\s*:\s*'<ui-chip-group id="filter-project-type"/);
  assert.match(homeSrc, /if\s*\(!syncOnly\)\s*\{[\s\S]*?gitProjectsChanged/);

  // syncOnly 等价于 typeFilter="sync"：只返回普通同步项目，不包含 Git 仓库
  const filtered = filterHomeProjects({
    projects: [{ id: "p1", name: "工作资料", localPath: "D:\\Docs", tags: ["工作"] }],
    gitProjects: [{ id: "g1", name: "gogoSync", localPath: "D:\\Code\\gogoSync", status: { branch: "main" } }],
    typeFilter: "sync",
    selectedTags: new Set(["工作"]),
    query: "工作",
  });
  assert.deepEqual(filtered.visibleSync.map((p) => p.id), ["p1"]);
  assert.deepEqual(filtered.visibleGit, []);
});

test("right-side content containers follow --surface-blur and suppress nested double-blur", () => {
  const fileBrowserCss = readFileSync(new URL("../../css/features/file-browser.css", import.meta.url), "utf8");
  const gitCss = readFileSync(new URL("../../css/features/git-projects.css", import.meta.url), "utf8");
  const toolboxCss = readFileSync(new URL("../../css/features/toolbox-workbench.css", import.meta.url), "utf8");
  const settingsCss = readFileSync(new URL("../../css/features/settings.css", import.meta.url), "utf8");

  assert.match(fileBrowserCss, /\.file-browser__panes\s*\{[^}]*backdrop-filter:\s*blur\(var\(--surface-blur/);
  assert.match(fileBrowserCss, /\.file-browser__crumbs\s*\{[^}]*backdrop-filter:\s*blur\(var\(--surface-blur/);
  assert.match(gitCss, /\.gs-split\s*\{[^}]*backdrop-filter:\s*blur\(var\(--surface-blur/);
  assert.match(gitCss, /\.gs-history-card,\s*\.gs-history-diff\s*\{[^}]*backdrop-filter:\s*blur\(var\(--surface-blur/);
  assert.match(toolboxCss, /\.gs-tool\s*\{[^}]*backdrop-filter:\s*blur\(var\(--surface-blur/);
  assert.match(toolboxCss, /\.gs-hub-tile\s*\{[^}]*backdrop-filter:\s*blur\(var\(--surface-blur/);
  assert.match(toolboxCss, /\.gs-tool ui-action-bar \.ui-action-bar__inner[\s\S]*?backdrop-filter:\s*none/);
  assert.match(settingsCss, /\.modal ui-panel > \.ui-panel[\s\S]*?backdrop-filter:\s*none/);
});
