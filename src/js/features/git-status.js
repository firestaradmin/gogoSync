const states = {
  unchecked: ["待检查远端", "ri-question-line", "neutral", "刷新可核对本地与远端分支。"],
  noTarget: ["未设置同步目标", "ri-settings-3-line", "warning", "编辑项目，为当前分支选择远端和分支。"],
  confirmTarget: ["同步目标需确认", "ri-error-warning-line", "warning", "原同步目标无效或远端地址身份无法核验，请在编辑项目中重新确认。"],
  detached: ["当前为分离 HEAD", "ri-git-branch-line", "warning", "检出本地分支后再同步。"],
  unborn: ["等待首个提交", "ri-git-commit-line", "warning", "先创建本地提交，或在 Git 中检出现有分支。"],
  inProgress: ["有 Git 操作待处理", "ri-git-merge-line", "warning", "完成当前 Git 操作后刷新。"],
  dirty: ["有文件待提交", "ri-file-edit-line", "warning", "核对改动并暂存要提交的文件。"],
  missingBranch: ["远端分支不存在", "ri-git-branch-line", "warning", "检查同步目标。要创建此分支，可使用发布分支。"],
  equal: ["上次检查已同步", "ri-check-line", "success", "上次检查时本地与远端提交一致。"],
  ahead: ["有提交待推送", "ri-upload-line", "warning", "可以推送现有本地提交。"],
  behind: ["有提交待拉取", "ri-download-line", "warning", "可以快进到远端提交。"],
  diverged: ["本地与远端已分叉", "ri-git-merge-line", "warning", "在 Git 中处理两侧历史后刷新。"],
  failed: ["检查或同步失败", "ri-error-warning-line", "error", "查看详情并重试。"],
};

export const gitProjectsChanged = "git-projects-changed";
export const gitOpenFromTray = "tray-popup-open-git-project";

export function effectiveGitPhase(status, staleMinutes = 10, nowMs = Date.now()) {
  let phase = status?.phase ?? "unchecked";
  const stale = status?.checkedAt && nowMs / 1000 - status.checkedAt > Math.max(staleMinutes, 1) * 60;
  if (["equal", "ahead", "behind", "diverged", "missingBranch"].includes(phase) && stale) phase = "unchecked";
  return phase;
}

export function gitOutcome(status, working, staleMinutes = 10) {
  const phase = effectiveGitPhase(status, staleMinutes);
  const [label, icon, tone, action] = working
    ? [working, "ri-loader-4-line ui-spin", "neutral", "等待当前 Git 操作完成。"]
    : states[phase] ?? states.unchecked;
  const details = [status?.message || action, status?.remoteError]
    .filter((value, index, list) => Boolean(value) && list.indexOf(value) === index);
  return { label, icon, tone, action: details.join("\n") };
}

export function gitTarget(status) {
  return status?.target ? `${status.target.remote}/${status.target.branch}` : "未设置";
}

export function gitCountSummary(status) {
  return `待提交 ${status?.changed ?? "—"} · 待推送 ${status?.ahead ?? "—"} · 待拉取 ${status?.behind ?? "—"}`;
}

export function gitChecked(status) {
  return status?.checkedAt ? `最近检查 · ${new Date(status.checkedAt * 1000).toLocaleString()}` : "尚未检查远端";
}

export function gitWorking(repo) {
  return repo.running ? (repo.checking ? "正在刷新…" : "正在处理…") : "";
}

export function gitNeedsAction(status) {
  return ["dirty", "noTarget", "confirmTarget", "inProgress", "diverged", "detached", "missingBranch", "unborn", "failed"].includes(status?.phase);
}

export function gitResultText(status) {
  const { label, action } = gitOutcome(status);
  return status.message || status.remoteError ? `${label} · ${action}` : label;
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function dayStart(date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/** 将秒级 Unix 时间戳或 ISO 字符串格式化为相对时间（如「刚刚」「3 分钟前」「今天 10:24」「昨天 21:10」）。 */
export function formatRelativeTime(timestamp, { nowMs = Date.now(), compact = false } = {}) {
  if (timestamp == null || timestamp === "") return "";
  const ms = typeof timestamp === "number"
    ? (timestamp < 1e12 ? timestamp * 1000 : timestamp)
    : Date.parse(timestamp);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.floor((nowMs - ms) / 1000);
  if (diffSec < 60 && diffSec >= -60) return "刚刚";
  if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;

  const date = new Date(ms);
  const now = new Date(nowMs);
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const dayDiff = Math.round((dayStart(now) - dayStart(date)) / 86_400_000);
  if (dayDiff === 0) {
    if (compact && diffSec >= 3600) return `${Math.floor(diffSec / 3600)} 小时前`;
    return `今天 ${hhmm}`;
  }
  if (dayDiff === 1) return compact ? "昨天" : `昨天 ${hhmm}`;
  if (dayDiff > 1 && dayDiff < 7) return `${dayDiff} 天前`;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日`;
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
}

/**
 * 安全渲染工作台定时同步提示行（纯 DOM API + textContent，严禁 innerHTML 拼接分支名）。
 */
export function renderWorkspaceScheduleLine(scheduleEl, overview, doc = document) {
  if (!overview) {
    scheduleEl.replaceChildren();
    return;
  }
  const { settings, status } = overview;
  const parts = [];
  if (settings?.autoSync) {
    const targetBranch = settings.scheduledBranch || status?.branch || "";
    parts.push(
      targetBranch === status?.branch
        ? `每 ${settings.syncMinutes} 分钟定时同步 ${targetBranch}`
        : `定时同步等候分支 ${targetBranch}`,
    );
  } else if (settings?.autoRefresh) {
    parts.push(`每 ${settings.refreshMinutes} 分钟自动刷新`);
  } else {
    parts.push("手动同步");
  }
  if (status?.checkedAt) {
    parts.push(`上次检查 ${formatRelativeTime(status.checkedAt)}`);
  }
  const icon = doc.createElement("i");
  icon.className = "ri-timer-line";
  icon.setAttribute("aria-hidden", "true");
  const text = doc.createElement("span");
  text.textContent = parts.join(" · ");
  scheduleEl.replaceChildren(icon, text);
}

/**
 * 按渲染模式（按文件夹分组 / 平铺）返回确定性的视觉顺序列表，供渲染与键盘导航共用。
 */
export function orderChangeEntries(entries = [], grouped = true) {
  if (!grouped) return entries.slice();
  const byDir = new Map();
  for (const entry of entries) {
    const key = entry.dir || ".";
    if (!byDir.has(key)) byDir.set(key, []);
    byDir.get(key).push(entry);
  }
  const sortedDirs = [...byDir.keys()].sort((a, b) => (a === "." ? -1 : b === "." ? 1 : a.localeCompare(b)));
  const ordered = [];
  for (const dir of sortedDirs) {
    for (const entry of byDir.get(dir)) ordered.push(entry);
  }
  return ordered;
}

/**
 * 统一映射 Git 文件状态（兼容后端 annotate_files() 中文状态与单字符 Git 状态码）。
 */
export function gitFileKind(code) {
  const raw = String(code || "").trim();
  const chineseMap = {
    "未跟踪": { label: "新增", tone: "success", kind: "add" },
    "含改动": { label: "含改动", tone: "info", kind: "mod" },
    "有改动": { label: "修改", tone: "info", kind: "mod" },
    "已暂存": { label: "待提交", tone: "success", kind: "add" },
    "暂存及改动": { label: "部分改动", tone: "warning", kind: "warn" },
  };
  if (Object.hasOwn(chineseMap, raw)) return chineseMap[raw];
  const ch = raw.toUpperCase().slice(0, 1);
  if (ch === "A" || ch === "?") return { label: "新增", tone: "success", kind: "add" };
  if (ch === "D") return { label: "删除", tone: "danger", kind: "del" };
  if (ch === "R" || ch === "C") return { label: "重命名", tone: "info", kind: "mod" };
  if (ch === "U") return { label: "冲突", tone: "danger", kind: "del" };
  return { label: "修改", tone: "info", kind: "mod" };
}

/** 副标题分支胶囊文案：同分支名仅显示本地分支，不同目标名时追加「branch → remote/branch」。 */
export function gitBranchPillText(status) {
  if (!status?.branch) return "";
  const target = status.target;
  if (target && target.branch && target.branch !== status.branch) {
    return `${status.branch} → ${target.remote}/${target.branch}`;
  }
  return status.branch;
}

/** 构造卡片非零徽章（最多 2 个，且不重复状态句已说明的维度）。 */
export function gitCardBadges(status, phase) {
  const badges = [];
  const ahead = Number(status?.ahead) || 0;
  const behind = Number(status?.behind) || 0;
  const changed = Number(status?.changed) || 0;
  if (phase !== "dirty" && changed > 0) {
    badges.push({ tone: "warning", icon: "ri-file-edit-line", label: `${changed} 个文件待提交` });
  }
  if (phase !== "ahead" && ahead > 0) {
    badges.push({ tone: "info", icon: "ri-arrow-up-line", label: `${ahead} 个提交待推送` });
  }
  if (phase !== "behind" && behind > 0) {
    badges.push({ tone: "info", icon: "ri-arrow-down-line", label: `${behind} 个可拉取` });
  }
  return badges.slice(0, 2);
}

/** 构造卡片底部时间与调度副行。 */
export function gitCardTimeLine(status, settings, { nowMs = Date.now(), working = "" } = {}) {
  const schedule = settings?.autoSync
    ? `每 ${settings.syncMinutes || 30} 分钟`
    : settings?.autoRefresh
      ? `每 ${settings.refreshMinutes || 10} 分钟自动刷新`
      : "手动同步";
  if (working) return schedule;
  const ts = status?.checkedAt || status?.verifiedAt;
  if (!ts) return `尚未检查远端 · ${schedule}`;
  const prefix = status?.phase === "equal" ? "上次同步" : "上次检查";
  return `${prefix} · ${formatRelativeTime(ts, { nowMs })} · ${schedule}`;
}

/**
 * 统一 §2.2 Git phase → 界面呈现映射，供卡片、工作台总览与托盘共用。
 * 返回：{ phase, tone, icon, label, hint, badges, primary: { label, icon, action, variant }, overviewAction }
 */
export function gitPhasePresentation(status, { working = "", staleMinutes = 10, nowMs = Date.now() } = {}) {
  if (working) {
    return {
      phase: "running",
      tone: "running",
      icon: "ri-loader-4-line ui-spin",
      label: working,
      hint: "等待当前 Git 操作完成。",
      badges: [],
      primary: { label: working, icon: "ri-loader-4-line ui-spin", action: "sync", variant: "default", disabled: true },
      overviewAction: null,
    };
  }
  const phase = effectiveGitPhase(status, staleMinutes, nowMs);
  const changed = Number(status?.changed) || 0;
  const ahead = Number(status?.ahead) || 0;
  const behind = Number(status?.behind) || 0;
  const detailText = [status?.message, status?.remoteError]
    .filter((value, index, list) => Boolean(value) && list.indexOf(value) === index)
    .join(" ");

  const map = {
    equal: {
      tone: "success",
      icon: "ri-checkbox-circle-line",
      label: "已同步",
      overviewLabel: "本地与远端一致",
      hint: status?.target ? `${gitTarget(status)} · 本地与远端提交一致` : "本地与远端提交一致",
      primary: { label: "立即同步", icon: "ri-refresh-line", action: "sync", variant: "default" },
      overviewAction: { label: "立即同步", icon: "ri-refresh-line", action: "sync", variant: "default" },
    },
    ahead: {
      tone: "info",
      icon: "ri-upload-2-line",
      label: ahead > 0 ? `${ahead} 个提交待推送` : "有提交待推送",
      hint: "同步时将本地提交推送到远端。",
      primary: { label: "立即同步", icon: "ri-refresh-line", action: "sync", variant: "default" },
      overviewAction: { label: "立即同步", icon: "ri-refresh-line", action: "sync", variant: "primary" },
    },
    behind: {
      tone: "info",
      icon: "ri-download-2-line",
      label: behind > 0 ? `远端有 ${behind} 个新提交` : "远端有新提交",
      hint: "同步时快进更新本地文件，不影响未提交内容。",
      primary: { label: "立即同步", icon: "ri-refresh-line", action: "sync", variant: "default" },
      overviewAction: { label: "立即同步", icon: "ri-refresh-line", action: "sync", variant: "primary" },
    },
    unchecked: {
      tone: "neutral",
      icon: "ri-question-line",
      label: "还没检查远端",
      hint: "刷新或立即同步会先核对本地与远端提交。",
      primary: { label: "立即同步", icon: "ri-refresh-line", action: "sync", variant: "default" },
      overviewAction: { label: "立即同步", icon: "ri-refresh-line", action: "sync", variant: "default" },
    },
    dirty: {
      tone: "warning",
      icon: "ri-file-edit-line",
      label: changed > 0 ? `${changed} 个文件有改动，提交后即可同步` : "有文件改动，提交后即可同步",
      hint: "勾选要提交的文件，填写说明后点击「提交并同步」。",
      primary: { label: "提交并同步", icon: "ri-git-commit-line", action: "changes", variant: "default" },
      overviewAction: null,
    },
    noTarget: {
      tone: "warning",
      icon: "ri-settings-4-line",
      label: "还没有同步目标",
      hint: status?.branch ? `为 ${status.branch} 选择要同步到的远端分支。` : "请先为当前分支设置同步目标。",
      primary: { label: "设置目标", icon: "ri-settings-4-line", action: "edit", variant: "default" },
      overviewAction: { label: "设置同步目标", icon: "ri-settings-4-line", action: "edit", variant: "primary" },
    },
    confirmTarget: {
      tone: "warning",
      icon: "ri-shield-keyhole-line",
      label: "同步目标需要重新确认",
      hint: detailText || "原同步目标已失效或远端地址发生变化，请重新核对后再写入。",
      primary: { label: "核对目标", icon: "ri-shield-check-line", action: "edit", variant: "default" },
      overviewAction: { label: "核对同步目标", icon: "ri-shield-check-line", action: "edit", variant: "primary" },
    },
    missingBranch: {
      tone: "warning",
      icon: "ri-git-branch-line",
      label: "远端还没有这个分支",
      hint: "可发布此分支到远端，或在项目设置中改选目标。",
      primary: { label: "发布分支…", icon: "ri-upload-cloud-2-line", action: "publish", variant: "default" },
      overviewAction: { label: "发布分支…", icon: "ri-upload-cloud-2-line", action: "publish", variant: "primary" },
    },
    diverged: {
      tone: "warning",
      icon: "ri-git-merge-line",
      label: "本地和远端都有新提交",
      hint: "需要先在 Git 工具中合并或变基，完成后点刷新。",
      primary: { label: "查看处理方法", icon: "ri-git-merge-line", action: "workspace", variant: "default" },
      overviewAction: { label: "了解处理方法", icon: "ri-question-line", action: "help-diverged", variant: "ghost" },
    },
    inProgress: {
      tone: "warning",
      icon: "ri-git-merge-line",
      label: "Git 有未完成的合并或变基",
      hint: detailText || "请在 Git 工具中完成或中止当前操作后刷新。",
      primary: { label: "查看详情", icon: "ri-information-line", action: "workspace", variant: "default" },
      overviewAction: { label: "了解处理方法", icon: "ri-question-line", action: "help-in-progress", variant: "ghost" },
    },
    detached: {
      tone: "warning",
      icon: "ri-git-branch-line",
      label: "当前不在任何分支上",
      hint: "请先通过「分支与远端」切换回本地分支后再同步。",
      primary: { label: "查看详情", icon: "ri-git-branch-line", action: "workspace", variant: "default" },
      overviewAction: { label: "切换分支…", icon: "ri-git-branch-line", action: "switch-branch", variant: "default" },
    },
    unborn: {
      tone: "warning",
      icon: "ri-git-commit-line",
      label: "还没有任何提交",
      hint: "勾选文件并创建首个提交，或切换至已有分支。",
      primary: { label: "去提交", icon: "ri-git-commit-line", action: "changes", variant: "default" },
      overviewAction: { label: "去提交", icon: "ri-git-commit-line", action: "changes", variant: "primary" },
    },
    failed: {
      tone: "danger",
      icon: "ri-wifi-off-line",
      label: "检查或同步失败",
      hint: detailText || "远端连接或同步失败，请稍后重试。",
      primary: { label: "重试", icon: "ri-refresh-line", action: "sync", variant: "default" },
      overviewAction: { label: "重试", icon: "ri-refresh-line", action: "sync", variant: "primary" },
    },
  };

  const entry = map[phase] ?? map.unchecked;
  return {
    phase,
    tone: entry.tone,
    icon: entry.icon,
    label: entry.label,
    overviewLabel: entry.overviewLabel || entry.label,
    hint: entry.hint,
    badges: gitCardBadges(status, phase),
    primary: { ...entry.primary, disabled: false },
    overviewAction: entry.overviewAction ? { ...entry.overviewAction } : null,
  };
}

/** 主页筛选逻辑：结合类型胶囊（all | sync | git）、标签与搜索词过滤普通项目与 Git 仓库。 */
export function filterHomeProjects({
  projects = [],
  gitProjects = [],
  typeFilter = "all",
  selectedTags = new Set(),
  query = "",
  gitMatches,
}) {
  const normalizedQuery = String(query || "").trim().toLowerCase();
  const hasTags = selectedTags && selectedTags.size > 0;
  const visibleSync = typeFilter === "git"
    ? []
    : projects.filter((project) => {
      const tags = (project.tags ?? []).map((value) => value.toLowerCase());
      return (!hasTags || tags.some((tag) => selectedTags.has(tag)))
        && (!normalizedQuery || [project.name.toLowerCase(), project.localPath.toLowerCase(), ...tags]
          .some((value) => value.includes(normalizedQuery)));
    });
  const matcher = gitMatches ?? ((repo, q) => [
    repo.name,
    repo.localPath,
    repo.status?.branch,
    repo.status?.target?.remote,
    repo.status?.target?.branch,
    "git",
  ].some((value) => value?.toLowerCase().includes(q)));
  // 第一期 Git 仓库尚无标签字段：仅当选择了「Git 仓库」类型或未勾选标签时显示 Git 仓库
  const visibleGit = typeFilter === "sync" || (hasTags && typeFilter !== "git")
    ? []
    : gitProjects.filter((repo) => !normalizedQuery || matcher(repo, normalizedQuery));
  return { visibleSync, visibleGit };
}

/** 托盘 Git 分页：分组（需要处理置顶 + 其他仓库）与排序。 */
export function groupAndSortGitTrayRepos(repos = [], query = "") {
  const normalizedQuery = String(query || "").trim().toLowerCase();
  const matched = repos.filter((repo) => !normalizedQuery || [
    repo.name,
    repo.localPath,
    repo.status?.branch,
    repo.status?.target?.remote,
    repo.status?.target?.branch,
  ].some((value) => value?.toLowerCase().includes(normalizedQuery)));

  const attentionPriority = {
    failed: 0,
    confirmTarget: 1,
    dirty: 2,
    diverged: 3,
    inProgress: 4,
    noTarget: 5,
    missingBranch: 6,
    detached: 7,
    unborn: 8,
  };
  const otherPriority = {
    behind: 0,
    ahead: 1,
    unchecked: 2,
    equal: 3,
  };

  const attention = [];
  const other = [];
  for (const repo of matched) {
    if (gitNeedsAction(repo.status)) attention.push(repo);
    else other.push(repo);
  }
  attention.sort((a, b) => {
    const pa = attentionPriority[a.status?.phase] ?? 99;
    const pb = attentionPriority[b.status?.phase] ?? 99;
    if (pa !== pb) return pa - pb;
    return (Number(b.updated) || 0) - (Number(a.updated) || 0);
  });
  other.sort((a, b) => {
    const pa = otherPriority[a.status?.phase] ?? 99;
    const pb = otherPriority[b.status?.phase] ?? 99;
    if (pa !== pb) return pa - pb;
    return (Number(b.updated) || 0) - (Number(a.updated) || 0);
  });
  return {
    attention,
    other,
    totalAttention: repos.filter((repo) => gitNeedsAction(repo.status)).length,
  };
}

/** 托盘 Git 行展示模型：徽章 + 副信息 + 唯一情境按钮（处理 / 重试 / 同步）。 */
export function gitTrayRowPresentation(repo, { working = "", nowMs = Date.now() } = {}) {
  const status = repo.status;
  const staleMinutes = repo.settings?.refreshMinutes ?? 10;
  if (working) {
    return {
      badge: { tone: "running", icon: "", label: working, quiet: false },
      meta: status?.branch || "",
      primary: { label: "同步", variant: "ghost", action: "sync", disabled: true },
    };
  }
  const phase = effectiveGitPhase(status, staleMinutes, nowMs);
  const changed = Number(status?.changed) || 0;
  const ahead = Number(status?.ahead) || 0;
  const behind = Number(status?.behind) || 0;
  const relTime = status?.checkedAt ? formatRelativeTime(status.checkedAt, { nowMs, compact: true }) : "";
  const branch = status?.branch || "";

  switch (phase) {
    case "dirty":
      return {
        badge: { tone: "warning", icon: "ri-file-edit-line", label: changed > 0 ? `${changed} 个待提交` : "有改动待提交", quiet: false },
        meta: branch || relTime,
        primary: { label: "处理", variant: "default", action: "open-changes", disabled: false },
      };
    case "failed":
      return {
        badge: { tone: "danger", icon: "ri-error-warning-line", label: "同步失败", quiet: false },
        meta: relTime || branch,
        primary: { label: "重试", variant: "default", action: "sync", disabled: false },
      };
    case "confirmTarget":
      return {
        badge: { tone: "warning", icon: "ri-shield-keyhole-line", label: "目标需确认", quiet: false },
        meta: branch || relTime,
        primary: { label: "处理", variant: "default", action: "open-edit", disabled: false },
      };
    case "noTarget":
      return {
        badge: { tone: "warning", icon: "ri-settings-4-line", label: "未设目标", quiet: false },
        meta: branch,
        primary: { label: "处理", variant: "default", action: "open-edit", disabled: false },
      };
    case "diverged":
      return {
        badge: { tone: "warning", icon: "ri-git-merge-line", label: "两端分叉", quiet: false },
        meta: branch || relTime,
        primary: { label: "处理", variant: "default", action: "open-git", disabled: false },
      };
    case "inProgress":
      return {
        badge: { tone: "warning", icon: "ri-git-merge-line", label: "操作未完成", quiet: false },
        meta: branch,
        primary: { label: "处理", variant: "default", action: "open-git", disabled: false },
      };
    case "missingBranch":
      return {
        badge: { tone: "warning", icon: "ri-git-branch-line", label: "远端无分支", quiet: false },
        meta: branch,
        primary: { label: "处理", variant: "default", action: "open-git", disabled: false },
      };
    case "detached":
      return {
        badge: { tone: "warning", icon: "ri-git-branch-line", label: "分离 HEAD", quiet: false },
        meta: relTime,
        primary: { label: "处理", variant: "default", action: "open-git", disabled: false },
      };
    case "unborn":
      return {
        badge: { tone: "warning", icon: "ri-git-commit-line", label: "暂无提交", quiet: false },
        meta: branch,
        primary: { label: "处理", variant: "default", action: "open-changes", disabled: false },
      };
    case "behind":
      return {
        badge: { tone: "info", icon: "ri-arrow-down-line", label: behind > 0 ? `${behind} 个可拉取` : "有提交可拉取", quiet: false },
        meta: relTime || branch,
        primary: { label: "同步", variant: "primary", action: "sync", disabled: false },
      };
    case "ahead":
      return {
        badge: { tone: "info", icon: "ri-arrow-up-line", label: ahead > 0 ? `${ahead} 个待推送` : "有提交待推送", quiet: false },
        meta: relTime || branch,
        primary: { label: "同步", variant: "primary", action: "sync", disabled: false },
      };
    case "equal":
      return {
        badge: { tone: "success", icon: "ri-checkbox-circle-line", label: "已同步", quiet: true },
        meta: relTime ? `· ${relTime}` : branch,
        primary: { label: "同步", variant: "ghost", action: "sync", disabled: false },
      };
    default:
      return {
        badge: { tone: "neutral", icon: "ri-question-line", label: "还没检查", quiet: true },
        meta: branch,
        primary: { label: "同步", variant: "ghost", action: "sync", disabled: false },
      };
  }
}

export function buildAddGitProjectArgs({ mode, name, directory, url }) {
  const trimmedName = String(name ?? "").trim();
  const rawUrl = String(url ?? "");
  if (!directory) throw new Error("请选择本地目录。");
  if (mode === "clone" && (!trimmedName || !rawUrl.trim())) {
    throw new Error("请填写文件夹名称和远端地址。");
  }
  return { mode, name: trimmedName, directory, url: mode === "clone" ? rawUrl : null };
}

export function buildAddRemoteAction({ name, url }) {
  const trimmedName = String(name ?? "").trim();
  const rawUrl = String(url ?? "");
  if (!trimmedName || !rawUrl.trim()) {
    throw new Error("请填写远端名称和远端地址。");
  }
  return { kind: "addRemote", name: trimmedName, url: rawUrl };
}

export function gitTargetBlocked(status) {
  return status?.phase === "confirmTarget"
    || Boolean(status?.remoteError)
    || Boolean(status?.target && !status?.targetIdentity);
}

export function gitChangesCommitState(status, stagedCount) {
  const canEdit = !["inProgress", "detached"].includes(status?.phase);
  const targetBlocked = gitTargetBlocked(status);
  const commitDisabled = !canEdit || !stagedCount;
  const commitSyncDisabled = commitDisabled || targetBlocked;
  const notice = status?.phase === "inProgress"
    ? status?.message || ""
    : status?.remoteError || "";
  return {
    canEdit,
    targetBlocked,
    commitDisabled,
    commitSyncDisabled,
    notice,
    commitScope: `提交暂存区中的 ${stagedCount} 个文件到「${status?.branch ?? ""}」。`,
    commitSyncScope: `提交暂存区中的 ${stagedCount} 个文件到「${status?.branch ?? ""}」。 随后尝试同步至 ${gitTarget(status)} · ${status?.targetIdentity?.fetchUrl ?? "未设置地址"}。`,
  };
}

export function resolveEditCandidateIdentity(overview, source, remoteName) {
  if (!overview?.branch) return null;
  if (source === "custom") {
    return overview.remotes?.find(item => item.name === remoteName)?.identity ?? null;
  }
  return overview.upstream?.identity ?? null;
}

export function canSaveGitProjectEdit(overview, selected) {
  if (!overview || !selected?.name) return false;
  const branch = overview.branch ?? "";
  const wasAutoSync = Boolean(overview.settings?.autoSync);
  const effectiveScheduledBranch = selected.scheduledBranch || branch;
  if (selected.autoSync) {
    if (!effectiveScheduledBranch) return false;
    if (!wasAutoSync && effectiveScheduledBranch !== branch) return false;
  }
  const existingTarget = branch && Object.hasOwn(overview.settings?.targets ?? {}, branch)
    ? overview.settings.targets[branch]
    : null;
  const invalidExplicit = Boolean(branch && overview.settings?.invalidTargets?.includes(branch));
  if (selected.target) {
    if (!selected.target.remote || !selected.target.branch) return false;
    if (selected.expectedIdentity) return true;
    const keepingExistingTarget = Boolean(
      existingTarget
      && existingTarget.remote === selected.target.remote
      && existingTarget.branch === selected.target.branch,
    );
    return keepingExistingTarget && !selected.autoSync;
  }
  const upstream = overview.upstream ?? null;
  const scheduledHere = Boolean(
    selected.autoSync && effectiveScheduledBranch === branch,
  );
  if (upstream && !upstream.identity && (scheduledHere || invalidExplicit)) return false;
  return true;
}

/** 判断保存 Git 项目设置时是否会改变写入目标，从而需要先弹出目标核对确认框。 */
export function needsTargetConfirmOnSave(overview, selected) {
  if (!overview || !selected || !canSaveGitProjectEdit(overview, selected)) return false;
  const branch = overview.branch ?? "";
  const settings = overview.settings ?? {};
  const existingExplicit = branch && Object.hasOwn(settings.targets ?? {}, branch)
    ? settings.targets[branch]
    : null;
  const invalidExplicit = Boolean(branch && settings.invalidTargets?.includes(branch));
  const confirmPhase = overview.status?.phase === "confirmTarget";

  // 停用定时同步且未更换显式目标，不弹目标确认框（保证无核验时仅关闭定时同步顺畅）
  const sameExplicit = Boolean(
    existingExplicit
    && selected.target
    && existingExplicit.remote === selected.target.remote
    && existingExplicit.branch === selected.target.branch,
  );
  const targetChanged = Boolean(
    (Boolean(existingExplicit) !== Boolean(selected.target))
    || (existingExplicit && selected.target && !sameExplicit),
  );
  const effectiveTarget = selected.target ?? overview.upstream?.target ?? null;

  // 1) 正在重新确认失效/需确认目标，且选择了可核验的新/当前目标
  if ((invalidExplicit || confirmPhase) && effectiveTarget && selected.expectedIdentity) {
    if (targetChanged || selected.autoSync || !sameExplicit) return true;
    if (selected.expectedIdentity && (invalidExplicit || confirmPhase)) return true;
  }
  // 2) 改选了目标来源或远端分支
  if (targetChanged && effectiveTarget) return true;
  // 3) 首次开启 / 重新启用定时同步，或开启状态下变更定时分支
  const enablingAutoSync = !settings.autoSync && Boolean(selected.autoSync);
  const scheduledChanged = Boolean(selected.autoSync)
    && (selected.scheduledBranch || branch) !== (settings.scheduledBranch || branch);
  if ((enablingAutoSync || scheduledChanged) && effectiveTarget) return true;

  return false;
}

/** 生成设置页底部操作栏的未保存摘要文案。 */
export function summarizeGitEditChanges(baseline, current) {
  if (!baseline || !current) return { count: 0, text: "" };
  const diffs = [];
  if (baseline.name !== current.name) diffs.push("项目名称");
  const baseTarget = baseline.target ? `${baseline.target.remote}/${baseline.target.branch}` : "跟随 Git 上游";
  const nextTarget = current.target ? `${current.target.remote}/${current.target.branch}` : "跟随 Git 上游";
  if (baseTarget !== nextTarget) diffs.push(`同步目标 → ${nextTarget}`);
  if (baseline.autoSync !== current.autoSync) {
    diffs.push(current.autoSync ? "开启定时同步" : "关闭定时同步");
  } else if (baseline.syncMinutes !== current.syncMinutes) {
    diffs.push(`定时同步间隔 ${baseline.syncMinutes} → ${current.syncMinutes} 分钟`);
  }
  if (baseline.scheduledBranch !== current.scheduledBranch) {
    diffs.push(`定时分支 → ${current.scheduledBranch || "当前分支"}`);
  }
  if (baseline.autoRefresh !== current.autoRefresh) {
    diffs.push(current.autoRefresh ? "开启自动刷新" : "关闭自动刷新");
  } else if (baseline.refreshMinutes !== current.refreshMinutes) {
    diffs.push(`自动刷新间隔 ${baseline.refreshMinutes} → ${current.refreshMinutes} 分钟`);
  }
  if (!diffs.length) return { count: 0, text: "" };
  const preview = diffs.length === 1 ? diffs[0] : diffs.slice(0, 2).join("、") + (diffs.length > 2 ? " 等" : "");
  return { count: diffs.length, text: `${diffs.length} 项修改未保存 · ${preview}` };
}

export function sameCommitExpectation(a, b, sync) {
  if ((a?.branch ?? "") !== (b?.branch ?? "")) return false;
  if ((a?.head ?? null) !== (b?.head ?? null)) return false;
  if (!sync) return true;
  if ((a?.target?.remote ?? null) !== (b?.target?.remote ?? null)) return false;
  if ((a?.target?.branch ?? null) !== (b?.target?.branch ?? null)) return false;
  if ((a?.targetIdentity?.fingerprint ?? null) !== (b?.targetIdentity?.fingerprint ?? null)) return false;
  if ((a?.targetIdentity?.fetchUrl ?? null) !== (b?.targetIdentity?.fetchUrl ?? null)) return false;
  return true;
}

const REMOTE_CHECK_PHASES = new Set(["equal", "ahead", "behind", "diverged", "missingBranch", "failed"]);

/**
 * 将 Read::Changes 返回的 local_status 合并进总览 status：
 * Rust 的 local_status 不访问远端，ahead/behind/remoteHead/checkedAt/verifiedAt 恒为 null，
 * 且无本地改动时 phase 停留在 "unchecked"。
 * 当分支、HEAD、目标、目标身份及远端错误一致时，保留原 overview.status 的远端检查快照字段；
 * 一旦分支、HEAD、目标或目标身份实际变化，则不沿用旧远端字段。
 */
export function mergeLocalStatusIntoOverview(prevStatus, nextStatus) {
  if (!nextStatus) return prevStatus ?? null;
  if (!prevStatus) return nextStatus;
  if (!sameCommitExpectation(prevStatus, nextStatus, true)) return nextStatus;
  if ((prevStatus.remoteError ?? null) !== (nextStatus.remoteError ?? null)) return nextStatus;

  const merged = {
    ...nextStatus,
    ahead: nextStatus.ahead ?? prevStatus.ahead ?? null,
    behind: nextStatus.behind ?? prevStatus.behind ?? null,
    remoteHead: nextStatus.remoteHead ?? prevStatus.remoteHead ?? null,
    checkedAt: nextStatus.checkedAt ?? prevStatus.checkedAt ?? null,
    verifiedAt: nextStatus.verifiedAt ?? prevStatus.verifiedAt ?? null,
  };

  if (nextStatus.checkedAt == null && nextStatus.phase === "unchecked" && (nextStatus.changed ?? 0) === 0 && !nextStatus.remoteError) {
    if (REMOTE_CHECK_PHASES.has(prevStatus.phase)) {
      merged.phase = prevStatus.phase;
      if (merged.message == null && prevStatus.message != null) {
        merged.message = prevStatus.message;
      }
    } else if (prevStatus.phase === "dirty" && merged.checkedAt != null) {
      if (merged.verifiedAt != null && merged.remoteHead == null) {
        merged.phase = "missingBranch";
      } else if (merged.ahead != null && merged.behind != null) {
        merged.phase = merged.ahead > 0 && merged.behind > 0
          ? "diverged"
          : merged.ahead > 0
            ? "ahead"
            : merged.behind > 0
              ? "behind"
              : "equal";
      }
    }
  }
  return merged;
}

/**
 * 内联提交区状态与安全快照控制器（完整保留 f7e818f 的快照核对、漂移禁用与草稿保留约束）。
 * - 固定记录用户核对时看到的 reviewedStatus 与 reviewedIndex；
 * - 后台刷新仅对比不静默覆盖 reviewedStatus：若分支/HEAD/暂存区变化，同时禁用「仅提交」与「提交并同步」；
 *   若仅同步目标或地址身份变化，禁用「提交并同步」并给出就地提示；若恢复回同一目标身份则自动解除漂移；
 * - 调用 acknowledge(nextStatus, nextIndex, nextStagedCount) 显式重新核对后更新快照，同时不清空草稿。
 */
export function createInlineCommitController({
  initialStatus,
  stagedCount = 0,
  index = null,
  onUpdate,
}) {
  let reviewedStatus = initialStatus;
  let reviewedIndex = index;
  let currentStatus = initialStatus;
  let currentIndex = index;
  let currentStagedCount = stagedCount;
  let disposed = false;

  function compute() {
    const pageState = gitChangesCommitState(currentStatus, currentStagedCount);
    const sameIndex = reviewedIndex == null || currentIndex == null || reviewedIndex === currentIndex;
    const commitSame = sameIndex && sameCommitExpectation(reviewedStatus, currentStatus, false);
    const syncSame = sameIndex && sameCommitExpectation(reviewedStatus, currentStatus, true);
    const commitDrifted = !commitSame;
    const syncDrifted = !syncSame;
    const commitDisabled = disposed || pageState.commitDisabled || commitDrifted;
    const commitSyncDisabled = disposed || pageState.commitSyncDisabled || syncDrifted;

    let driftNotice = "";
    if (!sameIndex) {
      driftNotice = "待提交文件已变化，请重新核对后再提交。";
    } else if (commitDrifted) {
      driftNotice = "当前分支或 HEAD 已变化，请核对后再提交。";
    } else if (syncDrifted) {
      const nextDesc = currentStatus?.target
        ? `${gitTarget(currentStatus)}（${currentStatus?.targetIdentity?.fetchUrl ?? "地址未核验"}）`
        : "未设置同步目标";
      driftNotice = `同步目标已变化为 ${nextDesc}，请核对后再提交。`;
    }

    const branchName = reviewedStatus?.branch || "";
    const targetName = reviewedStatus?.target ? gitTarget(reviewedStatus) : "";
    let scopeText = "";
    if (!pageState.canEdit) {
      scopeText = currentStatus?.phase === "detached"
        ? "当前不在任何分支上，请先切换分支。"
        : (currentStatus?.message || "请先完成当前 Git 操作。");
    } else if (!currentStagedCount) {
      scopeText = "请先勾选要纳入本次提交的文件。";
    } else if (pageState.targetBlocked || !targetName) {
      scopeText = `提交 ${currentStagedCount} 个文件到 ${branchName}（仅本地提交）`;
    } else {
      scopeText = `提交 ${currentStagedCount} 个文件到 ${branchName}，随后推送到 ${targetName}`;
    }

    return {
      canEdit: pageState.canEdit,
      targetBlocked: pageState.targetBlocked,
      stagedCount: currentStagedCount,
      commitDrifted,
      syncDrifted,
      drifted: commitDrifted || syncDrifted,
      commitDisabled,
      commitSyncDisabled,
      driftNotice,
      notice: driftNotice || pageState.notice,
      scopeText,
      reviewedStatus,
      currentStatus,
    };
  }

  function emit() {
    const view = compute();
    onUpdate?.(view);
    return view;
  }

  return {
    getState: () => compute(),
    isDisposed: () => disposed,
    apply(nextStatus, nextIndex = currentIndex, nextStagedCount = currentStagedCount) {
      if (disposed) return compute();
      currentStatus = nextStatus;
      currentIndex = nextIndex;
      currentStagedCount = nextStagedCount;
      return emit();
    },
    acknowledge(nextStatus = currentStatus, nextIndex = currentIndex, nextStagedCount = currentStagedCount) {
      if (disposed) return compute();
      reviewedStatus = nextStatus;
      reviewedIndex = nextIndex;
      currentStatus = nextStatus;
      currentIndex = nextIndex;
      currentStagedCount = nextStagedCount;
      return emit();
    },
    /**
     * 供用户主动勾选/取消勾选（stage/unstage）后调用：
     * 仅当分支、HEAD 与同步目标身份均未发生并发漂移时更新 reviewedIndex；
     * 若存在并发漂移，则保持 reviewedStatus/reviewedIndex 不变并立即锁定提交。
     */
    syncAfterStage(nextStatus, nextIndex, nextStagedCount = currentStagedCount) {
      if (disposed) return compute();
      const noExternalDrift = sameCommitExpectation(reviewedStatus, nextStatus, true)
        && sameCommitExpectation(reviewedStatus, nextStatus, false);
      if (noExternalDrift) {
        reviewedIndex = nextIndex;
      }
      currentStatus = nextStatus;
      currentIndex = nextIndex;
      currentStagedCount = nextStagedCount;
      return emit();
    },
    getSubmission(sync) {
      if (disposed || !reviewedStatus) return null;
      const view = compute();
      if (sync ? (view.commitSyncDisabled || view.syncDrifted) : (view.commitDisabled || view.commitDrifted)) {
        return null;
      }
      return {
        expectedBranch: reviewedStatus.branch,
        expectedHead: reviewedStatus.head,
        expectedIndex: reviewedIndex,
        expected: {
          branch: reviewedStatus.branch,
          target: reviewedStatus.target,
          targetIdentity: reviewedStatus.targetIdentity,
        },
      };
    },
    dispose() {
      disposed = true;
      emit();
    },
  };
}

export function createChangesStatusController({
  initialStatus,
  stagedCount,
  index = null,
  onButtons,
  onNotice,
  onModalUpdate,
}) {
  let currentStatus = initialStatus;
  const currentIndex = index;
  let activeModal = null;
  let disposed = false;

  function modalStateFor(modal, nextStatus, pageState) {
    const openedStatus = modal.openedStatus;
    const openedState = gitChangesCommitState(openedStatus, stagedCount);
    const sameIndex = modal.openedIndex == null || currentIndex == null || modal.openedIndex === currentIndex;
    const same = sameIndex && sameCommitExpectation(openedStatus, nextStatus, modal.sync);
    if (!same) {
      return {
        drifted: true,
        saveDisabled: true,
        scopeText: modal.sync ? openedState.commitSyncScope : openedState.commitScope,
        noticeText: !sameIndex
          ? "暂存区已改变，请关闭并重新打开确认框核对改动后再提交。"
          : modal.sync
            ? `当前分支或同步目标已变为 ${gitTarget(nextStatus)} · ${nextStatus?.targetIdentity?.fetchUrl ?? "未设置地址"}，请关闭并重新打开确认框核对后再提交。`
            : "当前分支或 HEAD 已改变，请关闭并重新打开确认框核对改动后再提交。",
      };
    }
    const saveDisabled = modal.sync ? pageState.commitSyncDisabled : pageState.commitDisabled;
    return {
      drifted: false,
      saveDisabled,
      scopeText: modal.sync ? pageState.commitSyncScope : pageState.commitScope,
      noticeText: modal.sync && pageState.targetBlocked ? pageState.notice : "",
    };
  }

  function apply(nextStatus) {
    if (disposed) return gitChangesCommitState(currentStatus, stagedCount);
    currentStatus = nextStatus;
    const state = gitChangesCommitState(currentStatus, stagedCount);
    onButtons?.(state);
    onNotice?.(state.notice);
    if (activeModal) {
      if (activeModal.isConnected && !activeModal.isConnected()) {
        activeModal = null;
      } else {
        onModalUpdate?.(activeModal, modalStateFor(activeModal, currentStatus, state), state, currentStatus);
      }
    }
    return state;
  }

  return {
    getStatus: () => currentStatus,
    getState: () => gitChangesCommitState(currentStatus, stagedCount),
    isDisposed: () => disposed,
    apply,
    openModal(modal) {
      if (disposed) {
        if (modal?.saveEl) modal.saveEl.disabled = true;
        return null;
      }
      modal.openedStatus = currentStatus;
      modal.openedIndex = currentIndex;
      activeModal = modal;
      const state = gitChangesCommitState(currentStatus, stagedCount);
      onModalUpdate?.(activeModal, modalStateFor(activeModal, currentStatus, state), state, currentStatus);
      return currentStatus;
    },
    adoptModal(modal) {
      if (disposed || !modal?.openedStatus) {
        if (modal?.saveEl) modal.saveEl.disabled = true;
        return null;
      }
      activeModal = modal;
      const state = gitChangesCommitState(currentStatus, stagedCount);
      onModalUpdate?.(activeModal, modalStateFor(activeModal, currentStatus, state), state, currentStatus);
      return currentStatus;
    },
    refreshModal(modal, { preserveStatus = false } = {}) {
      if (disposed || !modal || activeModal !== modal || (modal.isConnected && !modal.isConnected())) {
        if (modal?.saveEl) modal.saveEl.disabled = true;
        return false;
      }
      const state = gitChangesCommitState(currentStatus, stagedCount);
      const modalState = modalStateFor(modal, currentStatus, state);
      if (preserveStatus) {
        if (modal.saveEl) modal.saveEl.disabled = modalState.saveDisabled;
        if (modal.scopeEl) modal.scopeEl.textContent = modalState.scopeText;
      } else {
        onModalUpdate?.(modal, modalState, state, currentStatus);
      }
      return !modalState.saveDisabled;
    },
    getModalSubmission(modal) {
      if (disposed || !modal?.openedStatus || activeModal !== modal) return null;
      if (modal.isConnected && !modal.isConnected()) return null;
      const state = gitChangesCommitState(currentStatus, stagedCount);
      const modalState = modalStateFor(modal, currentStatus, state);
      if (modalState.saveDisabled || modalState.drifted) return null;
      const snapshot = modal.openedStatus;
      return {
        expectedBranch: snapshot.branch,
        expectedHead: snapshot.head,
        expectedIndex: modal.openedIndex,
        expected: {
          branch: snapshot.branch,
          target: snapshot.target,
          targetIdentity: snapshot.targetIdentity,
        },
      };
    },
    closeModal(modal) {
      if (!modal || activeModal === modal) {
        if (activeModal?.saveEl) activeModal.saveEl.disabled = true;
        activeModal = null;
      }
    },
    dispose() {
      disposed = true;
      if (activeModal?.saveEl) activeModal.saveEl.disabled = true;
      activeModal = null;
    },
  };
}
