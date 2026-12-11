/**
 * GitSyncOverview — Git 仓库工作台顶部常驻同步总览（约 96px）。
 * 展示语气图标、状态句、本地 ⇄ 远端流向条（含非零 ↑/↓ 徽章与地址核验盾牌）与唯一后续操作。
 */

let openDialogRef = null;
if (typeof customElements !== "undefined") {
  void import("my-tauri-ui-kit/components/dialog.js").then((mod) => {
    openDialogRef = mod.openDialog;
  });
}
import {
  formatRelativeTime,
  gitPhasePresentation,
  gitTarget,
  gitTargetBlocked,
} from "./git-status.js";

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function iconEl(name, extraClass = "") {
  const icon = document.createElement("i");
  icon.className = extraClass ? `${name} ${extraClass}` : name;
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

export function buildGitGuidanceBody(kind, status, doc = document) {
  const isInProgress = kind === "help-in-progress";
  const wrap = doc.createElement("div");
  wrap.className = "git-form";
  const p1 = doc.createElement("p");
  const p2 = doc.createElement("p");
  p2.className = "gs-muted";
  if (isInProgress) {
    p1.textContent = status?.message || "当前仓库存在尚未完成的合并、变基或 cherry-pick 操作。";
    p2.textContent = "请在终端或 Git 客户端中解决冲突并完成（或中止）当前操作，然后回到此处点击「刷新」。";
  } else {
    const branchStrong = doc.createElement("strong");
    branchStrong.textContent = status?.branch || "";
    const targetStrong = doc.createElement("strong");
    targetStrong.textContent = gitTarget(status);
    p1.append(
      doc.createTextNode("本地分支 "),
      branchStrong,
      doc.createTextNode(" 与远端 "),
      targetStrong,
      doc.createTextNode(" 各自产生了新提交，无法直接快进同步。"),
    );
    p2.textContent = "建议在终端或 Git 客户端中先执行合并（merge）或变基（rebase），解决可能的文件冲突后，回到 gogoSync 点击「刷新」即可继续推送。";
  }
  wrap.append(p1, p2);
  return wrap;
}

export function openGitGuidanceModal(kind, status) {
  const isInProgress = kind === "help-in-progress";
  const title = isInProgress ? "处理未完成的 Git 操作" : "处理本地与远端分叉";
  const body = buildGitGuidanceBody(kind, status);
  const launch = (openDialog) => {
    openDialog({
      title,
      size: "sm",
      body,
      footer: `<ui-button data-close variant="primary">知道了</ui-button>`,
      onOpen({ footerEl, close }) {
        footerEl.querySelector("[data-close]").addEventListener("click", close);
      },
    });
  };
  if (openDialogRef) launch(openDialogRef);
  else void import("my-tauri-ui-kit/components/dialog.js").then(({ openDialog }) => launch(openDialog));
}

export function createGitSyncOverview(container, {
  repo,
  onRefresh,
  onSync,
  onEdit,
  onOpenChanges,
  onPublish,
  onSwitchBranch,
  onOpenFolder,
} = {}) {
  const panel = document.createElement("ui-panel");
  panel.setAttribute("variant", "flat");
  panel.setAttribute("density", "compact");
  panel.className = "gs-overview-panel";

  const hero = el("div", "gs-hero");
  const iconWrap = el("span", "gs-hero__icon");
  const iconNode = iconEl("ri-question-line");
  iconWrap.append(iconNode);

  const textCol = el("div", "gs-hero__text");
  const titleEl = el("h3", "gs-hero__title");
  titleEl.setAttribute("aria-live", "polite");
  const flowEl = el("div", "gs-flow");
  const detailEl = el("p", "gs-hero__detail");
  detailEl.hidden = true;
  textCol.append(titleEl, flowEl, detailEl);

  const actionsEl = el("div", "gs-hero__actions");
  const checkedEl = el("span", "gs-hero__checked");
  const refreshBtn = document.createElement("ui-button");
  refreshBtn.setAttribute("variant", "ghost");
  refreshBtn.setAttribute("size", "sm");
  refreshBtn.dataset.gitWrite = "";
  refreshBtn.innerHTML = '<i slot="icon" class="ri-refresh-line" aria-hidden="true"></i>刷新';
  refreshBtn.addEventListener("click", () => onRefresh?.());

  const nextSlot = el("span", "gs-hero__next");
  actionsEl.append(checkedEl, refreshBtn, nextSlot);

  hero.append(iconWrap, textCol, actionsEl);
  panel.append(hero);
  container.replaceChildren(panel);

  let lastNextKey = "";

  function update(overview, { working = "", activeTab = "changes" } = {}) {
    if (!overview) return;
    const { status, settings } = overview;
    const pres = gitPhasePresentation(status, {
      working,
      staleMinutes: settings?.refreshMinutes ?? 10,
    });

    iconWrap.className = `gs-hero__icon is-${pres.tone}`;
    iconNode.className = pres.icon;
    titleEl.textContent = pres.overviewLabel || pres.label;

    // 构造流向条：本地分支 —↑/↓— 远端分支(盾牌) + 本地目录
    flowEl.replaceChildren();
    const localEnd = el("span", "gs-flow__end");
    localEnd.append(
      iconEl("ri-computer-line"),
      document.createTextNode(status.branch ? "本地 " : ""),
      el("b", "", status.branch || "分离 HEAD"),
    );
    flowEl.append(localEnd);

    const link = el("span", "gs-flow__link");
    const ahead = Number(status.ahead) || 0;
    const behind = Number(status.behind) || 0;
    if (ahead > 0) {
      const badge = document.createElement("ui-status-badge");
      badge.setAttribute("tone", "info");
      badge.setAttribute("size", "sm");
      badge.setAttribute("icon", "ri-arrow-up-line");
      badge.setAttribute("label", `${ahead} 待推送`);
      link.append(badge);
    }
    if (behind > 0) {
      const badge = document.createElement("ui-status-badge");
      badge.setAttribute("tone", "info");
      badge.setAttribute("size", "sm");
      badge.setAttribute("icon", "ri-arrow-down-line");
      badge.setAttribute("label", `${behind} 可拉取`);
      link.append(badge);
    }
    flowEl.append(link);

    const remoteEnd = el("span", "gs-flow__end");
    if (status.target) {
      const targetName = gitTarget(status);
      const blocked = gitTargetBlocked(status);
      remoteEnd.append(iconEl("ri-cloud-line"), el("b", "", targetName));
      if (!blocked && status.targetIdentity?.fetchUrl) {
        const shield = iconEl("ri-shield-check-line", "gs-tone-success");
        shield.title = `远端地址已核验\n${status.targetIdentity.fetchUrl}`;
        remoteEnd.append(shield);
      } else {
        const warn = iconEl("ri-error-warning-line", "gs-tone-warning");
        warn.title = status.remoteError || "同步目标地址尚未核验，请在项目设置中确认";
        remoteEnd.append(warn);
      }
      if (status.targetIdentity?.fetchUrl) {
        remoteEnd.title = status.targetIdentity.fetchUrl;
      }
    } else {
      remoteEnd.append(iconEl("ri-cloud-off-line"), el("span", "gs-muted", "未设置同步目标"));
    }
    flowEl.append(remoteEnd);

    const folderBtn = document.createElement("button");
    folderBtn.type = "button";
    folderBtn.className = "gs-flow__path";
    folderBtn.title = `在资源管理器中打开\n${repo.localPath}`;
    folderBtn.append(iconEl("ri-folder-open-line"), el("span", "gs-ellipsis", repo.localPath));
    folderBtn.addEventListener("click", () => onOpenFolder?.());
    flowEl.append(folderBtn);

    // 必要时补一行简短辅助说明（如失败原因、核对提示或分叉说明，绝不外泄裸 Git 错误）
    const extraNote = (pres.phase === "failed" || pres.phase === "confirmTarget" || pres.phase === "inProgress")
      ? [pres.hint, status.verifiedAt ? `上次核对远端：${formatRelativeTime(status.verifiedAt)}` : ""].filter(Boolean).join(" · ")
      : "";
    detailEl.textContent = extraNote;
    detailEl.hidden = !extraNote;

    checkedEl.textContent = status.checkedAt
      ? `${formatRelativeTime(status.checkedAt, { compact: true })}检查`
      : "尚未检查";
    checkedEl.title = status.checkedAt
      ? `最近检查：${new Date(status.checkedAt * 1000).toLocaleString()}`
      : "尚未检查远端";

    refreshBtn.disabled = Boolean(working);

    // 唯一后续按钮：有改动时总览不放重复主按钮；unborn 且已在待提交页时也不重复
    let nextSpec = pres.overviewAction;
    if (nextSpec?.action === "changes" && activeTab === "changes") nextSpec = null;
    if (nextSpec?.action === "publish" && (!status.head || !status.targetIdentity)) nextSpec = null;

    const nextKey = nextSpec ? `${nextSpec.action}:${nextSpec.label}:${nextSpec.variant}:${Boolean(working)}` : "none";
    if (nextKey !== lastNextKey) {
      lastNextKey = nextKey;
      nextSlot.replaceChildren();
      if (nextSpec) {
        const btn = document.createElement("ui-button");
        btn.setAttribute("size", "sm");
        if (nextSpec.variant && nextSpec.variant !== "default") btn.setAttribute("variant", nextSpec.variant);
        btn.disabled = Boolean(working);
        btn.dataset.gitWrite = "";
        if (nextSpec.icon) {
          const glyph = iconEl(nextSpec.icon);
          glyph.setAttribute("slot", "icon");
          btn.append(glyph);
        }
        btn.append(document.createTextNode(nextSpec.label));
        btn.addEventListener("click", () => {
          switch (nextSpec.action) {
            case "sync": onSync?.(); break;
            case "edit": onEdit?.(); break;
            case "changes": onOpenChanges?.(); break;
            case "publish": onPublish?.(); break;
            case "switch-branch": onSwitchBranch?.(); break;
            case "help-diverged":
            case "help-in-progress":
              openGitGuidanceModal(nextSpec.action, status);
              break;
            default: break;
          }
        });
        nextSlot.append(btn);
      }
    }
  }

  return { update, element: panel };
}
