import { formatCount } from "../toolbox-history.js";
import { checkPathContainment, splitPathParts } from "../toolbox-workbench.js";
import { createBatchView, integer } from "./batch-view.js";

const KINDS = [
  { value: "all", label: "全部类型" },
  { value: "image", label: "图片", icon: "ri-image-line" },
  { value: "video", label: "视频", icon: "ri-film-line" },
  { value: "audio", label: "音频", icon: "ri-music-2-line" },
  { value: "document", label: "文档", icon: "ri-file-text-line" },
  { value: "archive", label: "压缩包", icon: "ri-file-zip-line" },
];

const UNITS = [
  { value: "1", label: "B" },
  { value: "1024", label: "KiB" },
  { value: "1048576", label: "MiB" },
  { value: "1073741824", label: "GiB" },
];

const UNIT_LABELS = Object.fromEntries(UNITS.map((u) => [u.value, u.label]));

function describeSizeChip(values) {
  const min = String(values.minimum ?? "").trim();
  const max = String(values.maximum ?? "").trim();
  if (!min && !max) return "";
  const unit = UNIT_LABELS[values.unit] ?? "KiB";
  if (min && max) return `${min}–${max} ${unit}`;
  if (min) return `≥ ${min} ${unit}`;
  return `≤ ${max} ${unit}`;
}

export const mountOrganize = createBatchView({
  tool: "organize",
  route: "batch-organize",
  title: "批量文件整理",
  targetColumnLabel: "目标位置",
  readyLabel: ({ action }) => (action === "move" ? "将移动" : "将复制"),
  doneLabel: ({ action }) => (action === "move" ? "已移动" : "已复制"),
  actionIcon: "ri-folder-transfer-line",
  actionLabel: ({ action }, count) => {
    const verb = action === "move" ? "移动" : "复制";
    return count > 0 ? `${verb} ${formatCount(count)} 个文件` : `${verb}文件`;
  },
  cancelTooltip: "当前文件传输完成后将停止处理后续文件",
  emptyState: {
    icon: "ri-folder-transfer-line",
    heading: "选择源文件夹与目标文件夹",
    desc: "按类型、扩展名与大小筛选文件，自动保留相对目录结构，不覆盖同名文件",
    dropHint: "支持拖入源文件夹或目标文件夹",
    buttonLabel: "选择源文件夹",
    buttonIcon: "ri-folder-open-line",
    pickKey: "source",
    actionHint: "选好源与目标文件夹后将自动预览",
  },
  initial: {
    action: "copy",
    source: "",
    target: "",
    kind: "all",
    extensions: "",
    minimum: "",
    maximum: "",
    unit: "1024",
  },
  fields: `
    <div class="gs-tool__section">
      <div class="gs-step-head">
        <span class="gs-step-head__badge">1</span>
        <h3>整理方式与路径</h3>
      </div>
      <div class="gs-org-route">
        <ui-segmented-control data-field="action" size="sm" aria-label="整理方式" value="copy"></ui-segmented-control>
        <ui-path-field
          data-pick="source"
          data-field="source"
          mode="directory"
          label="源文件夹"
          placeholder="选择或拖入源文件夹"
          droppable
        ></ui-path-field>
        <ui-path-field
          data-pick="target"
          data-field="target"
          mode="directory"
          label="目标文件夹"
          placeholder="选择或拖入目标文件夹"
          droppable
        ></ui-path-field>
      </div>
    </div>

    <div class="gs-tool__section">
      <div class="gs-step-head">
        <span class="gs-step-head__badge">2</span>
        <h3>筛选条件</h3>
      </div>
      <ui-chip-group data-field="kind" mode="single" value="all" aria-label="文件类型"></ui-chip-group>

      <div class="gs-active-filters" data-active-filters hidden></div>

      <div class="gs-rule-card">
        <div class="gs-field">
          <span class="gs-field__label">扩展名（留空不限）</span>
          <ui-input data-field="extensions" aria-label="扩展名" maxlength="1000" placeholder="例如 jpg, png"></ui-input>
        </div>
        <div class="gs-org-size-row">
          <div class="gs-field">
            <span class="gs-field__label">最小大小</span>
            <ui-stepper data-field="minimum" variant="arrows" allow-empty aria-label="最小大小" min="0" placeholder="不限"></ui-stepper>
          </div>
          <div class="gs-field">
            <span class="gs-field__label">最大大小</span>
            <ui-stepper data-field="maximum" variant="arrows" allow-empty aria-label="最大大小" min="0" placeholder="不限"></ui-stepper>
          </div>
          <div class="gs-field">
            <span class="gs-field__label">单位</span>
            <ui-select data-field="unit" aria-label="大小单位" value="1024"></ui-select>
          </div>
        </div>
      </div>
    </div>

    <ui-disclosure heading="规则说明" summary="保留相对目录 · 跳过同名与链接" persist-key="gogosync:organize-advanced">
      <ul class="gs-note-list">
        <li>递归扫描源文件夹，并在目标位置保留相对目录结构。</li>
        <li>自动跳过目标已有同名项、符号链接、重解析点及同步/Git 内部文件。</li>
        <li>类型按扩展名判断，大小范围包含边界值，源与目标必须互不包含。</li>
      </ul>
    </ui-disclosure>
  `,
  setup(container, values, ctx) {
    const actionControl = container.querySelector('[data-field="action"]');
    actionControl.options = [
      { value: "copy", label: "复制", icon: "ri-file-copy-line" },
      { value: "move", label: "移动", icon: "ri-folder-transfer-line" },
    ];
    actionControl.value = values.action;

    const kindGroup = container.querySelector('[data-field="kind"]');
    kindGroup.items = KINDS;
    kindGroup.value = values.kind;

    const unitSelect = container.querySelector('[data-field="unit"]');
    unitSelect.options = UNITS;
    unitSelect.value = values.unit;

    const sourceField = container.querySelector('[data-pick="source"]');
    const targetField = container.querySelector('[data-pick="target"]');
    const minInput = container.querySelector('[data-field="minimum"]');
    const maxInput = container.querySelector('[data-field="maximum"]');
    const extInput = container.querySelector('[data-field="extensions"]');
    const activeFilters = container.querySelector("[data-active-filters]");

    let activeChipKey = "";

    return (current, { locked, validationError }) => {
      sourceField.value = current.source || "";
      targetField.value = current.target || "";
      targetField.error = validationError || "";

      const sizeText = describeSizeChip(current);
      const extText = String(current.extensions ?? "").trim();
      const nextChipKey = `${sizeText}|${extText}|${locked}`;
      if (activeChipKey !== nextChipKey) {
        activeChipKey = nextChipKey;
        const chips = [];
        if (sizeText) {
          const tag = document.createElement("ui-tag");
          tag.setAttribute("variant", "filter");
          tag.setAttribute("selected", "");
          tag.setAttribute("removable", "");
          tag.setAttribute("label", sizeText);
          if (locked) tag.setAttribute("disabled", "");
          tag.addEventListener("remove", () => {
            if (locked) return;
            values.minimum = "";
            values.maximum = "";
            minInput.value = "";
            maxInput.value = "";
            ctx.schedulePreview(false);
          });
          chips.push(tag);
        }
        if (extText) {
          const tag = document.createElement("ui-tag");
          tag.setAttribute("variant", "filter");
          tag.setAttribute("selected", "");
          tag.setAttribute("removable", "");
          tag.setAttribute("label", `扩展名: ${extText}`);
          if (locked) tag.setAttribute("disabled", "");
          tag.addEventListener("remove", () => {
            if (locked) return;
            values.extensions = "";
            extInput.value = "";
            ctx.schedulePreview(false);
          });
          chips.push(tag);
        }
        activeFilters.hidden = chips.length === 0;
        activeFilters.replaceChildren(...chips);
      }
    };
  },
  canPreview: ({ source, target }) => Boolean(source && target),
  validate: ({ source, target }) => checkPathContainment(source, target),
  summarizeTask(values, result) {
    const verb = values.action === "move" ? "移动" : "复制";
    const srcName = splitPathParts(values.source).name || values.source;
    const dstName = splitPathParts(values.target).name || values.target;
    return {
      title: `批量文件整理 · ${verb}`,
      detail: `${srcName} → ${dstName} · ${formatCount(result.total)} 个文件`,
      summary: `${formatCount(result.total)} 个文件`,
    };
  },
  buildRequest(values, rescan) {
    const containment = checkPathContainment(values.source, values.target);
    if (containment) throw new Error(containment);
    const units = Number(values.unit);
    const size = (key, label) => {
      if (!String(values[key] ?? "").trim()) return null;
      return integer(values[key], label, 0, Math.floor(Number.MAX_SAFE_INTEGER / units)) * units;
    };
    const minimum = size("minimum", "最小大小");
    const maximum = size("maximum", "最大大小");
    if (minimum != null && maximum != null && minimum > maximum) throw new Error("最小大小不能超过最大大小。");
    const { source, target, action, kind, extensions = "" } = values;
    return {
      command: "file_toolbox_organize",
      args: { request: { source, target, action, kind, extensions, minimum, maximum, rescan } },
    };
  },
});
