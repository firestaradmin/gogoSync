/**
 * GitTargetConfirm — 同步目标核对卡与写入目标确认弹窗。
 * 供 Git 项目设置页、分支与远端写入确认及卡片发布分支共用。
 */

import { openDialog } from "my-tauri-ui-kit/global";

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

/**
 * 渲染同步目标核对卡。
 * @param {object} opts
 * @param {"current"|"changed"|"old"|"invalid"} [opts.variant="current"]
 */
export function renderGitTargetCard({
  variant = "current",
  localBranch = "",
  remoteTarget = "",
  remoteLabel = "远端分支",
  remoteIcon = "ri-cloud-line",
  url = "",
  metaNote = "",
  oldTarget = "",
  oldUrl = "",
  currentUrl = "",
  directionIcon = "ri-arrow-left-right-line",
} = {}) {
  const card = el("div", "gs-target");
  if (variant === "changed") card.classList.add("is-changed");
  if (variant === "old") card.classList.add("is-old");
  if (variant === "invalid") card.classList.add("is-invalid");

  if (variant === "old") {
    const row = el("div", "gs-target__old-row");
    row.append(
      el("span", "gs-muted", "原目标"),
      el("b", "gs-mono gs-strike", oldTarget || "未设置"),
    );
    if (oldUrl) {
      const urlSpan = el("span", "gs-muted gs-mono gs-ellipsis", oldUrl);
      urlSpan.title = oldUrl;
      row.append(urlSpan);
    }
    card.append(row);
    return card;
  }

  if (variant === "invalid") {
    const grid = el("div", "gs-target__compare");
    const addLine = (label, iconName, toneClass, value, strike = false) => {
      const labelEl = el("span", "gs-muted", label);
      const glyph = iconEl(iconName, toneClass);
      const valEl = el("span", `gs-mono gs-ellipsis${strike ? " gs-strike" : ""}`, value || "未设置");
      valEl.title = value || "";
      grid.append(labelEl, glyph, valEl);
    };
    addLine("上次确认", "ri-close-circle-line", "gs-tone-danger", oldUrl || oldTarget || "原目标已失效", true);
    addLine("当前地址", "ri-question-line", "gs-tone-warning", currentUrl || "尚未核验");
    card.append(grid);
    return card;
  }

  const route = el("div", "gs-target__route");
  const localEnd = el("div", "gs-target__end");
  const localLabel = el("span");
  localLabel.append(iconEl("ri-computer-line"), document.createTextNode("本地分支"));
  const localName = el("b", "", localBranch || "分离 HEAD");
  localName.title = localBranch || "分离 HEAD";
  localEnd.append(localLabel, localName);

  const arrow = el("span", "gs-target__arrow");
  arrow.append(iconEl(variant === "changed" ? "ri-arrow-right-line" : directionIcon));

  const remoteEnd = el("div", "gs-target__end");
  const rLabel = el("span");
  rLabel.append(iconEl(remoteIcon), document.createTextNode(remoteLabel));
  const rName = el("b", "", remoteTarget || "未设置");
  rName.title = remoteTarget || "未设置";
  remoteEnd.append(rLabel, rName);

  route.append(localEnd, arrow, remoteEnd);
  card.append(route);

  if (url || metaNote) {
    const meta = el("div", "gs-target__meta");
    if (url) {
      meta.append(iconEl("ri-link"));
      const urlNode = el("span", "gs-mono gs-ellipsis", url);
      urlNode.title = url;
      meta.append(urlNode);
    }
    if (metaNote) {
      const noteNode = el("span", "gs-target__note", metaNote);
      meta.append(noteNode);
    }
    card.append(meta);
  }
  return card;
}

/**
 * 渲染检查清单项（用于目标确认弹窗）。
 */
export function renderTargetChecklist(items = []) {
  const list = el("div", "gs-checklist");
  for (const item of items) {
    const row = el("div", "gs-checklist__item");
    const iconName = item.tone === "danger"
      ? "ri-close-circle-line"
      : item.tone === "warning"
        ? "ri-error-warning-line"
        : "ri-checkbox-circle-line";
    const toneClass = item.tone === "danger"
      ? "gs-tone-danger"
      : item.tone === "warning"
        ? "gs-tone-warning"
        : "gs-tone-success";
    row.append(iconEl(iconName, toneClass), el("span", "", item.text));
    list.append(row);
  }
  return list;
}

/**
 * 打开带 GitTargetConfirm 核对卡的确认弹窗。
 */
export function openGitTargetConfirmModal({
  title = "确认新的同步目标",
  description = "保存后，立即同步和定时同步都会写入下面的远端分支。请核对地址是否是你要的那一个。",
  oldTarget = "",
  oldUrl = "",
  localBranch = "",
  newTarget = "",
  newUrl = "",
  remoteLabel = "新目标",
  remoteIcon = "ri-hard-drive-2-line",
  checklist = [],
  confirmLabel = "确认并保存",
  cancelLabel = "返回修改",
  onConfirm,
}) {
  const body = el("div", "gs-confirm-modal");
  if (description) body.append(el("p", "gs-muted", description));
  if (oldTarget || oldUrl) {
    body.append(renderGitTargetCard({ variant: "old", oldTarget, oldUrl }));
  }
  body.append(renderGitTargetCard({
    variant: "changed",
    localBranch,
    remoteTarget: newTarget,
    remoteLabel,
    remoteIcon,
    url: newUrl,
  }));
  if (checklist.length) {
    body.append(renderTargetChecklist(checklist));
  }
  const statusEl = el("p", "git-feedback");
  statusEl.setAttribute("role", "status");
  body.append(statusEl);

  const footerFrag = document.createDocumentFragment();
  const cancelEl = document.createElement("ui-button");
  cancelEl.setAttribute("data-cancel", "");
  cancelEl.setAttribute("variant", "ghost");
  cancelEl.textContent = cancelLabel;
  const confirmEl = document.createElement("ui-button");
  confirmEl.setAttribute("data-confirm", "");
  confirmEl.setAttribute("variant", "primary");
  confirmEl.textContent = confirmLabel;
  footerFrag.append(cancelEl, confirmEl);

  return openDialog({
    title,
    size: "sm",
    body,
    footer: footerFrag,
    onOpen({ bodyEl, footerEl, close }) {
      const cancelBtn = footerEl.querySelector("[data-cancel]");
      const confirmBtn = footerEl.querySelector("[data-confirm]");
      cancelBtn.addEventListener("click", close);
      confirmBtn.addEventListener("click", async () => {
        if (confirmBtn.disabled) return;
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        statusEl.textContent = "正在处理…";
        try {
          const after = await onConfirm?.();
          if (bodyEl.isConnected) {
            close();
            after?.();
          }
        } catch (error) {
          if (bodyEl.isConnected) {
            statusEl.textContent = String(error);
            confirmBtn.disabled = false;
            cancelBtn.disabled = false;
          }
        }
      });
    },
  });
}
