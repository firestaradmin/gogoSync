import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { filterHomeProjects } from "../src/js/features/git-status.js";
import { createHomeFilterController, resetHomeFilterStateForTest } from "../src/js/features/home-filter-state.js";

const sampleProjects = [
  { id: "p1", name: "文档同步", localPath: "D:\\Docs", tags: ["测试", "制造"] },
  { id: "p2", name: "代码备份", localPath: "D:\\Code", tags: ["代码"] },
];
const sampleGitProjects = [
  { id: "g1", name: "gogoSync", localPath: "D:\\Repo\\gogoSync", status: { branch: "main" } },
];

test("主页类型与标签筛选在切离并重新挂载后保留，且筛选结果一致", () => {
  resetHomeFilterStateForTest();

  // 首次进入主页：选中「文件同步」+ 标签「测试」
  const firstMount = createHomeFilterController();
  assert.equal(firstMount.isHome, true);
  assert.equal(firstMount.getType(), "all");
  assert.equal(firstMount.selectedTags.size, 0);

  firstMount.setType("sync");
  firstMount.toggleTag("测试");

  // 模拟切离主页到其他页面后再次返回主页（重新调用 controller）
  const remountedHome = createHomeFilterController();
  assert.equal(remountedHome.getType(), "sync");
  assert.deepEqual([...remountedHome.selectedTags], ["测试"]);

  const filtered = filterHomeProjects({
    projects: sampleProjects,
    gitProjects: sampleGitProjects,
    typeFilter: remountedHome.getType(),
    selectedTags: remountedHome.selectedTags,
  });
  assert.deepEqual(filtered.visibleSync.map((p) => p.id), ["p1"]);
  assert.deepEqual(filtered.visibleGit, []);

  // 切换到「Git 仓库」会清空标签并保留类型记忆
  remountedHome.setType("git");
  const remountedGitHome = createHomeFilterController();
  assert.equal(remountedGitHome.getType(), "git");
  assert.equal(remountedGitHome.selectedTags.size, 0);
  const gitFiltered = filterHomeProjects({
    projects: sampleProjects,
    gitProjects: sampleGitProjects,
    typeFilter: remountedGitHome.getType(),
    selectedTags: remountedGitHome.selectedTags,
  });
  assert.deepEqual(gitFiltered.visibleSync, []);
  assert.deepEqual(gitFiltered.visibleGit.map((r) => r.id), ["g1"]);
});

test("主页记忆不污染置顶项目与同步项目视图", () => {
  resetHomeFilterStateForTest();

  const home = createHomeFilterController();
  home.setType("sync");
  home.toggleTag("测试");

  const pinnedView = createHomeFilterController({ pinnedOnly: true });
  assert.equal(pinnedView.isHome, false);
  assert.equal(pinnedView.getType(), "all");
  assert.equal(pinnedView.selectedTags.size, 0);
  pinnedView.setType("git");
  pinnedView.toggleTag("代码");

  const syncView = createHomeFilterController({ syncOnly: true });
  assert.equal(syncView.isHome, false);
  assert.equal(syncView.getType(), "sync");
  assert.equal(syncView.selectedTags.size, 0);
  syncView.setType("git"); // syncOnly 应始终保持 sync
  assert.equal(syncView.getType(), "sync");
  syncView.toggleTag("制造");

  // 返回主页后，主页自身记忆未被置顶/同步视图污染
  const homeAfter = createHomeFilterController();
  assert.equal(homeAfter.getType(), "sync");
  assert.deepEqual([...homeAfter.selectedTags], ["测试"]);
});

test("已删除或不存在的标签在返回主页时优雅回退且不空白假死", () => {
  resetHomeFilterStateForTest();

  const home = createHomeFilterController();
  home.setType("sync");
  home.toggleTag("已删除标签");
  home.toggleTag("测试");

  // 返回主页，项目列表已不再包含「已删除标签」，仅剩「测试」「代码」
  const remounted = createHomeFilterController();
  const changed = remounted.pruneMissingTags(new Map([["测试", "测试"], ["代码", "代码"]]));
  assert.equal(changed, true);
  assert.deepEqual([...remounted.selectedTags], ["测试"]);

  // 若剩余标签也全部被删除，回退为未选标签并展示全部同步项目
  const changedAll = remounted.pruneMissingTags(new Map([["代码", "代码"]]));
  assert.equal(changedAll, true);
  assert.equal(remounted.selectedTags.size, 0);

  const fallbackResult = filterHomeProjects({
    projects: sampleProjects,
    gitProjects: sampleGitProjects,
    typeFilter: remounted.getType(),
    selectedTags: remounted.selectedTags,
  });
  assert.deepEqual(fallbackResult.visibleSync.map((p) => p.id), ["p1", "p2"]);
  assert.deepEqual(fallbackResult.visibleGit, []);
});

test("home.js 在挂载时立即同步类型筛选芯片并在项目与标签都加载后才清理失效标签", () => {
  const homeSrc = readFileSync(new URL("../src/js/features/home.js", import.meta.url), "utf8");
  assert.match(homeSrc, /createHomeFilterController\(\{\s*pinnedOnly,\s*syncOnly\s*\}\)/);
  assert.match(homeSrc, /updateTypeChips\(\);\s*\r?\n\s*if\s*\(!ipc\.isDesktop\(\)\)/);
  assert.match(homeSrc, /projectsLoaded\s*&&\s*tagsLoaded\s*\?\s*filterState\.pruneMissingTags\(tags\)\s*:\s*false/);
});
