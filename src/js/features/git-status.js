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

export function gitOutcome(status, working, staleMinutes = 10) {
  let phase = status?.phase ?? "unchecked";
  const stale = status?.checkedAt && Date.now() / 1000 - status.checkedAt > Math.max(staleMinutes, 1) * 60;
  if (["equal", "ahead", "behind", "diverged", "missingBranch"].includes(phase) && stale) phase = "unchecked";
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

export function createChangesStatusController({
  initialStatus,
  stagedCount,
  onButtons,
  onNotice,
  onModalUpdate,
}) {
  let currentStatus = initialStatus;
  let activeModal = null;

  function apply(nextStatus) {
    currentStatus = nextStatus;
    const state = gitChangesCommitState(currentStatus, stagedCount);
    onButtons?.(state);
    onNotice?.(state.notice);
    if (activeModal) {
      if (activeModal.isConnected && !activeModal.isConnected()) {
        activeModal = null;
      } else {
        onModalUpdate?.(activeModal, state, currentStatus);
      }
    }
    return state;
  }

  return {
    getStatus: () => currentStatus,
    getState: () => gitChangesCommitState(currentStatus, stagedCount),
    apply,
    openModal(modal) {
      activeModal = modal;
      const state = gitChangesCommitState(currentStatus, stagedCount);
      onModalUpdate?.(activeModal, state, currentStatus);
      return currentStatus;
    },
    closeModal(modal) {
      if (!modal || activeModal === modal) activeModal = null;
    },
  };
}
