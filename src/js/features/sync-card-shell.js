/**
 * SyncCardShell — 普通同步卡片与 Git 同步卡片共用的同构骨架。
 * 保证完整视图与迷你视图高度、间距、基础分体主按钮与更多操作按钮完全一致。
 */

export function createSyncCardShell({
  extraClass = "",
  actionAttr = "data-action",
  menuLabel = "更多操作",
  splitMenuLabel = "更多同步操作",
  selectable = false,
} = {}) {
  const card = document.createElement("ui-panel");
  card.className = extraClass ? `project-card ${extraClass}` : "project-card";
  card.innerHTML = `<div class="project-card__body">
    <header class="project-card__header">
      ${selectable ? `<ui-checkbox class="project-card__selection" data-select-project hidden></ui-checkbox>` : ""}
      <h3 class="project-card__title"><ui-button class="project-card__name" variant="ghost" size="lg" ${actionAttr}="open">
        <span slot="icon" class="project-icon project-card__icon" aria-hidden="true"></span>
        <span class="project-card__name-label">
          <span class="project-card__name-row">
            <span data-field="name"></span>
            <span class="project-card__tags" data-field="tags" hidden></span>
          </span>
          <span data-field="protocol"></span>
        </span>
        <i class="ri-arrow-right-s-line project-card__chevron" aria-hidden="true"></i>
      </ui-button></h3>
    </header>
    <div class="project-card__location">
      <ui-button class="project-card__path" variant="ghost" size="sm" ${actionAttr}="open-folder">
        <i slot="icon" class="ri-folder-open-line" aria-hidden="true"></i><span data-field="path"></span>
      </ui-button>
    </div>
    <div class="project-card__status">
      <ui-button class="project-card__sync-info" variant="ghost" size="sm" ${actionAttr}="refresh-status">
        <i slot="icon" data-field="status-icon" aria-hidden="true"></i>
        <span class="project-card__sync-info-text">
          <span data-field="status-label"></span>
          <span class="project-card__time" data-field="status"></span>
        </span>
      </ui-button>
      <div class="project-card__badges" data-field="badges" hidden></div>
      <p data-field="error" class="is-error" hidden></p>
    </div>
    <div class="sync-file-progress" data-file-progress hidden></div>
    <footer class="project-card__actions">
      <div class="project-card__primary-actions">
        <ui-split-button size="sm" ${actionAttr}="sync" menu-label="${splitMenuLabel}">
          <i slot="icon" class="ri-refresh-line" data-field="primary-icon" aria-hidden="true"></i>
          <span data-field="primary-label">立即同步</span>
        </ui-split-button>
      </div>
      <div class="project-card__secondary-actions">
        <ui-button variant="ghost" size="sm" ${actionAttr}="more" title="${menuLabel}">
          <i slot="icon" class="ri-more-2-line" aria-hidden="true"></i><span>${menuLabel}</span>
        </ui-button>
      </div>
    </footer>
  </div>`;

  const field = (name) => card.querySelector(`[data-field="${name}"]`);
  const control = (action) => card.querySelector(`[${actionAttr}="${action}"]`);

  return {
    card,
    field,
    control,
    setBadges(badges = []) {
      const container = field("badges");
      if (!badges.length) {
        container.hidden = true;
        container.replaceChildren();
        return;
      }
      container.hidden = false;
      container.replaceChildren(...badges.map((badge) => {
        const el = document.createElement("ui-status-badge");
        el.setAttribute("size", "sm");
        if (badge.tone) el.setAttribute("tone", badge.tone);
        if (badge.icon) el.setAttribute("icon", badge.icon);
        if (badge.label) el.setAttribute("label", badge.label);
        if (badge.count != null && badge.count !== "") el.setAttribute("count", String(badge.count));
        if (badge.quiet) el.setAttribute("quiet", "");
        return el;
      }));
    },
  };
}
