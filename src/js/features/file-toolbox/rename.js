import { createBatchView, integer, segment, textField } from "./batch-view.js";

const methods = [
  ["insert", "插入编号"], ["number", "整名编号"], ["prefix", "加前缀"],
  ["suffix", "加后缀"], ["replace", "替换"], ["remove", "移除字符"],
];

export const mountRename = createBatchView({
  tool: "rename",
  initial: { paths: [], mode: "insert", preserveExtension: true, start: "1", step: "1", digits: "3", position: "0", count: "1", side: "head" },
  fields: `
    <div class="file-toolbox__actions">
      <ui-button data-pick="paths"><i slot="icon" class="ri-file-add-line" aria-hidden="true"></i>选择文件</ui-button>
      <span class="file-toolbox__hint" data-selection></span>
      <label class="file-toolbox__check"><input type="checkbox" data-field="preserveExtension" checked> 保留扩展名</label>
    </div>
    <ui-segmented-control data-field="mode" aria-label="改名规则"></ui-segmented-control>
    <div data-rule="insert number" class="file-toolbox__fields">
      ${textField("start", "起始编号", 'type="number"')}
      ${textField("step", "步长", 'type="number"')}
      ${textField("digits", "最少位数", 'type="number" min="1" max="19"')}
      <div data-rule="insert">${textField("position", "插入位置", 'type="number" min="0"')}</div>
    </div>
    <p data-rule="insert" class="file-toolbox__hint">0 表示开头，1 表示第一个字符之后。启用「保留扩展名」时，从文件名主体计数。超过长度的文件会报告失败。</p>
    <div data-rule="prefix suffix" class="file-toolbox__fields">
      ${textField("text", "添加的文字", 'maxlength="255"')}
    </div>
    <div data-rule="replace" class="file-toolbox__fields">
      ${textField("find", "查找内容", 'maxlength="255"')}
      ${textField("replacement", "替换为", 'maxlength="255" placeholder="留空时删除匹配文字"')}
    </div>
    <p data-rule="replace" class="file-toolbox__hint">区分大小写，替换每一处匹配的文字。</p>
    <div data-rule="remove" class="file-toolbox__fields">
      <label class="file-toolbox__field">移除方向<ui-segmented-control data-field="side" aria-label="移除方向"></ui-segmented-control></label>
      ${textField("count", "字符数", 'type="number" min="1"')}
    </div>`,
  setup(container, values) {
    segment(container.querySelector('[data-field="mode"]'), methods, values.mode);
    segment(container.querySelector('[data-field="side"]'), [["head", "从开头"], ["tail", "从末尾"]], values.side);
    const checkbox = container.querySelector('[data-field="preserveExtension"]');
    checkbox.checked = values.preserveExtension;
    const selection = container.querySelector("[data-selection]");
    const groups = [...container.querySelectorAll("[data-rule]")];
    return (current) => {
      selection.textContent = current.paths.length ? `已选 ${current.paths.length.toLocaleString("zh-CN")} 个文件` : "尚未选择文件";
      for (const group of groups) group.hidden = !group.dataset.rule.split(" ").includes(current.mode);
    };
  },
  canPreview: ({ paths }) => paths.length > 0,
  actionLabel: () => "执行重命名",
  guidance: "按完整路径排序后依次编号。重名项会在预览中标出。已经开始写入的关联改名会完成或回退后再停止。",
  empty: "选择文件后生成预览。",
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
