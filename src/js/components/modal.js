/**
 * modal.js - 通用模态对话框帮助函数（demo 层）
 * 供设置弹窗与颜色选择器共用：蒙版 + 居中 + 标题 + 脚注 + Esc/遮罩/× 关闭 +
 * 焦点管理（进入聚焦 + Tab 陷阱 + 关闭还原）+ 背景滚动锁。
 * 样式见 css/features/settings.css（.modal-*，均复用库的表面/玻璃/强调色令牌）。
 */

const OVERLAY_Z = 2147483000;

/**
 * 弹窗尺寸按当前窗口自动推算（打开时计算一次、之后固定），
 * 映射：[窗口比例, 最小 px, 最大 px]。height 仅 md/lg（设置类弹窗）设为固定值，
 * sm（如颜色选择器）内容自适应、仅做最大高度约束。
 */
const SIZE_SCALE = {
  sm: { w: [0.5, 420, 540], h: [0.66, 340, 620] },
  md: { w: [0.62, 560, 900], h: [0.78, 460, 920] },
  lg: { w: [0.8, 760, 1200], h: [0.84, 560, 1100] },
};

function clamp(v, min, max) {
  return Math.round(Math.min(max, Math.max(min, v)));
}

/**
 * 打开一个模态对话框。
 * @param {Object} opts
 * @param {String} [opts.title] 标题
 * @param {String|Node} [opts.body] 主体内容
 * @param {String|Node} [opts.footer] 脚注内容（可选）
 * @param {('sm'|'md'|'lg')} [opts.size='md'] 尺寸（对应 .modal--sm/md/lg）
 * @param {(ctx:{root,panel,bodyEl,footerEl,close})=>void} [opts.onOpen]
 *   打开后立刻回调，用于绑定内容交互（拿到 close 关闭句柄）。
 * @param {Function} [opts.onClose] 关闭后回调
 * @returns {{root,panel,bodyEl,footerEl,close}}
 */
export function openModal({
  title = "",
  body = "",
  footer = "",
  size = "md",
  onOpen,
  onClose,
} = {}) {
  const restoreFocus = document.activeElement;
  const scrollEl = document.querySelector(".content__body");
  const prevOverflow = scrollEl ? scrollEl.style.overflowY : "";

  const root = document.createElement("div");
  root.className = "modal-root";
  root.style.cssText =
    `position: fixed; inset: 0; z-index: ${OVERLAY_Z}; display: flex; align-items: center; justify-content: center;`;

  const titleId = `modal-title-${Math.random().toString(36).slice(2, 8)}`;
  root.innerHTML = `
    <div class="modal-backdrop"></div>
    <div class="modal modal--${size}" role="dialog" aria-modal="true" aria-labelledby="${titleId}" tabindex="-1">
      <header class="modal-header">
        <h3 id="${titleId}" class="modal-title">${escapeHtml(title)}</h3>
        <button type="button" class="modal-close" aria-label="关闭"><i class="ri-close-line"></i></button>
      </header>
      <div class="modal-body"></div>
      ${footer ? `<footer class="modal-footer"></footer>` : ""}
    </div>
  `;
  document.body.appendChild(root);

  const panel = root.querySelector(".modal");
  const bodyEl = root.querySelector(".modal-body");
  const footerEl = root.querySelector(".modal-footer") ?? null;

  if (typeof body === "string") bodyEl.innerHTML = body;
  else if (body?.nodeType) bodyEl.appendChild(body);
  if (footerEl && typeof footer === "string") footerEl.innerHTML = footer;
  else if (footerEl && footer?.nodeType) footerEl.appendChild(footer);

  if (scrollEl) scrollEl.style.overflowY = "hidden";

  // 弹窗尺寸固定（打开时按当前窗口推算，后续不随窗口/内容重新伸缩）
  const winW = window.innerWidth || document.documentElement?.clientWidth || 960;
  const winH = window.innerHeight || document.documentElement?.clientHeight || 720;
  const scale = SIZE_SCALE[size] || SIZE_SCALE.md;
  const width = Math.min(clamp(winW * scale.w[0], scale.w[1], scale.w[2]), winW - 32);
  const maxHeight = Math.min(clamp(winH * scale.h[0], scale.h[1], scale.h[2]), winH - 32);
  panel.style.width = `${width}px`;
  panel.style.maxHeight = `${maxHeight}px`;
  if (size === "md" || size === "lg") {
    panel.style.height = `${maxHeight}px`;
  }

  /** 当前弹窗是否为最顶层（叠放时仅顶层处理 Esc/Tab）。 */
  const isTopmost = () => {
    const roots = document.querySelectorAll(".modal-root");
    return roots.length > 0 && roots[roots.length - 1] === root;
  };

  const focusables = () =>
    [...panel.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )].filter((el) => el.offsetParent !== null);

  const onKeydown = (e) => {
    if (!isTopmost()) return;
    if (e.key === "Escape") {
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== "Tab") return;
    const list = focusables();
    if (!list.length) {
      e.preventDefault();
      return;
    }
    const first = list[0];
    const last = list[list.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && active === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    } else if (!panel.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  };
  document.addEventListener("keydown", onKeydown, true);

  root.querySelector(".modal-close").addEventListener("click", close);
  root.querySelector(".modal-backdrop").addEventListener("click", close);

  function close() {
    document.removeEventListener("keydown", onKeydown, true);
    if (scrollEl) scrollEl.style.overflowY = prevOverflow;
    root.remove();
    if (restoreFocus && document.contains(restoreFocus)) restoreFocus.focus();
    onClose?.();
  }

  // 组装内容（onOpen 里绑定交互/初始化后）再聚焦，避免落在关闭按钮上
  const ctx = { root, panel, bodyEl, footerEl, close };
  onOpen?.(ctx);

  // 进入聚焦：优先聚焦主体区首个可聚焦元素，其次面板容器，避免落到头部关闭按钮
  const bodyFirst = focusables().find((el) => bodyEl.contains(el));
  (bodyFirst || panel).focus();

  return ctx;
}

/** 标题转义，避免 HTML 注入 */
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  }[c]));
}
