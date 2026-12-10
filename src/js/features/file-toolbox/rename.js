import { formatCount } from "../toolbox-history.js";
import {
  appendSafeHighlightedSegments,
  computeRenameExample,
  splitPathParts,
  summarizeParentFolders,
} from "../toolbox-workbench.js";
import { createBatchView, integer } from "./batch-view.js";

const RENAME_MODES = [
  { value: "insert", label: "插入编号" },
  { value: "number", label: "整名编号" },
  { value: "prefix", label: "加前缀" },
  { value: "suffix", label: "加后缀" },
  { value: "replace", label: "替换文字" },
  { value: "remove", label: "移除字符" },
];

const MODE_LABELS = Object.fromEntries(RENAME_MODES.map((m) => [m.value, m.label]));

function highlightTargetSegments(sourcePath, targetPath) {
  const { name: oldName } = splitPathParts(sourcePath);
  const { name: newName } = splitPathParts(targetPath);
  if (!oldName || !newName || oldName === newName) return null;
  let prefixLen = 0;
  while (prefixLen < oldName.length && prefixLen < newName.length && oldName[prefixLen] === newName[prefixLen]) {
    prefixLen += 1;
  }
  let oldEnd = oldName.length;
  let newEnd = newName.length;
  while (oldEnd > prefixLen && newEnd > prefixLen && oldName[oldEnd - 1] === newName[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const segments = [];
  if (prefixLen > 0) segments.push({ text: newName.slice(0, prefixLen), highlight: false });
  if (newEnd > prefixLen) segments.push({ text: newName.slice(prefixLen, newEnd), highlight: true });
  if (newEnd < newName.length) segments.push({ text: newName.slice(newEnd), highlight: false });
  return segments;
}

export const mountRename = createBatchView({
  tool: "rename",
  route: "batch-rename",
  title: "批量重命名",
  targetColumnLabel: "新文件名",
  readyLabel: () => "将改名",
  doneLabel: () => "已重命名",
  actionIcon: "ri-edit-2-line",
  actionLabel: (_values, count) => (count > 0 ? `重命名 ${formatCount(count)} 个文件` : "重命名文件"),
  cancelTooltip: "已开始写入的关联改名会完成或回退后再停止",
  emptyState: {
    icon: "ri-edit-2-line",
    heading: "选择或拖入要重命名的文件",
    desc: "支持插入编号、前后缀、替换与移除字符，改名前自动逐项预览并标出冲突",
    dropHint: "支持直接拖入多个文件",
    buttonLabel: "选择文件",
    buttonIcon: "ri-file-add-line",
    pickKey: "paths",
    actionHint: "选择文件后将自动生成预览",
  },
  initial: {
    paths: [],
    mode: "insert",
    preserveExtension: true,
    start: "1",
    step: "1",
    digits: "3",
    position: "0",
    count: "1",
    side: "head",
    text: "",
    find: "",
    replacement: "",
  },
  fields: `
    <div class="gs-tool__section">
      <div class="gs-step-head">
        <span class="gs-step-head__badge">1</span>
        <h3>选择文件</h3>
        <span class="gs-step-head__actions">
          <ui-button data-clear-files variant="ghost" size="sm">清空</ui-button>
        </span>
      </div>
      <ui-path-field
        data-pick="paths"
        mode="files"
        browse-label="添加"
        placeholder="选择或拖入文件"
        droppable
      ></ui-path-field>
    </div>

    <div class="gs-tool__section">
      <div class="gs-step-head">
        <span class="gs-step-head__badge">2</span>
        <h3>改名规则</h3>
      </div>
      <ui-chip-group class="gs-rule-chips" data-field="mode" mode="single" value="insert" aria-label="改名规则"></ui-chip-group>

      <div class="gs-rule-card">
        <div data-rule="insert number" class="gs-rule-fields">
          <div class="gs-field">
            <span class="gs-field__label">起始编号</span>
            <ui-stepper data-field="start" aria-label="起始编号" value="1"></ui-stepper>
          </div>
          <div class="gs-field">
            <span class="gs-field__label">步长</span>
            <ui-stepper data-field="step" aria-label="步长" value="1"></ui-stepper>
          </div>
          <div class="gs-field">
            <span class="gs-field__label">最少位数</span>
            <ui-stepper data-field="digits" aria-label="最少位数" value="3" min="1" max="19"></ui-stepper>
          </div>
          <div class="gs-field" data-rule="insert">
            <span class="gs-field__label"><span>插入位置</span><span class="gs-xs gs-muted">0 表示开头</span></span>
            <ui-stepper data-field="position" aria-label="插入位置" value="0" min="0"></ui-stepper>
          </div>
        </div>

        <div data-rule="prefix suffix" class="gs-rule-fields gs-rule-fields--single" hidden>
          <div class="gs-field">
            <span class="gs-field__label">添加的文字</span>
            <ui-input data-field="text" aria-label="添加的文字" maxlength="255" placeholder="输入前缀或后缀文本"></ui-input>
          </div>
        </div>

        <div data-rule="replace" class="gs-rule-fields" hidden>
          <div class="gs-field">
            <span class="gs-field__label">查找</span>
            <ui-input data-field="find" aria-label="查找内容" maxlength="255" placeholder="区分大小写"></ui-input>
          </div>
          <div class="gs-field">
            <span class="gs-field__label">替换为</span>
            <ui-input data-field="replacement" aria-label="替换为" maxlength="255" placeholder="留空即删除"></ui-input>
          </div>
        </div>

        <div data-rule="remove" class="gs-rule-fields" hidden>
          <div class="gs-field">
            <span class="gs-field__label">移除方向</span>
            <ui-segmented-control data-field="side" size="sm" aria-label="移除方向" value="head"></ui-segmented-control>
          </div>
          <div class="gs-field">
            <span class="gs-field__label">字符数</span>
            <ui-stepper data-field="count" aria-label="字符数" value="1" min="1"></ui-stepper>
          </div>
        </div>

        <div class="gs-switch-row">
          <ui-switch data-field="preserveExtension" label="保留扩展名" checked></ui-switch>
          <span class="gs-xs gs-muted" data-rule-note></span>
        </div>
      </div>

      <div class="gs-example" data-example aria-live="polite">
        <span class="gs-example__tag">示例</span>
        <span class="gs-example__name" data-example-before></span>
        <i class="ri-arrow-right-line gs-arrow" aria-hidden="true"></i>
        <span class="gs-example__name" data-example-after></span>
      </div>
    </div>

    <ui-disclosure heading="排序与范围" summary="按完整路径排序" persist-key="gogosync:rename-advanced">
      <ul class="gs-note-list">
        <li>选中文件按完整路径排序后依次编号。</li>
        <li>同目录重名、改名后重名或系统/同步保留名会在预览中标红并跳过。</li>
        <li>中途停止时，已开始写入的关联改名会完成或安全回退后再结束。</li>
      </ul>
    </ui-disclosure>
  `,
  setup(container, values, ctx) {
    const modeChips = container.querySelector('[data-field="mode"]');
    modeChips.items = RENAME_MODES;
    modeChips.value = values.mode;

    const sideControl = container.querySelector('[data-field="side"]');
    sideControl.options = [
      { value: "head", label: "从开头" },
      { value: "tail", label: "从末尾" },
    ];
    sideControl.value = values.side;

    const preserveSwitch = container.querySelector('[data-field="preserveExtension"]');
    preserveSwitch.checked = values.preserveExtension;

    const pathField = container.querySelector('[data-pick="paths"]');
    const clearBtn = container.querySelector("[data-clear-files]");
    const ruleGroups = [...container.querySelectorAll("[data-rule]")];
    const ruleNote = container.querySelector("[data-rule-note]");
    const exampleBefore = container.querySelector("[data-example-before]");
    const exampleAfter = container.querySelector("[data-example-after]");

    clearBtn.addEventListener("click", () => {
      values.paths = [];
      ctx.clearScope();
    });

    return (current, { locked }) => {
      const count = current.paths.length;
      clearBtn.disabled = locked || count === 0;
      pathField.value = count ? `已选 ${formatCount(count)} 个文件` : "";
      pathField.hint = count ? summarizeParentFolders(current.paths) : "";

      for (const group of ruleGroups) {
        group.hidden = !group.dataset.rule.split(" ").includes(current.mode);
      }

      if (current.mode === "replace") {
        ruleNote.textContent = "区分大小写 · 替换每处匹配";
      } else if (current.mode === "insert") {
        ruleNote.textContent = "按文件名主体计数";
      } else {
        ruleNote.textContent = "";
      }

      const sampleName = count ? splitPathParts(current.paths[0]).name : "IMG_2041.JPG";
      const example = computeRenameExample(sampleName, current);
      exampleBefore.textContent = example.before;
      exampleBefore.title = example.before;
      exampleAfter.replaceChildren();
      if (example.error) {
        const errSpan = document.createElement("span");
        errSpan.className = "gs-tone-danger";
        errSpan.textContent = example.error;
        exampleAfter.appendChild(errSpan);
        exampleAfter.title = example.error;
      } else {
        appendSafeHighlightedSegments(exampleAfter, example.segments, {
          markTag: "span",
          markClass: "gs-hl",
          key: "highlight",
        });
        exampleAfter.title = example.segments.map((s) => s.text).join("");
      }
    };
  },
  canPreview: ({ paths }) => paths.length > 0,
  highlightTarget: highlightTargetSegments,
  summarizeTask(values, result) {
    const modeName = MODE_LABELS[values.mode] ?? values.mode;
    let detail = `${modeName} · ${formatCount(result.total)} 个文件`;
    if (values.mode === "replace" && values.find) {
      detail = `替换 “${values.find}” → “${values.replacement ?? ""}” · ${formatCount(result.total)} 个文件`;
    } else if ((values.mode === "prefix" || values.mode === "suffix") && values.text) {
      detail = `${modeName} “${values.text}” · ${formatCount(result.total)} 个文件`;
    }
    const folder = values.paths.length ? splitPathParts(splitPathParts(values.paths[0]).parent).name : "";
    return {
      title: folder ? `批量重命名 · ${folder}` : "批量重命名",
      detail,
      summary: `${formatCount(result.total)} 个文件`,
    };
  },
  buildRequest(values) {
    const { paths, mode, preserveExtension } = values;
    const rule = { mode, preserveExtension };
    if (mode === "insert" || mode === "number") {
      const minimum = Number.MIN_SAFE_INTEGER;
      rule.start = integer(values.start, "起始编号", minimum);
      rule.step = integer(values.step, "步长", minimum);
      if (rule.step === 0) throw new Error("步长须为非零整数。");
      rule.digits = integer(values.digits, "最少位数", 1, 19);
      if (mode === "insert") rule.position = integer(values.position, "插入位置");
    } else if (mode === "remove") {
      rule.count = integer(values.count, "字符数", 1);
      rule.tail = values.side === "tail";
    } else if (mode === "replace") {
      rule.find = values.find ?? "";
      if (!rule.find) throw new Error("请输入查找内容。");
      rule.replacement = values.replacement ?? "";
    } else {
      rule.text = values.text ?? "";
      if (!rule.text) throw new Error("请输入要添加的文字。");
    }
    return { command: "file_toolbox_rename", args: { paths, rule } };
  },
});
