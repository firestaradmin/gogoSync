/**
 * GitSyncCard — 主页与置顶页/Git 列表共用的 Git 同步卡片。
 * 复用 SyncCardShell，与普通同步卡片保持完全同构的骨架、按钮权重与相对时间格式。
 */

import { UiContextMenu } from "my-tauri-ui-kit";
import { openModal } from "../components/modal.js";
import { createSyncCardShell } from "./sync-card-shell.js";
import { openGitTargetConfirmModal } from "./git-target-confirm.js";
import {
  gitBranchPillText,
  gitCardTimeLine,
  gitPhasePresentation,
  gitResultText,
  gitWorking,
} from "./git-status.js";

const protocolGitIconUrl = new URL("../../assets/icons/protocol-git.png", import.meta.url).href;
const core = () => window.__TAURI__?.core;
const invoke = (command, args) => core().invoke(command, args);

function renderGitProtocolIcon(container) {
  const img = document.createElement("img");
  img.src = protocolGitIconUrl;
  img.alt = "";
  img.width = 30;
  img.height = 30;
  img.draggable = false;
  container.classList.add("project-card__icon--pixel");
  container.replaceChildren(img);
}

function renderGitSubtitle(container, status) {
  const branchText = gitBranchPillText(status);
  container.replaceChildren(document.createTextNode("Git 仓库"));
  if (branchText) {
    const pill = document.createElement("span");
    pill.className = "gs-branch";
    const icon = document.createElement("i");
    icon.className = "ri-git-branch-line";
    icon.setAttribute("aria-hidden", "true");
    pill.append(icon, document.createTextNode(branchText));
    pill.title = branchText;
    container.append(pill);
  }
  container.title = branchText ? `Git 仓库 · ${branchText}` : "Git 仓库";
}

function openRemoveConfirm(repo, feedback, refresh) {
  openModal({
    title: `移除「${repo.name}」？`,
    size: "sm",
    body: `<div class="git-form"><p>移除项目记录，保留本地文件和提交历史。</p><p class="git-feedback" role="status"></p></div>`,
    footer: `<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-confirm variant="danger">移除</ui-button>`,
    onOpen({ bodyEl, footerEl, close }) {
      const status = bodyEl.querySelector("[role=status]");
      const confirmBtn = footerEl.querySelector("[data-confirm]");
      footerEl.querySelector("[data-cancel]").addEventListener("click", close);
      confirmBtn.addEventListener("click", async () => {
        if (confirmBtn.disabled) return;
        confirmBtn.disabled = true;
        status.textContent = "正在移除…";
        try {
          await invoke("manage_git_project", { id: repo.id, action: { kind: "remove" } });
          if (bodyEl.isConnected) close();
          refresh?.();
        } catch (error) {
          if (bodyEl.isConnected) {
            status.textContent = String(error);
            confirmBtn.disabled = false;
          } else {
            feedback?.(String(error), true);
          }
        }
      });
    },
  });
}

export function renderGitSyncCard(repo, {
  from = "home",
  feedback = () => {},
  refresh = () => {},
  openRepository,
  openEdit,
} = {}) {
  const shell = createSyncCardShell({
    extraClass: "git-card",
    actionAttr: "data-git-action",
    splitMenuLabel: "Git 快捷操作",
  });
  const { card, field, control } = shell;
  card.dataset.gitCard = repo.id;
  card.dataset.updated = repo.updated;
  card.classList.toggle("is-pinned", Boolean(repo.pinned));

  const { status, settings } = repo;
  const working = gitWorking(repo);
  const pres = gitPhasePresentation(status, { working, staleMinutes: settings?.refreshMinutes ?? 10 });

  renderGitProtocolIcon(card.querySelector(".project-card__icon"));
  const nameEl = field("name");
  nameEl.textContent = nameEl.title = repo.name;
  renderGitSubtitle(field("protocol"), status);

  field("path").textContent = repo.localPath;
  control("open-folder").title = `打开本地文件夹\n${repo.localPath}`;
  control("open").title = "打开 Git 仓库工作台";

  const statusIcon = field("status-icon");
  statusIcon.className = pres.icon;
  statusIcon.dataset.tone = pres.tone === "danger" ? "error" : pres.tone;
  field("status-label").textContent = pres.label;
  field("status").textContent = gitCardTimeLine(status, settings, { working });
  control("refresh-status").title = `点击刷新状态\n${pres.hint}`;
  shell.setBadges(pres.badges);

  const split = control("sync");
  field("primary-icon").className = pres.primary.icon;
  field("primary-label").textContent = pres.primary.label;
  split.dataset.syncHint = `${pres.label}\n${pres.hint}`;
  split.items = [
    { value: "refresh", label: "仅刷新状态", icon: "ri-refresh-line" },
    { value: "open", label: "打开仓库工作台", icon: "ri-git-repository-line" },
    { value: "history", label: "查看提交历史", icon: "ri-history-line" },
  ];

  const busy = Boolean(repo.running);
  split.toggleAttribute("disabled", busy || pres.primary.disabled);
  control("refresh-status").toggleAttribute("disabled", busy);

  const runSyncOrRefresh = async (preview, mode = "sync", expected = null) => {
    if (split.disabled || !card.isConnected) return;
    split.disabled = true;
    control("refresh-status").disabled = true;
    try {
      const result = await invoke(
        preview ? "refresh_git_project" : "run_git_project_sync",
        preview ? { id: repo.id } : { id: repo.id, mode, expected },
      );
      if (!card.closest("body") && !document.querySelector(`[data-git-card="${CSS.escape(repo.id)}"]`)) return;
      feedback(`${repo.name} · ${gitResultText(result)}`, result.phase === "failed");
      if (!preview && result.phase === "dirty") {
        openRepository(repo, from, "changes");
      } else if (!preview && (result.phase === "noTarget" || result.phase === "confirmTarget")) {
        openEdit(repo, from);
      } else if (!preview && ["detached", "unborn", "diverged", "inProgress", "missingBranch"].includes(result.phase)) {
        openRepository(repo, from);
      }
    } catch (error) {
      feedback(String(error), true);
    } finally {
      if (card.isConnected) {
        split.disabled = false;
        control("refresh-status").disabled = false;
      }
      refresh();
    }
  };

  function handlePrimaryAction() {
    switch (pres.primary.action) {
      case "changes":
        openRepository(repo, from, "changes");
        break;
      case "edit":
        openEdit(repo, from);
        break;
      case "workspace":
        openRepository(repo, from);
        break;
      case "publish":
        if (status?.target && status?.targetIdentity && status?.head && status?.branch) {
          openGitTargetConfirmModal({
            title: "确认发布分支",
            description: "将在远端创建此分支并推送当前提交。请核对目标地址。",
            localBranch: status.branch,
            newTarget: `${status.target.remote}/${status.target.branch}`,
            newUrl: status.targetIdentity.fetchUrl,
            remoteLabel: "发布目标",
            remoteIcon: "ri-upload-cloud-2-line",
            checklist: [
              { tone: "success", text: "读取地址与推送地址一致，各只有一条" },
              { tone: "warning", text: "远端当前不存在该分支，确认后会新建远端分支" },
            ],
            confirmLabel: "发布分支",
            cancelLabel: "取消",
            onConfirm: async () => {
              const result = await invoke("run_git_project_sync", {
                id: repo.id,
                mode: "publish",
                expected: {
                  branch: status.branch,
                  target: status.target,
                  targetIdentity: status.targetIdentity,
                },
              });
              return () => {
                feedback(`${repo.name} · ${gitResultText(result)}`, result.phase === "failed");
                refresh();
              };
            },
          });
        } else {
          openRepository(repo, from);
        }
        break;
      default:
        void runSyncOrRefresh(false);
        break;
    }
  }

  control("open").addEventListener("click", () => openRepository(repo, from));
  control("open-folder").addEventListener("click", () => {
    void invoke("git_project_file", { id: repo.id, action: "open", path: [] })
      .catch((error) => feedback(String(error), true));
  });
  control("refresh-status").addEventListener("click", () => void runSyncOrRefresh(true));
  split.addEventListener("activate", handlePrimaryAction);
  split.addEventListener("select", ({ detail }) => {
    if (detail.value === "refresh") void runSyncOrRefresh(true);
    else if (detail.value === "open") openRepository(repo, from);
    else if (detail.value === "history") openRepository(repo, from, "history");
  });

  queueMicrotask(() => {
    const mainBtn = split.querySelector(".ui-split-button__main button");
    if (mainBtn && split.dataset.syncHint) mainBtn.title = split.dataset.syncHint;
    const menuTrigger = control("more")?.querySelector("button");
    menuTrigger?.setAttribute("aria-haspopup", "menu");
    menuTrigger?.setAttribute("aria-label", "更多操作");
    menuTrigger?.setAttribute("aria-expanded", "false");
  });

  let menu;
  function openMenu(position) {
    const menuTrigger = control("more").querySelector("button");
    menu = UiContextMenu.open({
      ...(position ?? { anchor: menuTrigger, placement: "auto" }),
      className: "git-card-menu",
      keyboardNavigation: true,
      items: [
        { label: "项目设置", icon: "ri-settings-4-line", onClick: () => openEdit(repo, from) },
        {
          label: repo.pinned ? "取消置顶" : "置顶",
          icon: repo.pinned ? "ri-pushpin-fill" : "ri-pushpin-line",
          onClick: () => {
            void invoke("set_git_project_pinned", { id: repo.id, pinned: !repo.pinned })
              .then(refresh)
              .catch((error) => feedback(String(error), true));
          },
        },
        { divider: true },
        { label: "打开仓库工作台", icon: "ri-git-repository-line", onClick: () => openRepository(repo, from) },
        { label: "提交历史", icon: "ri-history-line", onClick: () => openRepository(repo, from, "history") },
        { label: "文件浏览", icon: "ri-folder-3-line", onClick: () => openRepository(repo, from, "files") },
        { divider: true },
        {
          label: "移除项目",
          icon: "ri-delete-bin-line",
          danger: true,
          disabled: repo.running,
          onClick: () => openRemoveConfirm(repo, feedback, refresh),
        },
      ],
      onClose() {
        menuTrigger.setAttribute("aria-expanded", "false");
        menuTrigger.removeAttribute("aria-controls");
        if (menuTrigger.isConnected && menu?.contains(document.activeElement)) menuTrigger.focus();
      },
    });
    menuTrigger.setAttribute("aria-expanded", "true");
    menuTrigger.setAttribute("aria-controls", menu.id);
  }

  control("more").addEventListener("click", () => openMenu());
  control("open").addEventListener("contextmenu", (event) => {
    event.preventDefault();
    openMenu({ x: event.clientX, y: event.clientY });
  });
  control("open").addEventListener("keydown", (event) => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      openMenu();
    }
  });

  return card;
}
