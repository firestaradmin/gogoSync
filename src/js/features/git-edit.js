/**
 * Git 项目设置页（720px 居中 ＋ 底部固定 ui-action-bar）。
 * - 同步目标卡（GitTargetConfirm）＋「跟随 Git 上游（推荐）」/「指定其他远端分支」双单选卡；
 * - confirmTarget / invalidTargets 时就地显示新旧地址对照横幅与操作按钮；
 * - 高频「定时同步 / 自动刷新」一行式开关+间隔，低频「定时分支」收进 ui-disclosure 高级区；
 * - 完整保留 expectedIdentity 校验、跨分支重新启用门槛、无核验仅停用定时同步与目标变更确认弹窗。
 */

import { openDialog } from "my-tauri-ui-kit/global";
import { ipc } from "../core/ipc.js";
import { guardNavigation, navigate } from "../core/router.js";
import { openGitTargetConfirmModal, renderGitTargetCard } from "./git-target-confirm.js";
import {
  canSaveGitProjectEdit,
  formatRelativeTime,
  gitTarget,
  needsTargetConfirmOnSave,
  resolveEditCandidateIdentity,
  summarizeGitEditChanges,
} from "./git-status.js";

const core = () => (ipc.isDesktop() ? ipc : null);
const invoke = (command, args) => ipc.invoke(command, args);
const field = (root, name) => root.querySelector(`[data-${name}]`);

function setOptions(select, options, value = select.value) {
  const current = select.options;
  if (current.length === options.length && current.every((item, index) => item.value === options[index][0] && item.label === options[index][1])) {
    if (value !== select.value && options.some(([option]) => option === value)) select.value = value;
    return;
  }
  select.options = options.map(([val, label]) => ({ value: val, label }));
  if (options.some(([option]) => option === value)) select.value = value;
  else if (options.length) select.value = options[0][0];
}

function confirmDiscard(onProceed) {
  openDialog({
    title: "放弃未保存的修改？",
    size: "sm",
    body: "项目设置尚未保存，离开后修改内容将丢失。",
    footer: '<ui-button data-cancel variant="ghost">继续编辑</ui-button><ui-button data-confirm variant="danger">放弃修改</ui-button>',
    onOpen({ footerEl, close }) {
      footerEl.querySelector("[data-cancel]").addEventListener("click", close);
      footerEl.querySelector("[data-confirm]").addEventListener("click", () => {
        close();
        onProceed();
      });
    },
  });
}

export function renderGitEdit() {
  return `<div class="git-edit-wrap">
    <div class="git-edit-scroll">
      <section class="git-edit">
        <ui-panel variant="flat" density="compact">
          <div class="git-edit__basic">
            <label class="gs-field">
              <span class="gs-field__label">项目名称</span>
              <ui-input data-name aria-label="项目名称"></ui-input>
            </label>
            <ui-path-field data-path-field label="本地目录" mode="directory" readonly>
              <ui-icon-button slot="actions" data-open-folder title="打开本地文件夹" aria-label="打开本地文件夹">
                <i class="ri-external-link-line" aria-hidden="true"></i>
              </ui-icon-button>
            </ui-path-field>
          </div>
        </ui-panel>

        <ui-panel variant="flat" density="compact" heading="同步目标">
          <ui-status-badge slot="heading-actions" data-verify-badge tone="neutral" size="sm" label="读取中"></ui-status-badge>
          <p class="gs-muted gs-sm git-edit__branch-sub" data-branch-subtitle></p>

          <div class="git-edit__invalid-box" data-invalid-box hidden>
            <div class="gs-banner">
              <i class="ri-error-warning-line" aria-hidden="true"></i>
              <div>
                <b>同步目标需要重新确认</b>
                <span data-invalid-reason>远端地址和上次确认时不同或无法核验，已暂停写入。只读刷新和仅提交不受影响。</span>
              </div>
            </div>
            <div data-invalid-compare></div>
            <div class="git-edit__invalid-actions">
              <ui-button data-reselect-target variant="ghost" size="sm"><span data-reselect-label>改选其他目标</span></ui-button>
              <ui-button data-confirm-current variant="primary" size="sm">核对并使用当前地址</ui-button>
            </div>
          </div>

          <div data-target-card></div>

          <div class="git-edit__source-cards" role="radiogroup" aria-label="同步目标来源" data-source-group>
            <button type="button" class="gs-option" role="radio" aria-checked="true" data-source-card="upstream">
              <span class="gs-radio" aria-hidden="true"></span>
              <b>跟随 Git 上游（推荐）</b>
              <p>与命令行 git pull / push 的默认目标一致</p>
            </button>
            <button type="button" class="gs-option" role="radio" aria-checked="false" data-source-card="custom">
              <span class="gs-radio" aria-hidden="true"></span>
              <b>指定其他远端分支</b>
              <p>例如同步到备份远端或 release 分支</p>
            </button>
          </div>

          <div class="git-edit__target" data-override hidden>
            <label class="gs-field"><span class="gs-field__label">远端</span><ui-select data-remote aria-label="远端"></ui-select></label>
            <label class="gs-field"><span class="gs-field__label">远端分支</span><ui-input data-branch aria-label="远端分支" placeholder="例如 main 或 release/stable"></ui-input></label>
          </div>
          <p class="gs-muted gs-xs git-edit__candidate-hint" data-candidate-hint hidden></p>
        </ui-panel>

        <ui-panel variant="flat" density="compact" heading="自动同步">
          <div class="git-edit__settings-list">
            <div class="gs-setting">
              <div class="gs-setting__label">
                <b>定时同步</b>
                <span data-autosync-desc>仅在指定分支已检出且没有未提交改动时运行，有分叉会自动跳过</span>
              </div>
              <div class="gs-setting__control">
                <span class="gs-inline-num">每 <ui-stepper data-sync-min aria-label="定时同步间隔（分钟）" min="1" max="1440" step="1"></ui-stepper> 分钟</span>
                <ui-switch data-auto-sync aria-label="开启定时同步"></ui-switch>
              </div>
            </div>
            <div class="gs-setting">
              <div class="gs-setting__label">
                <b>自动刷新状态</b>
                <span>只读取改动与远端更新，不会修改任何文件</span>
              </div>
              <div class="gs-setting__control">
                <span class="gs-inline-num">每 <ui-stepper data-refresh-min aria-label="自动刷新间隔（分钟）" min="1" max="1440" step="1"></ui-stepper> 分钟</span>
                <ui-switch data-auto-refresh aria-label="开启自动刷新状态"></ui-switch>
              </div>
            </div>
          </div>

          <ui-disclosure data-advanced heading="高级" summary="定时分支：当前分支 · 远端地址变化时暂停定时同步">
            <label class="gs-field">
              <span class="gs-field__label">定时分支</span>
              <ui-select data-scheduled-branch aria-label="定时分支"></ui-select>
            </label>
            <p class="gs-muted gs-xs" data-schedule-help></p>
          </ui-disclosure>
        </ui-panel>
      </section>
    </div>

    <ui-action-bar sticky aria-label="保存 Git 项目设置">
      <div slot="info" class="git-edit__bar-info" data-bar-info role="status" aria-live="polite">
        <span>正在读取项目设置…</span>
      </div>
      <div slot="actions">
        <ui-button data-cancel variant="ghost">取消</ui-button>
        <ui-button data-save variant="primary" disabled><i slot="icon" class="ri-save-3-line" aria-hidden="true"></i>保存</ui-button>
      </div>
    </ui-action-bar>
  </div>`;
}

export function bindGitEdit({ repo, from = "git-projects", returnTo = "list", openRepository }) {
  const wrap = document.querySelector(".git-edit-wrap");
  const get = (name) => field(wrap, name);
  const back = (project) => (returnTo !== "list" ? openRepository(project, from, returnTo) : navigate(from));

  const nameInput = get("name");
  const pathField = get("path-field");
  const verifyBadge = get("verify-badge");
  const branchSubtitle = get("branch-subtitle");
  const invalidBox = get("invalid-box");
  const invalidReason = get("invalid-reason");
  const invalidCompare = get("invalid-compare");
  const reselectBtn = get("reselect-target");
  const reselectLabel = get("reselect-label");
  const confirmCurrentBtn = get("confirm-current");
  const targetCardSlot = get("target-card");
  const sourceCards = [...wrap.querySelectorAll("[data-source-card]")];
  const overrideBox = get("override");
  const remoteSelect = get("remote");
  const branchInput = get("branch");
  const candidateHint = get("candidate-hint");
  const autoSync = get("auto-sync");
  const autoSyncDesc = get("autosync-desc");
  const syncMin = get("sync-min");
  const autoRefresh = get("auto-refresh");
  const refreshMin = get("refresh-min");
  const advanced = get("advanced");
  const scheduledBranch = get("scheduled-branch");
  const scheduleHelp = get("schedule-help");
  const barInfo = get("bar-info");
  const cancelBtn = get("cancel");
  const saveBtn = get("save");

  pathField.value = repo.localPath;
  get("open-folder").addEventListener("click", () => {
    void invoke("git_project_file", { id: repo.id, action: "open", path: [] }).catch((error) => {
      setBarMessage(String(error), "danger");
    });
  });

  let overview = null;
  let sourceValue = "upstream";
  let baseline = null;
  let baselineJson = "";
  let saving = false;
  let confirmed = false;
  let lastError = "";

  function setBarMessage(text, tone = "neutral") {
    barInfo.replaceChildren();
    const iconName = tone === "danger"
      ? "ri-error-warning-line"
      : tone === "warning"
        ? "ri-alert-line"
        : tone === "info"
          ? "ri-edit-circle-line"
          : "ri-check-line";
    const icon = document.createElement("i");
    icon.className = `${iconName} gs-tone-${tone}`;
    icon.setAttribute("aria-hidden", "true");
    const span = document.createElement("span");
    span.textContent = text;
    barInfo.append(icon, span);
  }

  function values() {
    return {
      name: nameInput.value.trim(),
      branch: overview?.branch ?? "",
      target: sourceValue === "custom" ? { remote: remoteSelect.value, branch: branchInput.value.trim() } : null,
      expectedIdentity: resolveEditCandidateIdentity(overview, sourceValue, remoteSelect.value),
      autoSync: autoSync.checked,
      scheduledBranch: scheduledBranch.value || null,
      syncMinutes: Number(syncMin.value),
      autoRefresh: autoRefresh.checked,
      refreshMinutes: Number(refreshMin.value),
    };
  }

  function isDirty() {
    return Boolean(overview && !confirmed && JSON.stringify(values()) !== baselineJson);
  }

  function setSource(next) {
    sourceValue = next === "custom" ? "custom" : "upstream";
    for (const card of sourceCards) {
      const on = card.dataset.sourceCard === sourceValue;
      card.classList.toggle("is-on", on);
      card.setAttribute("aria-checked", String(on));
    }
    syncState();
  }

  function syncState() {
    if (!overview) return;
    const selected = values();
    const custom = sourceValue === "custom";
    const branch = overview.branch ?? "";
    const upstream = overview.upstream ?? null;
    const settings = overview.settings ?? {};
    const existingTarget = branch && Object.hasOwn(settings.targets ?? {}, branch)
      ? settings.targets[branch]
      : null;
    const invalidExplicit = Boolean(branch && settings.invalidTargets?.includes(branch));
    const confirmPhase = overview.status?.phase === "confirmTarget";
    const keepingExistingTarget = Boolean(
      custom
      && existingTarget
      && existingTarget.remote === selected.target?.remote
      && existingTarget.branch === selected.target?.branch,
    );

    const effectiveTarget = custom
      ? (selected.target?.remote && selected.target?.branch ? `${selected.target.remote}/${selected.target.branch}` : "")
      : (upstream?.target ? `${upstream.target.remote}/${upstream.target.branch}` : "");
    const candidateId = selected.expectedIdentity;
    const baseTargetStr = baseline?.target ? `${baseline.target.remote}/${baseline.target.branch}` : (upstream?.target ? `${upstream.target.remote}/${upstream.target.branch}` : "");
    const targetModified = Boolean(baseline) && (
      (baseline.target ? "custom" : "upstream") !== sourceValue
      || effectiveTarget !== baseTargetStr
    );

    // 标题旁核验徽章
    if (!branch) {
      verifyBadge.tone = "warning";
      verifyBadge.icon = "ri-git-branch-line";
      verifyBadge.label = "分离 HEAD";
    } else if (invalidExplicit || confirmPhase) {
      verifyBadge.tone = "warning";
      verifyBadge.icon = "ri-shield-keyhole-line";
      verifyBadge.label = "需要重新确认";
    } else if (candidateId) {
      verifyBadge.tone = targetModified ? "info" : "success";
      verifyBadge.icon = "ri-shield-check-line";
      verifyBadge.label = targetModified ? "候选地址已核验" : "地址已核验";
    } else if (!effectiveTarget) {
      verifyBadge.tone = "neutral";
      verifyBadge.icon = "ri-link-unlink";
      verifyBadge.label = "未配置目标";
    } else {
      verifyBadge.tone = "danger";
      verifyBadge.icon = "ri-error-warning-line";
      verifyBadge.label = "地址无法核验";
    }

    branchSubtitle.textContent = branch ? `${branch} 分支同步到哪里` : "当前处于分离 HEAD，请先检出本地分支";

    // confirmTarget / invalidTargets 就地提示横幅（与下方所选候选源和按钮可用状态严格一致）
    const showInvalidBanner = Boolean(branch && (invalidExplicit || confirmPhase));
    invalidBox.hidden = !showInvalidBanner;
    if (showInvalidBanner) {
      let currentRemoteUrl;
      if (custom) {
        const selectedRemote = overview.remotes?.find((r) => r.name === selected.target?.remote);
        currentRemoteUrl = !selected.target?.remote
          ? (upstream?.identity ? "尚未选择远端（可点「使用 Git 上游」或下方选远端）" : "尚未选择远端")
          : (candidateId?.fetchUrl || selectedRemote?.url || "所选远端地址无法核验");
      } else {
        currentRemoteUrl = candidateId?.fetchUrl
          || (upstream ? "Git 上游地址无法核验" : "当前分支未配置 Git 上游");
      }
      invalidReason.textContent = overview.status?.remoteError
        || "原显式同步目标已失效或远端地址发生变化，已暂停写入。只读刷新和仅提交不受影响。";
      invalidCompare.replaceChildren(renderGitTargetCard({
        variant: "invalid",
        oldTarget: existingTarget ? `${existingTarget.remote}/${existingTarget.branch}` : "上次确认目标",
        oldUrl: overview.status?.targetIdentity?.fetchUrl || (existingTarget ? `${existingTarget.remote}/${existingTarget.branch}（原绑定已失效）` : "原目标已失效"),
        currentUrl: currentRemoteUrl,
      }));
      reselectLabel.textContent = custom && !selected.target?.remote && upstream?.identity
        ? "使用 Git 上游"
        : "改选其他目标";
      confirmCurrentBtn.disabled = saving || !candidateId || !canSaveGitProjectEdit(overview, selected);
    }

    // 同步目标核对卡
    if (branch) {
      const verifiedNote = candidateId
        ? (overview.status?.verifiedAt && !targetModified
          ? `读取与推送地址一致 · ${formatRelativeTime(overview.status.verifiedAt)}核验`
          : "读取与推送地址一致")
        : (effectiveTarget ? "远端地址身份无法核验" : "选择下方来源以设置同步目标");
      targetCardSlot.replaceChildren(renderGitTargetCard({
        variant: targetModified ? "changed" : "current",
        localBranch: branch,
        remoteTarget: effectiveTarget || "未设置",
        remoteLabel: targetModified ? "候选目标" : "远端分支",
        url: candidateId?.fetchUrl || "",
        metaNote: verifiedNote,
      }));
    } else {
      targetCardSlot.replaceChildren();
    }

    // 候选提示（简洁 1 行）
    let hintText = "";
    if (branch && custom) {
      if (!remoteSelect.value) hintText = "请选择远端以核对地址。";
      else if (!candidateId) {
        hintText = keepingExistingTarget && !selected.autoSync
          ? "所选远端的地址身份无法核验；可先保存关闭定时同步，重新启用同步前请在 Git 中修正远端配置。"
          : "所选远端的地址身份无法核验，请在 Git 中修正远端配置。";
      }
    } else if (branch && !custom) {
      if (!upstream) hintText = "当前分支未配置 Git 上游，可在下方切换为「指定其他远端分支」。";
      else if (!upstream.identity) hintText = `Git 上游（${upstream.target.remote}/${upstream.target.branch}）地址身份无法核验：${upstream.error || "请在 Git 中修正配置"}`;
    }
    candidateHint.textContent = hintText;
    candidateHint.hidden = !hintText;

    // 禁用状态与高级区摘要
    for (const card of sourceCards) card.disabled = !branch || saving;
    overrideBox.hidden = !custom;
    syncMin.disabled = !autoSync.checked || saving;
    refreshMin.disabled = !autoRefresh.checked || saving;
    scheduledBranch.disabled = !autoSync.checked || saving || scheduledBranch.options.length < 2;

    const effectiveScheduledBranch = selected.scheduledBranch || branch;
    const enablingForeignScheduled = Boolean(
      selected.autoSync
      && !settings.autoSync
      && effectiveScheduledBranch !== branch,
    );
    autoSyncDesc.textContent = effectiveScheduledBranch
      ? `仅在 ${effectiveScheduledBranch} 已检出且没有未提交改动时运行，有分叉会自动跳过`
      : "请先检出本地分支后再启用定时同步";
    scheduleHelp.textContent = enablingForeignScheduled
      ? "重新启用定时同步时，请先检出所选定时分支并核对远端地址，或改选当前分支。"
      : effectiveScheduledBranch
        ? "只在定时分支已检出且工作区干净时写入；远端地址变化时会自动暂停定时同步。"
        : "请先检出本地分支。";
    if (enablingForeignScheduled) advanced.open = true;

    advanced.summary = `定时分支：${effectiveScheduledBranch || "未检出"} · 远端地址变化时暂停定时同步`;

    const canSave = !saving && canSaveGitProjectEdit(overview, selected);
    saveBtn.disabled = !canSave;

    // 底部操作栏未保存摘要
    if (saving) {
      setBarMessage("正在保存设置…", "info");
    } else if (lastError) {
      setBarMessage(lastError, "danger");
    } else if (enablingForeignScheduled) {
      setBarMessage("重新启用定时同步须检出所选定时分支或改选当前分支", "warning");
    } else if (!canSave && isDirty()) {
      setBarMessage("当前同步目标无法核验或必填项未填写完整", "warning");
    } else {
      const summary = summarizeGitEditChanges(baseline, selected);
      if (summary.count > 0) setBarMessage(summary.text, "info");
      else setBarMessage("所有设置已是最新", "neutral");
    }
  }

  async function persistEdit(edit) {
    saving = true;
    lastError = "";
    syncState();
    try {
      await invoke("edit_git_project", { id: repo.id, edit });
      confirmed = true;
      saving = false;
      back({ ...repo, name: edit.name });
    } catch (error) {
      lastError = String(error);
      throw error;
    } finally {
      saving = false;
      syncState();
    }
  }

  function openSaveConfirmDialog(edit) {
    const branch = overview.branch ?? "";
    const oldExplicit = branch && Object.hasOwn(overview.settings?.targets ?? {}, branch)
      ? overview.settings.targets[branch]
      : null;
    const oldTargetStr = oldExplicit
      ? `${oldExplicit.remote}/${oldExplicit.branch}`
      : (overview.status?.target ? gitTarget(overview.status) : "");
    const oldUrl = overview.status?.targetIdentity?.fetchUrl || "";
    const newTargetObj = edit.target ?? overview.upstream?.target ?? null;
    const newTargetStr = newTargetObj ? `${newTargetObj.remote}/${newTargetObj.branch}` : "未设置";
    const newUrl = edit.expectedIdentity?.fetchUrl || "";

    const checklist = [
      {
        tone: edit.expectedIdentity ? "success" : "danger",
        text: edit.expectedIdentity ? "读取地址与推送地址一致，各只有一条" : "无法核验远端地址身份",
      },
      {
        tone: "success",
        text: edit.autoSync
          ? `定时同步将仅在 ${edit.scheduledBranch || branch} 已检出且工作区干净时运行`
          : "立即同步和推送将使用此处核对的远端目标",
      },
      {
        tone: "warning",
        text: "如远端地址后续发生变化，将自动暂停写入并要求重新确认",
      },
    ];

    const showOldTarget = Boolean(
      (oldTargetStr && oldTargetStr !== newTargetStr)
      || (oldUrl && oldUrl !== newUrl),
    );
    openGitTargetConfirmModal({
      title: "确认新的同步目标",
      description: "保存后，立即同步和定时同步都会写入下面的远端分支。请核对地址是否是你要的那一个。",
      oldTarget: showOldTarget ? (oldTargetStr || "原目标") : "",
      oldUrl: showOldTarget ? oldUrl : "",
      localBranch: branch,
      newTarget: newTargetStr,
      newUrl,
      remoteLabel: "新目标",
      remoteIcon: "ri-hard-drive-2-line",
      checklist,
      confirmLabel: "确认并保存",
      cancelLabel: "返回修改",
      onConfirm: () => persistEdit(edit),
    });
  }

  // 事件绑定
  for (const card of sourceCards) {
    card.addEventListener("click", () => {
      if (card.disabled) return;
      lastError = "";
      setSource(card.dataset.sourceCard);
    });
    card.addEventListener("keydown", (event) => {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const next = sourceValue === "upstream" ? "custom" : "upstream";
        setSource(next);
        sourceCards.find((c) => c.dataset.sourceCard === next)?.focus();
      }
    });
  }

  reselectBtn.addEventListener("click", () => {
    if (sourceValue === "custom" && !remoteSelect.value && overview?.upstream?.identity) {
      setSource("upstream");
      return;
    }
    setSource("custom");
    remoteSelect.focus?.();
  });

  confirmCurrentBtn.addEventListener("click", () => {
    if (confirmCurrentBtn.disabled) return;
    const edit = values();
    if (!canSaveGitProjectEdit(overview, edit)) return;
    openSaveConfirmDialog(edit);
  });

  cancelBtn.addEventListener("click", () => back(repo));

  saveBtn.addEventListener("click", () => {
    if (saveBtn.disabled) return;
    const edit = values();
    if (needsTargetConfirmOnSave(overview, edit)) {
      openSaveConfirmDialog(edit);
    } else {
      void persistEdit(edit).catch(() => {});
    }
  });

  wrap.addEventListener("input", () => { lastError = ""; syncState(); });
  wrap.addEventListener("change", () => { lastError = ""; syncState(); });

  guardNavigation((proceed) => {
    if (saving) return false;
    if (!isDirty()) return true;
    confirmDiscard(() => {
      confirmed = true;
      proceed();
    });
    return false;
  }, () => saving || isDirty());

  // 加载 overview
  void (async () => {
    try {
      overview = await invoke("read_git_project", { id: repo.id, request: { kind: "overview" } });
      if (!wrap.isConnected) return;
      const settings = overview.settings;
      const explicit = overview.branch && Object.hasOwn(settings.targets ?? {}, overview.branch)
        ? settings.targets[overview.branch]
        : null;
      const invalidExplicit = Boolean(overview.branch && settings.invalidTargets?.includes(overview.branch));

      nameInput.value = repo.name;
      const remotes = (overview.remotes ?? []).map((item) => [item.name, item.name]);
      if (explicit?.remote && !remotes.some(([name]) => name === explicit.remote)) {
        remotes.push([explicit.remote, `${explicit.remote}（不可用）`]);
      }
      setOptions(remoteSelect, [["", "选择远端"], ...remotes], explicit?.remote ?? (invalidExplicit ? "" : overview.status?.target?.remote ?? ""));
      branchInput.value = explicit?.branch ?? (invalidExplicit ? overview.branch : overview.status?.target?.branch ?? overview.branch);

      const scheduledBranches = [...new Set([settings.scheduledBranch, overview.branch].filter(Boolean))];
      setOptions(
        scheduledBranch,
        scheduledBranches.map((item) => [item, item]),
        settings.scheduledBranch || overview.branch,
      );
      autoSync.disabled = !scheduledBranches.length;
      autoSync.checked = Boolean(settings.autoSync);
      autoRefresh.checked = Boolean(settings.autoRefresh);
      syncMin.value = settings.syncMinutes;
      refreshMin.value = settings.refreshMinutes;

      sourceValue = explicit || invalidExplicit ? "custom" : "upstream";
      for (const card of sourceCards) {
        const on = card.dataset.sourceCard === sourceValue;
        card.classList.toggle("is-on", on);
        card.setAttribute("aria-checked", String(on));
      }

      baseline = values();
      baselineJson = JSON.stringify(baseline);
      syncState();
    } catch (error) {
      if (wrap.isConnected) setBarMessage(String(error), "danger");
    }
  })();
}
