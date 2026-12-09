import "../../css/features/tool-images.css";
import { pickToolPaths } from "./toolbox-dialog.js";

const modes = [
  { value: "compress", label: "压缩" },
  { value: "resize", label: "缩放" },
  { value: "crop", label: "裁剪" },
  { value: "ico", label: "ICO 制作" },
];
const formats = [
  { value: "source", label: "跟随源图" },
  { value: "png", label: "PNG（无损）" },
  { value: "jpeg", label: "JPEG（有损）" },
  { value: "webp", label: "WebP（无损）" },
];
const sizeOptions = [16, 24, 32, 48, 64, 128, 256];
const maxFiles = 500;
const pageSize = 40;

function numberField(key, label, value, min = 1, max = 8192) {
  return `<label class="image-tools__field">${label}
    <ui-input data-number="${key}" aria-label="${label}" type="number" value="${value}" min="${min}" max="${max}" step="1"></ui-input>
  </label>`;
}

export function render() {
  return `<section class="image-tools">
    <ui-segmented-control data-mode value="compress" aria-label="图片操作"></ui-segmented-control>
    <div class="image-tools__layout">
      <ui-panel class="image-tools__panel">
        <div class="image-tools__panel-body">
          <div class="image-tools__heading">
            <h2>源图片 <span data-count></span></h2>
            <div class="image-tools__actions">
              <ui-button data-add size="sm" variant="primary"><i slot="icon" class="ri-add-line" aria-hidden="true"></i>选择图片</ui-button>
              <ui-button data-clear size="sm" variant="ghost">清空</ui-button>
            </div>
          </div>
          <p class="image-tools__hint">支持静态 PNG、JPEG 和 WebP。每批最多 500 张，单张最多 64 MiB、1600 万像素，单边不超过 8192 像素。</p>
          <div class="image-tools__empty" data-empty>
            <i class="ri-image-add-line" aria-hidden="true"></i>
            <p>选择一张或多张图片开始</p>
          </div>
          <ul class="image-tools__list" data-files aria-label="图片和处理结果" hidden></ul>
          <div class="image-tools__actions" data-pages hidden>
            <ui-button size="sm" data-prev>上一页</ui-button><span data-range></span><ui-button size="sm" data-next>下一页</ui-button>
          </div>
        </div>
      </ui-panel>
      <ui-panel class="image-tools__panel">
        <div class="image-tools__panel-body">
          <h2>处理设置</h2>
          <label class="image-tools__field" data-format-field>输出格式
            <ui-select data-format value="source" aria-label="输出格式"></ui-select>
          </label>
          <div class="image-tools__options" data-options="compress">
            <div class="image-tools__numbers">
              <div data-jpeg-option>${numberField("quality", "JPEG 品质", "80", 1, 100)}</div>
              <label class="image-tools__field" data-png-option>PNG 压缩强度
                <ui-select data-png-effort value="2" aria-label="PNG 压缩强度"></ui-select>
              </label>
            </div>
            <p class="image-tools__hint" data-compress-hint></p>
          </div>
          <div class="image-tools__options" data-options="resize" hidden>
            <div class="image-tools__numbers">
              ${numberField("resizeWidth", "最大宽度（px）", "1280")}
              ${numberField("resizeHeight", "最大高度（px）", "1280")}
            </div>
            <ui-checkbox data-upscale label="允许放大小图"></ui-checkbox>
            <p class="image-tools__hint">保持原始比例，缩放到指定宽高以内。</p>
          </div>
          <div class="image-tools__options" data-options="crop" hidden>
            <div class="image-tools__numbers">
              ${numberField("x", "左边距（px）", "0", 0, 8191)}
              ${numberField("y", "上边距（px）", "0", 0, 8191)}
              ${numberField("cropWidth", "裁剪宽度（px）", "")}
              ${numberField("cropHeight", "裁剪高度（px）", "")}
            </div>
            <p class="image-tools__hint">从图像左上角计算像素。可在源图片列表打开预览并拖拽选区，同一区域应用到整批。</p>
            <div class="image-tools__preview" data-preview hidden>
              <div class="image-tools__heading">
                <span data-preview-label></span>
                <ui-button data-close-preview size="sm" variant="ghost">关闭预览</ui-button>
              </div>
              <div class="image-tools__preview-stage" data-preview-stage hidden>
                <img data-thumbnail alt="裁剪源图预览" draggable="false">
                <span data-crop-outline aria-hidden="true" hidden></span>
              </div>
              <p class="image-tools__hint" data-preview-status role="status"></p>
            </div>
          </div>
          <div class="image-tools__options" data-options="ico" hidden>
            <fieldset class="image-tools__sizes">
              <legend>图标尺寸（px）</legend>
              ${sizeOptions.map(size => `<ui-checkbox data-size="${size}" label="${size}" checked></ui-checkbox>`).join("")}
            </fieldset>
            <p class="image-tools__hint">每张源图生成一个含所选尺寸的 ICO。按比例居中，空白区域透明。</p>
          </div>
          <p class="image-tools__hint" data-format-hint></p>
          <div class="image-tools__destination">
            <label class="image-tools__field">输出文件夹
              <input data-directory readonly placeholder="请选择本机文件夹">
            </label>
            <ui-button data-browse size="sm" variant="outline"><i slot="icon" class="ri-folder-open-line" aria-hidden="true"></i>浏览</ui-button>
          </div>
          <p class="image-tools__hint">生成新文件，同名时自动添加编号。</p>
          <div class="image-tools__actions">
            <ui-button data-start variant="primary" disabled><span data-start-label>开始压缩</span></ui-button>
            <ui-button data-stop variant="outline" hidden>停止后续文件</ui-button>
          </div>
          <ui-progress data-progress aria-label="批处理进度" hidden></ui-progress>
          <p class="image-tools__status" data-status role="status"></p>
        </div>
      </ui-panel>
    </div>
  </section>`;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function action(label, run) {
  const node = element("ui-button", label);
  node.setAttribute("variant", "ghost");
  node.setAttribute("size", "sm");
  node.addEventListener("click", run);
  return node;
}

function fileName(path) {
  return path.split(/[\\/]/).pop();
}

function bytes(value) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

export function bindEvents(container = document) {
  const page = container.matches?.(".image-tools") ? container
    : (container.querySelector ? container : document).querySelector(".image-tools");
  if (!page) return;

  const get = key => page.querySelector(`[data-${key}]`);
  const numbers = Object.fromEntries([...page.querySelectorAll("[data-number]")].map(field => [field.dataset.number, field]));
  const mode = get("mode");
  const format = get("format");
  const directory = get("directory");
  const status = get("status");
  const list = get("files");
  const progress = get("progress");
  const stage = get("preview-stage");
  const picture = get("thumbnail");
  const outline = get("crop-outline");
  const start = get("start");
  const stop = get("stop");
  const core = window.__TAURI__?.core;
  const invoke = (command, args) => core.invoke(command, args);
  const files = new Map();
  let active = null;
  let preview = null;
  let drag = null;
  let dialogOpen = false;
  let mounted = true;
  let progressFrame = 0;
  let pending = [];
  let offset = 0;
  let visibleRows = new Map();

  mode.options = modes;
  format.options = formats;
  get("png-effort").options = [
    { value: "1", label: "快速" },
    { value: "2", label: "标准", selected: true },
    { value: "3", label: "更小（较慢）" },
  ];

  function updateControls() {
    const processing = active?.type === "batch";
    const busy = !core || Boolean(active) || dialogOpen;
    get("add").disabled = busy;
    get("clear").disabled = busy || !files.size;
    get("browse").disabled = busy;
    mode.disabled = processing;
    start.disabled = busy || !files.size || !directory.value;
    stop.hidden = active?.type !== "batch";
    stop.disabled = Boolean(active?.cancelled);
    for (const group of page.querySelectorAll("[data-options], [data-format-field]")) {
      group.inert = processing;
    }
    for (const row of visibleRows.values()) {
      row.remove.disabled = busy;
      row.preview.disabled = busy;
      row.preview.hidden = mode.value !== "crop";
    }
  }

  function updateMode() {
    for (const options of page.querySelectorAll("[data-options]")) {
      options.hidden = options.dataset.options !== mode.value;
    }
    const outputFormat = format.value;
    get("format-field").hidden = mode.value === "ico";
    get("jpeg-option").hidden = !["source", "jpeg"].includes(outputFormat);
    get("png-option").hidden = !["source", "png"].includes(outputFormat);
    get("compress-hint").textContent = ({
      source: "JPEG 使用有损压缩，PNG 和 WebP 按无损方式重新编码。文件大小取决于源图内容。",
      png: "PNG 压缩强度只影响文件大小和耗时。",
      jpeg: "品质越低通常文件越小，可见损失也越明显。",
      webp: "使用无损 WebP 编码，文件大小取决于源图内容。",
    })[outputFormat];
    get("format-hint").textContent = mode.value === "ico" ? "" : ({
      source: "保留源图格式。重新编码会移除拍摄与色彩配置等元数据。",
      png: "保留透明度。重新编码会移除元数据。",
      jpeg: "透明区域会填充为白色。重新编码会移除元数据。",
      webp: "保留透明度，按每通道 8 位编码。重新编码会移除元数据。",
    })[outputFormat];
    get("start-label").textContent = ({ compress: "开始压缩", resize: "开始缩放", crop: "开始裁剪", ico: "生成 ICO" })[mode.value];
    updateControls();
  }

  function updateList() {
    list.hidden = !files.size;
    get("empty").hidden = Boolean(files.size);
    get("count").textContent = files.size ? `${files.size} 张` : "";
    offset = Math.max(0, Math.min(offset, Math.floor((files.size - 1) / pageSize) * pageSize));
    get("pages").hidden = files.size <= pageSize;
    get("prev").disabled = offset === 0;
    get("next").disabled = offset + pageSize >= files.size;
    get("range").textContent = `${offset + 1}–${Math.min(offset + pageSize, files.size)} / ${files.size}`;
    visibleRows = new Map();
    const fragment = document.createDocumentFragment();
    for (const [path, state] of [...files].slice(offset, offset + pageSize)) {
      fragment.append(createRow(path, state));
    }
    list.replaceChildren(fragment);
    updateControls();
  }

  function createRow(path, state) {
      const row = element("li", "", "image-tools__file");
      const info = element("div", "", "image-tools__file-info");
      const name = element("strong", fileName(path));
      name.title = path;
      const source = element("span", path, "image-tools__path");
      const result = element("div", "", "image-tools__result");
      const actions = element("div", "", "image-tools__row-actions");
      const previewAction = action("预览", () => showPreview(path));
      previewAction.setAttribute("aria-label", `预览 ${fileName(path)}`);
      const remove = action("移除", () => {
        if (active) return;
        if (preview?.path === path) closePreview();
        files.delete(path);
        updateList();
      });
      remove.setAttribute("aria-label", `移除 ${fileName(path)}`);
      info.append(name, source, result);
      actions.append(previewAction, remove);
      row.append(info, actions);
      visibleRows.set(path, { remove, preview: previewAction, result });
      paintResult(result, state);
      return row;
  }

  function addRows(paths) {
    const unique = [...new Set(paths)].filter(path => !files.has(path));
    const remaining = maxFiles - files.size;
    for (const path of unique.slice(0, remaining)) files.set(path, {});
    updateList();
    status.textContent = unique.length > remaining ? `最多保留 ${maxFiles} 张图片，其余未添加。` : "";
  }

  async function choose(options, onSelect) {
    if (dialogOpen || active) return;
    dialogOpen = true;
    updateControls();
    try {
      const selected = await pickToolPaths(options);
      if (mounted && selected.length) onSelect(selected);
    } catch (error) {
      if (mounted) status.textContent = String(error);
    } finally {
      dialogOpen = false;
      if (mounted) updateControls();
    }
  }

  function startJob(type, onItem = () => {}) {
    const job = { id: crypto.randomUUID(), type, channel: new core.Channel(), cancelled: false, started: false };
    job.channel.onmessage = event => {
      if (event.kind === "started") {
        job.started = true;
        if (job.cancelled) void sendCancel(job);
      } else if (mounted && active === job && event.kind === "items") {
        onItem(event.items);
      }
    };
    active = job;
    updateControls();
    return job;
  }

  async function sendCancel(job) {
    try {
      await invoke("tool_images_cancel", { jobId: job.id });
    } catch (error) {
      if (mounted && active === job) {
        job.cancelled = false;
        status.textContent = `无法停止任务：${error}`;
        updateControls();
      }
    }
  }

  function cancel(job) {
    if (!job || job.cancelled) return;
    job.cancelled = true;
    if (job.started) void sendCancel(job);
    if (mounted) updateControls();
  }

  function finish(job) {
    if (active === job) active = null;
    if (mounted) updateControls();
  }

  function integer(key, label, min = 1, max = 8192) {
    const text = numbers[key].value.trim();
    const number = Number(text);
    if (!text || !Number.isInteger(number) || number < min || number > max) {
      numbers[key].focus();
      throw new Error(`${label}须为 ${min}–${max} 之间的整数。`);
    }
    return number;
  }

  function operation() {
    const kind = mode.value;
    const outputFormat = { format: format.value };
    switch (kind) {
      case "compress":
        return {
          kind, ...outputFormat, pngEffort: Number(get("png-effort").value),
          quality: get("jpeg-option").hidden ? 80 : integer("quality", "JPEG 品质", 1, 100),
        };
      case "resize":
        return {
          kind, ...outputFormat, width: integer("resizeWidth", "最大宽度"),
          height: integer("resizeHeight", "最大高度"), allowUpscale: get("upscale").checked,
        };
      case "crop":
        return {
          kind, ...outputFormat, x: integer("x", "左边距", 0, 8191),
          y: integer("y", "上边距", 0, 8191), width: integer("cropWidth", "裁剪宽度"),
          height: integer("cropHeight", "裁剪高度"),
        };
      case "ico": {
        const sizes = [...page.querySelectorAll("[data-size]")].filter(input => input.checked).map(input => Number(input.dataset.size));
        if (!sizes.length) throw new Error("请选择至少一种 ICO 尺寸。");
        return { kind, sizes };
      }
    }
  }

  function paintResult(node, state) {
    if (state?.result) setResult(node, state.result, state.kind);
    else {
      delete node.dataset.result;
      node.textContent = state?.text ?? "";
    }
  }

  function setResult(node, result, kind) {
    node.dataset.result = result.status;
    if (result.status === "error") {
      node.textContent = result.message;
      return;
    }
    const detail = kind === "ico" ? `最大尺寸 ${result.width} × ${result.height}` : `${result.width} × ${result.height}`;
    const size = kind === "compress" ? `${bytes(result.inputBytes)} → ${bytes(result.outputBytes)}` : bytes(result.outputBytes);
    const path = element("div", result.path, "image-tools__path");
    path.title = result.path;
    const done = ({ compress: "已压缩", resize: "已缩放", crop: "已裁剪", ico: "已生成 ICO" })[kind];
    node.replaceChildren(element("div", `${done} · ${detail} · ${size}`), path);
  }

  async function run() {
    if (start.disabled || active) return;
    let settings;
    try {
      settings = operation();
    } catch (error) {
      status.textContent = error.message;
      return;
    }
    const sources = [...files.keys()];
    let completed = 0;
    const assignResult = (index, result) => {
      const path = sources[index];
      const state = { result, kind: settings.kind };
      files.set(path, state);
      const row = visibleRows.get(path);
      if (row) paintResult(row.result, state);
    };
    const assignPending = (from, text) => {
      for (const path of sources.slice(from)) files.set(path, { text });
      for (const [path, row] of visibleRows) paintResult(row.result, files.get(path));
    };
    function flush() {
      cancelAnimationFrame(progressFrame);
      progressFrame = 0;
      for (const { index, result } of pending) {
        assignResult(index, result);
        completed += 1;
      }
      pending = [];
      progress.setAttribute("value", completed);
      status.textContent = `已处理 ${completed} / ${sources.length} 张${active?.cancelled ? "，等待当前文件完成…" : "…"}`;
    }
    const job = startJob("batch", items => {
      pending.push(...items);
      if (!progressFrame) progressFrame = requestAnimationFrame(flush);
    });
    try {
      assignPending(0, "等待处理");
      progress.hidden = false;
      progress.setAttribute("max", sources.length);
      progress.setAttribute("value", 0);
      status.textContent = `已处理 0 / ${sources.length} 张…`;
      const summary = await invoke("tool_images_run", {
        jobId: job.id, request: { sources, outputDir: directory.value, operation: settings }, progress: job.channel,
      });
      if (!mounted) return;
      flush();
      // Large Channel messages may arrive after the invoke response.
      for (const [index, result] of summary.items.entries()) {
        if (index >= completed) assignResult(index, result);
      }
      progress.setAttribute("value", summary.items.length);
      assignPending(summary.items.length, "未处理");
      status.textContent = `成功 ${summary.succeeded} 张，失败 ${summary.failed} 张${summary.skipped ? `，已停止 ${summary.skipped} 张` : ""}。`;
    } catch (error) {
      if (!mounted) return;
      flush();
      assignPending(completed, "未处理");
      status.textContent = String(error);
    } finally {
      finish(job);
    }
  }

  function closePreview() {
    if (active?.type === "preview") cancel(active);
    preview = null;
    drag = null;
    get("preview").hidden = true;
    stage.hidden = true;
    picture.removeAttribute("src");
  }

  async function showPreview(path) {
    if (active) return;
    closePreview();
    const current = { path };
    preview = current;
    get("preview").hidden = false;
    get("preview-label").textContent = fileName(path);
    get("preview-status").textContent = "正在生成预览…";
    const job = startJob("preview");
    try {
      const info = await invoke("tool_images_preview", { jobId: job.id, path, progress: job.channel });
      if (!mounted || preview !== current) return;
      Object.assign(current, { width: info.width, height: info.height });
      if (!numbers.cropWidth.value && !numbers.cropHeight.value) {
        writeCrop({ x: 0, y: 0, width: info.width, height: info.height });
      }
      picture.src = `data:image/png;base64,${info.pngBase64}`;
      stage.style.width = `${Math.min(info.width, 440, 300 * info.width / info.height)}px`;
      stage.style.aspectRatio = `${info.width} / ${info.height}`;
      stage.hidden = false;
      drawCrop();
    } catch (error) {
      if (mounted && preview === current) get("preview-status").textContent = String(error);
    } finally {
      finish(job);
    }
  }

  function writeCrop(box) {
    numbers.x.value = box.x;
    numbers.y.value = box.y;
    numbers.cropWidth.value = box.width;
    numbers.cropHeight.value = box.height;
  }

  function drawCrop(dragBox) {
    if (!preview?.width) return;
    const { width, height } = preview;
    const box = dragBox ?? {
      x: Number(numbers.x.value), y: Number(numbers.y.value),
      width: Number(numbers.cropWidth.value), height: Number(numbers.cropHeight.value),
    };
    const valid = Object.values(box).every(Number.isInteger) && box.x >= 0 && box.y >= 0
      && box.width > 0 && box.height > 0 && box.x + box.width <= width && box.y + box.height <= height;
    outline.hidden = !valid;
    const dims = `源图 ${width} × ${height} px`;
    get("preview-status").textContent = valid ? dims : `${dims} · 选区尚未设置或已超出预览图范围。`;
    if (!valid) return;
    outline.style.left = `${box.x / width * 100}%`;
    outline.style.top = `${box.y / height * 100}%`;
    outline.style.width = `${box.width / width * 100}%`;
    outline.style.height = `${box.height / height * 100}%`;
  }

  function pointerPosition(event) {
    const bounds = stage.getBoundingClientRect();
    return {
      x: Math.round(Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)) * preview.width),
      y: Math.round(Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)) * preview.height),
    };
  }

  function draggedBox(event) {
    const point = pointerPosition(event);
    return {
      x: Math.min(drag.x, point.x), y: Math.min(drag.y, point.y),
      width: Math.abs(drag.x - point.x), height: Math.abs(drag.y - point.y),
    };
  }

  stage.addEventListener("pointerdown", event => {
    if (!preview?.width || event.button !== 0 || active?.type === "batch" || drag) return;
    stage.setPointerCapture(event.pointerId);
    drag = { ...pointerPosition(event), id: event.pointerId };
  });
  stage.addEventListener("pointermove", event => {
    if (drag?.id === event.pointerId) drawCrop(draggedBox(event));
  });
  stage.addEventListener("pointerup", event => {
    if (drag?.id !== event.pointerId) return;
    const box = draggedBox(event);
    drag = null;
    if (box.width && box.height) writeCrop(box);
    drawCrop();
  });
  stage.addEventListener("lostpointercapture", () => {
    drag = null;
    drawCrop();
  });

  mode.addEventListener("change", () => {
    if (mode.value !== "crop") closePreview();
    updateMode();
  });
  format.addEventListener("change", updateMode);
  for (const key of ["x", "y", "cropWidth", "cropHeight"]) {
    numbers[key].addEventListener("input", () => drawCrop());
  }
  get("close-preview").addEventListener("click", closePreview);
  get("add").addEventListener("click", () => choose({
    multiple: true, filters: [{ name: "静态图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
  }, addRows));
  get("clear").addEventListener("click", () => {
    closePreview();
    files.clear();
    list.replaceChildren();
    progress.hidden = true;
    status.textContent = "";
    updateList();
  });
  get("browse").addEventListener("click", () => choose({ directory: true, multiple: false }, ([path]) => {
    directory.value = path;
    directory.title = path;
  }));
  start.addEventListener("click", run);
  get("prev").addEventListener("click", () => { offset -= pageSize; updateList(); });
  get("next").addEventListener("click", () => { offset += pageSize; updateList(); });
  stop.addEventListener("click", () => {
    if (active?.type !== "batch") return;
    cancel(active);
    status.textContent = "等待当前文件完成，后续文件将停止处理…";
  });
  updateMode();
  updateList();
  if (!core) status.textContent = "请在桌面应用中选择和处理图片。";

  return () => {
    mounted = false;
    cancel(active);
    cancelAnimationFrame(progressFrame);
    pending = [];
  };
}
