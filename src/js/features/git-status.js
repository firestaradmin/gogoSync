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
