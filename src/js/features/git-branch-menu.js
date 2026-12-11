/**
 * GitBranchMenu — 工作台页头右侧「分支与远端 ▾」菜单及配套写入确认弹窗。
 * 检出、获取、添加远端、仅拉取、仅推送、发布分支均由此统一收敛；
 * 写入类操作全部弹出带 GitTargetConfirm 核对卡的确认框。
 */

import { UiContextMenu, openDialog } from "my-tauri-ui-kit/global";
import { openGitTargetConfirmModal } from "./git-target-confirm.js";
import { buildAddRemoteAction, gitTarget } from "./git-status.js";

export function createGitBranchMenu({
  getOverview,
  isWorking,
  run,
  mutation,
  synchronize,
  refreshStatus,
  onDirtyAfterSync,
} = {}) {
  function openSwitchBranchModal() {
    const overview = getOverview?.();
    if (!overview) return;
    const localBranches = (overview.branches ?? []).filter((item) => !item.remote && item.name !== overview.status?.branch);
    if (!localBranches.length) return;

    openDialog({
      title: "切换本地分支",
      size: "sm",
      html: true,
      body: `<div class="git-form">
        <p class="gs-muted">选择要检出的本地分支。若有未提交改动可能导致切换失败。</p>
        <label>目标分支<ui-select data-branch aria-label="目标分支"></ui-select></label>
        <p class="git-feedback" role="status"></p>
      </div>`,
      footer: `<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-confirm variant="primary">切换分支</ui-button>`,
      onOpen({ bodyEl, footerEl, close }) {
        const select = bodyEl.querySelector("[data-branch]");
        const statusEl = bodyEl.querySelector("[role=status]");
        const confirmBtn = footerEl.querySelector("[data-confirm]");
        select.options = localBranches.map((item) => ({ value: item.reference, label: item.name }));
        select.value = localBranches[0].reference;
        footerEl.querySelector("[data-cancel]").addEventListener("click", close);
        confirmBtn.addEventListener("click", async () => {
          if (confirmBtn.disabled || !select.value) return;
          confirmBtn.disabled = true;
          statusEl.textContent = "正在切换分支…";
          try {
            await run("正在检出…", () => mutation({ kind: "switch", reference: select.value }), () => {});
            if (bodyEl.isConnected) close();
          } catch (error) {
            if (bodyEl.isConnected) {
              statusEl.textContent = String(error);
              confirmBtn.disabled = false;
            }
          }
        });
      },
    });
  }

  function openAddRemoteModal() {
    openDialog({
      title: "添加远端",
      size: "sm",
      html: true,
      body: `<div class="git-form">
        <label>远端名称<ui-input data-name value="origin" aria-label="远端名称"></ui-input></label>
        <label>远端地址<ui-input data-url placeholder="HTTPS、SSH 或本地仓库路径" aria-label="远端地址"></ui-input></label>
        <p class="gs-muted gs-xs">远端地址会按原样传给 Git 校验，不自动裁剪首尾空白。</p>
        <p class="git-feedback" role="status"></p>
      </div>`,
      footer: `<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-confirm variant="primary">添加远端</ui-button>`,
      onOpen({ bodyEl, footerEl, close }) {
        const nameEl = bodyEl.querySelector("[data-name]");
        const urlEl = bodyEl.querySelector("[data-url]");
        const statusEl = bodyEl.querySelector("[role=status]");
        const confirmBtn = footerEl.querySelector("[data-confirm]");
        footerEl.querySelector("[data-cancel]").addEventListener("click", close);
        confirmBtn.addEventListener("click", async () => {
          if (confirmBtn.disabled) return;
          confirmBtn.disabled = true;
          statusEl.textContent = "正在添加远端…";
          try {
            const action = buildAddRemoteAction({ name: nameEl.value, url: urlEl.value });
            await run("正在添加…", () => mutation(action), () => {});
            if (bodyEl.isConnected) close();
          } catch (error) {
            if (bodyEl.isConnected) {
              statusEl.textContent = String(error);
              confirmBtn.disabled = false;
            }
          }
        });
      },
    });
  }

  function triggerFetch() {
    const overview = getOverview?.();
    if (!overview) return;
    const remotes = overview.remotes ?? [];
    if (!remotes.length) return;
    const defaultRemote = overview.status?.target?.remote || remotes[0].name;
    if (remotes.length === 1) {
      void run("正在检查远端…", async () => {
        await mutation({ kind: "fetch", remote: defaultRemote });
        return refreshStatus();
      }, () => {}).catch(() => {});
      return;
    }
    openDialog({
      title: "检查远端更新",
      size: "sm",
      html: true,
      body: `<div class="git-form">
        <p class="gs-muted">选择要读取提交记录的远端（只读操作，不会修改工作区文件）。</p>
        <label>远端<ui-select data-remote aria-label="远端"></ui-select></label>
        <p class="git-feedback" role="status"></p>
      </div>`,
      footer: `<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-confirm variant="primary">检查远端</ui-button>`,
      onOpen({ bodyEl, footerEl, close }) {
        const select = bodyEl.querySelector("[data-remote]");
        const statusEl = bodyEl.querySelector("[role=status]");
        const confirmBtn = footerEl.querySelector("[data-confirm]");
        select.options = remotes.map((r) => ({ value: r.name, label: `${r.name} · ${r.url}` }));
        select.value = remotes.some((r) => r.name === defaultRemote) ? defaultRemote : remotes[0].name;
        footerEl.querySelector("[data-cancel]").addEventListener("click", close);
        confirmBtn.addEventListener("click", async () => {
          if (confirmBtn.disabled) return;
          confirmBtn.disabled = true;
          statusEl.textContent = "正在检查远端…";
          try {
            await run("正在检查远端…", async () => {
              await mutation({ kind: "fetch", remote: select.value });
              return refreshStatus();
            }, () => {});
            if (bodyEl.isConnected) close();
          } catch (error) {
            if (bodyEl.isConnected) {
              statusEl.textContent = String(error);
              confirmBtn.disabled = false;
            }
          }
        });
      },
    });
  }

  function openTransferConfirm(mode) {
    const overview = getOverview?.();
    if (!overview) return;
    const { branch, target, targetIdentity } = overview.status ?? {};
    if (!target || !targetIdentity || !branch) return;

    const specs = {
      pull: {
        title: "确认仅拉取",
        confirmLabel: "仅拉取",
        description: "工作区干净且仅落后于远端时，快进更新本地分支。",
        remoteLabel: "拉取来源",
        remoteIcon: "ri-download-cloud-2-line",
        checklist: [
          { tone: "success", text: "读取地址与推送地址一致，各只有一条" },
          { tone: "success", text: "仅执行快进拉取（--ff-only），不自动合并或覆盖本地改动" },
        ],
      },
      push: {
        title: "确认仅推送",
        confirmLabel: "仅推送",
        description: "工作区干净且本地领先于远端时，将现有本地提交推送至目标分支。",
        remoteLabel: "推送目标",
        remoteIcon: "ri-upload-cloud-2-line",
        checklist: [
          { tone: "success", text: "读取地址与推送地址一致，各只有一条" },
          { tone: "success", text: "推送前会再次校验远端提交祖先与地址身份" },
        ],
      },
      publish: {
        title: "确认发布分支",
        confirmLabel: "发布分支",
        description: "将在远端新建该分支并推送当前本地提交，请核对远端地址。",
        remoteLabel: "发布目标",
        remoteIcon: "ri-upload-cloud-2-line",
        checklist: [
          { tone: "success", text: "读取地址与推送地址一致，各只有一条" },
          { tone: "warning", text: "远端不存在同名分支时才会创建并推送" },
        ],
      },
    };
    const spec = specs[mode];
    if (!spec) return;

    openGitTargetConfirmModal({
      title: spec.title,
      description: spec.description,
      localBranch: branch,
      newTarget: gitTarget(overview.status),
      newUrl: targetIdentity.fetchUrl,
      remoteLabel: spec.remoteLabel,
      remoteIcon: spec.remoteIcon,
      checklist: spec.checklist,
      confirmLabel: spec.confirmLabel,
      cancelLabel: "取消",
      onConfirm: async () => {
        await run(`正在${spec.confirmLabel}…`, () => synchronize(mode, { branch, target, targetIdentity }), (result) => {
          if (result?.phase === "dirty") onDirtyAfterSync?.();
        });
      },
    });
  }

  function openMenu(triggerButton) {
    const overview = getOverview?.();
    if (!overview || isWorking?.()) return;
    const { status, branches = [], remotes = [] } = overview;
    const hasLocalOthers = branches.some((item) => !item.remote && item.name !== status?.branch);
    const hasRemotes = remotes.length > 0;
    const canTransfer = Boolean(status?.target && status?.targetIdentity && status?.head && status?.branch);
    const canPublish = canTransfer && status?.phase === "missingBranch";
    const trigger = triggerButton.querySelector("button") || triggerButton;

    const menu = UiContextMenu.open({
      anchor: trigger,
      placement: "auto",
      keyboardNavigation: true,
      items: [
        {
          label: "切换分支…",
          icon: "ri-git-branch-line",
          disabled: !hasLocalOthers,
          onClick: () => openSwitchBranchModal(),
        },
        {
          label: "检查远端",
          icon: "ri-refresh-line",
          disabled: !hasRemotes,
          onClick: () => triggerFetch(),
        },
        {
          label: "添加远端…",
          icon: "ri-add-circle-line",
          onClick: () => openAddRemoteModal(),
        },
        { divider: true },
        {
          label: "仅拉取…",
          icon: "ri-download-2-line",
          disabled: !canTransfer,
          onClick: () => openTransferConfirm("pull"),
        },
        {
          label: "仅推送…",
          icon: "ri-upload-2-line",
          disabled: !canTransfer,
          onClick: () => openTransferConfirm("push"),
        },
        {
          label: "发布分支…",
          icon: "ri-upload-cloud-2-line",
          disabled: !canPublish,
          onClick: () => openTransferConfirm("publish"),
        },
      ],
      onClose() {
        trigger.setAttribute("aria-expanded", "false");
        trigger.removeAttribute("aria-controls");
        if (trigger.isConnected && menu.contains(document.activeElement)) trigger.focus();
      },
    });
    trigger.setAttribute("aria-expanded", "true");
    trigger.setAttribute("aria-controls", menu.id);
  }

  return {
    openMenu,
    openSwitchBranchModal,
    openAddRemoteModal,
    openTransferConfirm,
  };
}
