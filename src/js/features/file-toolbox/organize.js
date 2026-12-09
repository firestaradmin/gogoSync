import { createBatchView, directoryPicker, integer, segment, textField } from "./batch-view.js";

const kinds = [
  ["all", "全部类型"], ["image", "图片"], ["audio", "音频"],
  ["video", "视频"], ["document", "文档"], ["archive", "压缩包"],
];

export const mountOrganize = createBatchView({
  tool: "organize",
  initial: { action: "copy", kind: "all", unit: "1024" },
  fields: `
    <ui-segmented-control data-field="action" aria-label="整理方式"></ui-segmented-control>
    <div class="file-toolbox__fields">
      ${directoryPicker("source", "源文件夹")}
      ${directoryPicker("target", "目标文件夹")}
    </div>
    <div class="file-toolbox__fields">
      <label class="file-toolbox__field">文件类型<ui-select data-field="kind"></ui-select></label>
      ${textField("extensions", "扩展名", 'maxlength="1000" placeholder="例如 jpg, png，留空为不限"')}
    </div>
    <div class="file-toolbox__fields">
      ${textField("minimum", "最小大小", 'type="number" min="0" placeholder="不限"')}
      ${textField("maximum", "最大大小", 'type="number" min="0" placeholder="不限"')}
      <label class="file-toolbox__field">大小单位<ui-select data-field="unit"></ui-select></label>
    </div>`,
  setup(container, values) {
    segment(container.querySelector('[data-field="action"]'), [["copy", "复制"], ["move", "移动"]], values.action);
    const select = (key, options) => {
      const field = container.querySelector(`[data-field="${key}"]`);
      field.options = options.map(([value, label]) => ({ value, label }));
      field.value = values[key];
    };
    select("kind", kinds);
    select("unit", [["1", "字节（B）"], ["1024", "KiB"], ["1048576", "MiB"], ["1073741824", "GiB"]]);
  },
  canPreview: ({ source, target }) => Boolean(source && target),
  actionLabel: ({ action }) => action === "move" ? "移动文件" : "复制文件",
  guidance: "递归扫描源文件夹，保留相对目录结构，跳过同名项和链接。类型按扩展名判断，大小包含边界。源和目标必须互不包含。",
  empty: "选择源和目标文件夹后生成预览。",
  buildRequest(values, rescan) {
    const units = Number(values.unit);
    const size = (key, label) => {
      if (!values[key]?.trim()) return null;
      return integer(values[key], label, 0, Math.floor(Number.MAX_SAFE_INTEGER / units)) * units;
    };
    const minimum = size("minimum", "最小大小");
    const maximum = size("maximum", "最大大小");
    if (minimum != null && maximum != null && minimum > maximum) throw new Error("最小大小不能超过最大大小。");
    const { source, target, action, kind, extensions = "" } = values;
    return { command: "file_toolbox_organize", args: { request: { source, target, action, kind, extensions, minimum, maximum, rescan } } };
  },
});
