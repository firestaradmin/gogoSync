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
  summarizeGitEditChanges,
} from "./git-status.js";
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
