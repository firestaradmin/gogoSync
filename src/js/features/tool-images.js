import { navigate } from "../core/router.js";
import { pickToolPaths } from "./toolbox-dialog.js";
import { ipc } from "../core/ipc.js";
import { retainToolboxDropBridge } from "./toolbox-drop.js";
import { formatBytes, formatCount, recordToolboxTask } from "./toolbox-history.js";
import {
  bindWorkbenchShortcuts,
  createBadgeNode,
  createFileCellNode,
  createRecentTasksTitlebarButton,
  setTitlebarActions,
  splitPathParts,
} from "./toolbox-workbench.js";

const MODES = [
  { value: "compress", label: "压缩" },
  { value: "resize", label: "缩放" },
  { value: "crop", label: "裁剪" },
  { value: "ico", label: "ICO" },
];

const MODE_NAMES = {
  compress: "压缩",
  resize: "缩放",
  crop: "裁剪",
  ico: "ICO 制作",
};

const FORMATS = [
  { value: "source", label: "跟随源图" },
  { value: "png", label: "PNG（无损）" },
  { value: "jpeg", label: "JPEG（有损）" },
  { value: "webp", label: "WebP（无损）" },
];

const PNG_EFFORTS = [
  { value: "1", label: "快速" },
  { value: "2", label: "标准" },
  { value: "3", label: "最小体积" },
];

const CROP_RATIOS = [
  { value: "free", label: "自由" },
  { value: "16:9", label: "16:9" },
  { value: "1:1", label: "1:1" },
];

const SIZE_OPTIONS = [16, 24, 32, 48, 64, 128, 256];
const MAX_FILES = 500;
const PAGE_SIZE = 40;
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp"]);

function fileName(path) {
  return splitPathParts(path).name || path;
}

export function isSupportedImagePath(path) {
  const name = fileName(path);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return false;
  return IMAGE_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

function stepperValueString(el) {
  const inner = el?.querySelector?.("input");
  return inner ? inner.value : String(el?.value ?? "");
}

function formatSavingPercent(inputBytes, outputBytes) {
  if (!inputBytes || outputBytes == null) return null;
  const delta = outputBytes - inputBytes;
  const pct = Math.round((delta / inputBytes) * 100);
  if (pct <= 0) return { text: `${pct}%`, saved: true };
  return { text: `+${pct}%`, saved: false };
}

export function render() {
  return `<section class="gs-tool" data-workbench="tool-images" aria-label="图片处理">
    <div class="gs-tool__main">
      <div class="gs-tool__rules" aria-label="图片处理规则">
        <div class="gs-tool__section">
          <div class="gs-step-head">
            <span class="gs-step-head__badge">1</span>
            <h3>选择图片</h3>
            <span class="gs-step-head__actions">
              <ui-button data-clear variant="ghost" size="sm">清空</ui-button>
            </span>
          </div>
          <ui-path-field
            data-add
            mode="files"
            browse-label="添加"
            placeholder="选择或拖入 PNG / JPEG / WebP"
            droppable
          ></ui-path-field>
        </div>

        <div class="gs-tool__section">
          <div class="gs-step-head">
            <span class="gs-step-head__badge">2</span>
            <h3>处理方式</h3>
          </div>
          <ui-chip-group
            class="gs-rule-chips gs-rule-chips--4"
            data-mode
            mode="single"
            value="compress"
            aria-label="图片处理方式"
          ></ui-chip-group>

          <div class="gs-rule-card" data-options-card>
            <div class="gs-field" data-format-field>
              <span class="gs-field__label">输出格式</span>
              <ui-select data-format value="source" aria-label="输出格式"></ui-select>
            </div>

            <div class="gs-tool__section" data-options="compress">
              <div class="gs-field" data-jpeg-option>
                <ui-slider
                  data-number="quality"
                  label="JPEG 品质"
                  min="1"
                  max="100"
                  step="1"
                  value="80"
                  show-value
                ></ui-slider>
              </div>
              <div class="gs-field" data-png-option>
                <span class="gs-field__label">PNG 压缩强度</span>
                <ui-segmented-control data-png-effort size="sm" value="2" aria-label="PNG 压缩强度"></ui-segmented-control>
              </div>
            </div>

            <div class="gs-tool__section" data-options="resize" hidden>
              <div class="gs-rule-fields">
                <div class="gs-field">
                  <span class="gs-field__label">最大宽度（px）</span>
                  <ui-stepper data-number="resizeWidth" aria-label="最大宽度" value="1280" min="1" max="8192"></ui-stepper>
                </div>
                <div class="gs-field">
                  <span class="gs-field__label">最大高度（px）</span>
                  <ui-stepper data-number="resizeHeight" aria-label="最大高度" value="1280" min="1" max="8192"></ui-stepper>
                </div>
              </div>
              <ui-switch data-upscale label="允许放大小图"></ui-switch>
            </div>

            <div class="gs-tool__section" data-options="crop" hidden>
              <div class="gs-rule-fields">
                <div class="gs-field">
                  <span class="gs-field__label">左边距 X</span>
                  <ui-stepper data-number="x" aria-label="左边距" value="0" min="0" max="8191"></ui-stepper>
                </div>
                <div class="gs-field">
                  <span class="gs-field__label">上边距 Y</span>
                  <ui-stepper data-number="y" aria-label="上边距" value="0" min="0" max="8191"></ui-stepper>
                </div>
                <div class="gs-field">
                  <span class="gs-field__label">裁剪宽度</span>
                  <ui-stepper data-number="cropWidth" aria-label="裁剪宽度" allow-empty value="" min="1" max="8192" placeholder="自动"></ui-stepper>
                </div>
                <div class="gs-field">
                  <span class="gs-field__label">裁剪高度</span>
                  <ui-stepper data-number="cropHeight" aria-label="裁剪高度" allow-empty value="" min="1" max="8192" placeholder="自动"></ui-stepper>
                </div>
              </div>
            </div>

            <div class="gs-tool__section" data-options="ico" hidden>
              <span class="gs-field__label">图标尺寸（px）</span>
              <div class="gs-ico-sizes">
                ${SIZE_OPTIONS.map((size) => `<ui-checkbox data-size="${size}" label="${size}" checked></ui-checkbox>`).join("")}
              </div>
            </div>
          </div>
        </div>

        <div class="gs-tool__section">
          <div class="gs-step-head">
            <span class="gs-step-head__badge">3</span>
            <h3>保存到</h3>
          </div>
          <ui-path-field
            data-directory
            mode="directory"
            browse-label="浏览"
            placeholder="选择输出文件夹"
            hint="生成新文件，原图不变，同名自动编号"
            droppable
          ></ui-path-field>
        </div>

        <ui-disclosure heading="格式与限制说明" summary="PNG / JPEG / WebP · 每批最多 500 张" persist-key="gogosync:images-advanced">
          <ul class="gs-note-list">
            <li>支持静态 PNG、JPEG 和 WebP，单张上限 64 MiB、1600 万像素、单边 8192 px。</li>
            <li data-compress-hint></li>
            <li data-format-hint></li>
          </ul>
        </ui-disclosure>
      </div>

      <div class="gs-tool__preview" aria-label="图片列表与预览">
        <div class="gs-tool__preview-head" data-preview-head hidden>
          <div class="gs-step-head">
            <span class="gs-step-head__badge">4</span>
            <h3 data-preview-title>预览</h3>
          </div>
          <ui-chip-group data-img-filter mode="single" value="all" aria-label="筛选图片状态"></ui-chip-group>
        </div>

        <div class="gs-tool__section" data-preview-top hidden>
          <ui-summary-bar data-summary-bar hidden></ui-summary-bar>
          <div class="gs-img-stats" data-savings-stats hidden>
            <ui-stat data-stat-input label="原总大小" value="—"></ui-stat>
            <ui-stat data-stat-output label="处理后大小" value="—"></ui-stat>
            <ui-stat data-stat-saved label="实际节省" value="—" tone="success"></ui-stat>
          </div>
          <div class="gs-crop-panel" data-crop-panel hidden>
            <div class="gs-crop-head">
              <strong class="gs-sm" data-preview-label>选区预览</strong>
              <span class="gs-crop-coords" data-crop-coords>拖拽图片设置选区</span>
              <ui-chip-group data-crop-ratio mode="single" value="free" aria-label="裁剪比例" style="margin-inline-start:auto"></ui-chip-group>
            </div>
            <div class="gs-crop-stage-wrap">
              <div class="gs-crop-stage" data-preview-stage hidden>
                <img data-thumbnail alt="裁剪源图预览" draggable="false" />
                <div class="gs-crop-outline" data-crop-outline aria-hidden="true" hidden>
                  <span class="gs-crop-outline__handle gs-crop-outline__handle--tl"></span>
                  <span class="gs-crop-outline__handle gs-crop-outline__handle--tr"></span>
                  <span class="gs-crop-outline__handle gs-crop-outline__handle--bl"></span>
                  <span class="gs-crop-outline__handle gs-crop-outline__handle--br"></span>
                  <span class="gs-crop-outline__dim" data-crop-dim></span>
                </div>
              </div>
              <p class="gs-muted gs-sm" data-preview-status role="status">选择图片后即可拖拽设定裁剪区域</p>
            </div>
          </div>
        </div>

        <div class="gs-tool__empty-wrap" data-empty-wrap>
          <ui-empty-state
            data-empty-state
            icon="ri-image-add-line"
            heading="拖入图片开始处理"
            desc="支持 PNG、JPEG、WebP，每批最多 500 张，生成新文件不覆盖原图"
            drop-hint="可直接拖入多张图片"
            droppable
          >
            <ui-button slot="actions" variant="primary" size="sm" data-empty-add>
              <i slot="icon" class="ri-add-line" aria-hidden="true"></i>选择图片
            </ui-button>
          </ui-empty-state>
        </div>

        <div class="gs-tool__table-wrap" data-table-wrap hidden>
          <ui-data-table data-files page-size="${PAGE_SIZE}" selectable empty-text="当前筛选下没有图片" aria-label="图片列表与处理结果"></ui-data-table>
        </div>
      </div>
    </div>

    <ui-action-bar sticky aria-label="图片处理操作栏">
      <div slot="info" class="gs-action-info">
        <ui-loader data-running-loader variant="dots" style="--ui-loader-size:14px" hidden></ui-loader>
        <i data-status-icon class="ri-information-line gs-muted" aria-hidden="true"></i>
        <span data-status role="status" aria-live="polite"></span>
      </div>
      <div slot="actions">
        <ui-button data-start variant="primary" disabled>
          <i slot="icon" class="ri-image-edit-line" aria-hidden="true"></i><span data-start-label>压缩图片</span>
        </ui-button>
        <ui-button data-stop hidden>
          <i slot="icon" class="ri-stop-circle-line" aria-hidden="true"></i>停止后续文件
        </ui-button>
      </div>
    </ui-action-bar>
  </section>`;
}

export function bindEvents(container = document) {
  const page = container.matches?.('[data-workbench="tool-images"]')
    ? container
    : (container.querySelector ? container : document).querySelector('[data-workbench="tool-images"]');
  if (!page) return;

  const get = (key) => page.querySelector(`[data-${key}]`);
  const numbers = Object.fromEntries(
    [...page.querySelectorAll("[data-number]")].map((field) => [field.dataset.number, field]),
  );

  const addField = get("add");
  const clearBtn = get("clear");
  const modeGroup = get("mode");
  const formatSelect = get("format");
  const pngEffort = get("png-effort");
  const directoryField = get("directory");
  const filterGroup = get("img-filter");
  const summaryBar = get("summary-bar");
  const table = get("files");
  const cropPanel = get("crop-panel");
  const cropRatioGroup = get("crop-ratio");
  const stage = get("preview-stage");
  const picture = get("thumbnail");
  const outline = get("crop-outline");
  const startBtn = get("start");
  const stopBtn = get("stop");
  const statusEl = get("status");
  const statusIcon = get("status-icon");
  const emptyStateEl = get("empty-state");

  const core = () => (ipc.isDesktop() ? window.__TAURI__?.core : null);
  const invoke = (command, args) => ipc.invoke(command, args);

  const files = new Map(); // path -> { result?, kind?, text?, thumb? }
  let active = null;
  let preview = null;
  let drag = null;
  let dialogOpen = false;
  let mounted = true;
  let progressFrame = 0;
  let pending = [];
  let filter = "all";
  let cropRatio = "free";
  let lastFilterKey = "";
  let disposeDrop = null;
  let disposeShortcuts = null;

  modeGroup.items = MODES;
  modeGroup.value = "compress";
  formatSelect.options = FORMATS;
  formatSelect.value = "source";
  pngEffort.options = PNG_EFFORTS;
  pngEffort.value = "2";
  cropRatioGroup.items = CROP_RATIOS;
  cropRatioGroup.value = "free";

  table.columns = [
    {
      key: "thumb",
      label: "",
      width: "42px",
      render: (_val, row) => {
        const box = document.createElement("span");
        box.className = "gs-img-thumb";
        if (row.thumb) {
          const img = document.createElement("img");
          img.src = row.thumb;
          img.alt = "";
          box.appendChild(img);
        } else {
          const icon = document.createElement("i");
          icon.className = "ri-image-line";
          icon.setAttribute("aria-hidden", "true");
          box.appendChild(icon);
        }
        return box;
      },
    },
    {
      key: "path",
      label: "图片",
      width: "minmax(0, 1fr)",
      render: (_val, row) => {
        const state = row.state ?? {};
        let subText = splitPathParts(row.path).parent;
        let subTone = "";
        if (state.result?.status === "error") {
          subText = state.result.message;
          subTone = "danger";
        } else if (state.result) {
          const dims = state.kind === "ico"
            ? `ICO 最大 ${state.result.width} × ${state.result.height}`
            : `${state.result.width} × ${state.result.height}`;
          subText = `${dims} · ${fileName(state.result.path)}`;
        }
        return createFileCellNode(row.path, { subText, subTone });
      },
    },
    {
      key: "size",
      label: "体积",
      width: "136px",
      align: "end",
      render: (_val, row) => {
        const state = row.state ?? {};
        const wrap = document.createElement("span");
        wrap.className = "gs-img-size";
        if (state.result?.status === "error") {
          wrap.classList.add("gs-muted");
          wrap.textContent = "—";
          return wrap;
        }
        if (state.result) {
          const main = document.createElement("b");
          if (state.result.inputBytes) {
            main.textContent = `${formatBytes(state.result.inputBytes)} → ${formatBytes(state.result.outputBytes)}`;
            wrap.appendChild(main);
            const saving = formatSavingPercent(state.result.inputBytes, state.result.outputBytes);
            if (saving) {
              const sub = document.createElement("span");
              sub.className = saving.saved ? "gs-img-saving" : "gs-img-saving gs-img-saving--grow";
              sub.textContent = saving.text;
              wrap.appendChild(sub);
            }
          } else {
            main.textContent = formatBytes(state.result.outputBytes);
            wrap.appendChild(main);
          }
          return wrap;
        }
        wrap.classList.add("gs-muted");
        wrap.textContent = "处理后显示";
        return wrap;
      },
    },
    {
      key: "status",
      label: "状态",
      width: "92px",
      render: (_val, row) => {
        const state = row.state ?? {};
        if (state.result?.status === "error") {
          return createBadgeNode({ tone: "danger", icon: "ri-error-warning-line", label: "失败" });
        }
        if (state.result) {
          const doneText = ({ compress: "已压缩", resize: "已缩放", crop: "已裁剪", ico: "已生成" })[state.kind] ?? "已完成";
          return createBadgeNode({ tone: "success", icon: "ri-check-line", label: doneText });
        }
        if (state.text === "等待处理") {
          return createBadgeNode({ tone: "running", label: "等待中" });
        }
        if (state.text === "未处理") {
          return createBadgeNode({ tone: "warning", label: "未处理" });
        }
        return createBadgeNode({ tone: "info", label: "待处理" });
      },
    },
    {
      key: "actions",
      label: "",
      width: "64px",
      align: "end",
      render: (_val, row) => {
        const wrap = document.createElement("span");
        wrap.className = "gs-img-row-actions";
        const busy = !core() || Boolean(active) || dialogOpen;
        if (modeGroup.value === "crop") {
          const previewBtn = document.createElement("ui-icon-button");
          previewBtn.setAttribute("size", "sm");
          previewBtn.setAttribute("title", `在选区舞台预览 ${fileName(row.path)}`);
          previewBtn.setAttribute("aria-label", `预览 ${fileName(row.path)}`);
          previewBtn.disabled = busy;
          const pIcon = document.createElement("i");
          pIcon.className = "ri-crop-line";
          pIcon.setAttribute("aria-hidden", "true");
          previewBtn.appendChild(pIcon);
          previewBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            void showPreview(row.path);
          });
          wrap.appendChild(previewBtn);
        }
        const rmBtn = document.createElement("ui-icon-button");
        rmBtn.setAttribute("size", "sm");
        rmBtn.setAttribute("title", `移除 ${fileName(row.path)}`);
        rmBtn.setAttribute("aria-label", `移除 ${fileName(row.path)}`);
        rmBtn.disabled = busy;
        const rIcon = document.createElement("i");
        rIcon.className = "ri-close-line";
        rIcon.setAttribute("aria-hidden", "true");
        rmBtn.appendChild(rIcon);
        rmBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          if (active) return;
          if (preview?.path === row.path) closePreview();
          files.delete(row.path);
          updateList();
        });
        wrap.appendChild(rmBtn);
        return wrap;
      },
    },
  ];

  function setStatus(text, tone = "muted") {
    statusEl.textContent = text;
    if (tone === "danger") statusIcon.className = "ri-error-warning-line gs-tone-danger";
    else if (tone === "success") statusIcon.className = "ri-checkbox-circle-line gs-tone-success";
    else if (tone === "warning") statusIcon.className = "ri-alert-line gs-tone-warning";
    else if (tone === "info") statusIcon.className = "ri-sparkling-line gs-tone-info";
    else statusIcon.className = "ri-information-line gs-muted";
  }

  function updateControls() {
    const processing = active?.type === "batch";
    const hasCore = Boolean(core());
    const busy = !hasCore || Boolean(active) || dialogOpen;

    addField.disabled = busy;
    clearBtn.disabled = busy || !files.size;
    directoryField.disabled = busy;
    modeGroup.disabled = processing;
    get("empty-add").disabled = busy;

    get("running-loader").hidden = !processing;
    statusIcon.hidden = processing;

    startBtn.hidden = processing;
    startBtn.disabled = busy || !files.size || !directoryField.value;
    stopBtn.hidden = !processing;
    stopBtn.disabled = Boolean(active?.cancelled);

    const card = get("options-card");
    if (card) card.inert = processing;

    const count = files.size;
    const verb = ({ compress: "压缩", resize: "缩放", crop: "裁剪", ico: "生成" })[modeGroup.value] ?? "处理";
    const unit = modeGroup.value === "ico" ? "个 ICO" : "张图片";
    get("start-label").textContent = count ? `${verb} ${formatCount(count)} ${unit}` : `${verb}${unit}`;
  }

  function updateMode() {
    const mode = modeGroup.value || "compress";
    for (const options of page.querySelectorAll("[data-options]")) {
      options.hidden = options.dataset.options !== mode;
    }
    const outputFormat = formatSelect.value || "source";
    get("format-field").hidden = mode === "ico";
    get("jpeg-option").hidden = !["source", "jpeg"].includes(outputFormat);
    get("png-option").hidden = !["source", "png"].includes(outputFormat);

    get("compress-hint").textContent = ({
      source: "JPEG 使用有损压缩，PNG 和 WebP 按无损方式重新编码。",
      png: "PNG 压缩强度仅影响体积与耗时，保持无损画质。",
      jpeg: "JPEG 品质越低文件越小，可见损失也会增加。",
      webp: "使用无损 WebP 编码，体积取决于图像内容。",
    })[outputFormat] ?? "";

    get("format-hint").textContent = mode === "ico"
      ? "每张源图生成一个含所选尺寸的 ICO，按比例居中且空白区域透明。"
      : ({
        source: "保留源图格式；重新编码会移除拍摄与色彩配置等元数据。",
        png: "保留透明度；重新编码会移除元数据。",
        jpeg: "透明区域将填充为白色；重新编码会移除元数据。",
        webp: "保留透明度，按每通道 8 位编码；重新编码会移除元数据。",
      })[outputFormat] ?? "";

    get("preview-title").textContent = mode === "crop" ? "选区与列表" : "预览";
    cropPanel.hidden = mode !== "crop" || !files.size;
    syncPreviewTopVisibility();

    if (mode === "crop" && files.size && !preview && core()) {
      const firstPath = files.keys().next().value;
      if (firstPath) void showPreview(firstPath);
    }

    updateControls();
    updateTableRows();
  }

  function syncPreviewTopVisibility() {
    const anyVisible = !summaryBar.hidden || !get("savings-stats").hidden || !cropPanel.hidden;
    get("preview-top").hidden = !anyVisible;
  }

  function computeCounts() {
    let done = 0;
    let failed = 0;
    let pendingCount = 0;
    let totalIn = 0;
    let totalOut = 0;
    let measured = 0;
    for (const state of files.values()) {
      if (state.result?.status === "error") failed += 1;
      else if (state.result) {
        done += 1;
        if (state.result.inputBytes != null && state.result.outputBytes != null) {
          totalIn += state.result.inputBytes;
          totalOut += state.result.outputBytes;
          measured += 1;
        }
      } else {
        pendingCount += 1;
      }
    }
    return { total: files.size, done, failed, pendingCount, totalIn, totalOut, measured };
  }

  function updateSavingsStats(counts) {
    const box = get("savings-stats");
    const show = modeGroup.value !== "crop" && counts.measured > 0 && active?.type !== "batch";
    box.hidden = !show;
    if (show) {
      get("stat-input").value = formatBytes(counts.totalIn);
      get("stat-output").value = formatBytes(counts.totalOut);
      const savedBytes = counts.totalIn - counts.totalOut;
      const pct = counts.totalIn ? Math.round((savedBytes / counts.totalIn) * 100) : 0;
      const statSaved = get("stat-saved");
      if (savedBytes >= 0) {
        statSaved.label = "实际节省";
        statSaved.value = `${formatBytes(savedBytes)} (${pct}%)`;
        statSaved.tone = "success";
      } else {
        statSaved.label = "体积变化";
        statSaved.value = `+${formatBytes(-savedBytes)} (+${Math.abs(pct)}%)`;
        statSaved.tone = "warning";
      }
    }
    syncPreviewTopVisibility();
  }

  function updateTableRows() {
    const counts = computeCounts();
    const chips = [{ value: "all", label: "全部", count: formatCount(counts.total) }];
    if (counts.done) chips.push({ value: "done", label: "已完成", tone: "success", count: formatCount(counts.done) });
    if (counts.pendingCount) chips.push({ value: "pending", label: "待处理", count: formatCount(counts.pendingCount) });
    if (counts.failed) chips.push({ value: "failed", label: "失败", icon: "ri-error-warning-line", tone: "danger", count: formatCount(counts.failed) });

    if (filter !== "all" && !chips.some((c) => c.value === filter)) filter = "all";
    const nextFilterKey = JSON.stringify({ chips, filter });
    if (lastFilterKey !== nextFilterKey) {
      lastFilterKey = nextFilterKey;
      filterGroup.items = chips;
      filterGroup.value = filter;
    }

    const rows = [];
    for (const [path, state] of files.entries()) {
      const isErr = state.result?.status === "error";
      const isDone = Boolean(state.result) && !isErr;
      if (filter === "done" && !isDone) continue;
      if (filter === "failed" && !isErr) continue;
      if (filter === "pending" && (isDone || isErr)) continue;
      rows.push({
        id: path,
        path,
        state,
        thumb: state.thumb || "",
        tone: isErr ? "danger" : "",
      });
    }
    table.rows = rows;
    updateSavingsStats(counts);
  }

  function updateList() {
    const hasFiles = files.size > 0;
    addField.value = hasFiles ? `已选 ${formatCount(files.size)} 张图片` : "";
    addField.hint = hasFiles ? `PNG / JPEG / WebP · 最多 ${MAX_FILES} 张` : "";
    get("empty-wrap").hidden = hasFiles;
    get("preview-head").hidden = !hasFiles;
    get("table-wrap").hidden = !hasFiles;
    cropPanel.hidden = !hasFiles || modeGroup.value !== "crop";
    syncPreviewTopVisibility();

    if (hasFiles && modeGroup.value === "crop" && !preview && core()) {
      const firstPath = files.keys().next().value;
      if (firstPath) void showPreview(firstPath);
    }
    updateTableRows();
    updateControls();
  }

  function addRows(paths) {
    const filtered = [...new Set(paths)].filter((p) => !files.has(p));
    const valid = filtered.filter((p) => isSupportedImagePath(p));
    const rejected = filtered.length - valid.length;
    const remaining = MAX_FILES - files.size;
    for (const path of valid.slice(0, remaining)) files.set(path, {});
    updateList();
    if (valid.length > remaining) {
      setStatus(`最多保留 ${MAX_FILES} 张图片，其余未添加。`, "warning");
    } else if (rejected > 0) {
      setStatus(`已忽略 ${rejected} 个不支持的文件（仅支持 PNG / JPEG / WebP）。`, "warning");
    } else if (files.size) {
      setStatus(`已选 ${formatCount(files.size)} 张图片 · 原图不变，生成新文件`, "info");
    }
  }

  async function choose(options, onSelect) {
    if (dialogOpen || active) return;
    dialogOpen = true;
    updateControls();
    try {
      const selected = await pickToolPaths(options);
      if (mounted && selected.length) onSelect(selected);
    } catch (error) {
      if (mounted) setStatus(String(error), "danger");
    } finally {
      dialogOpen = false;
      if (mounted) updateControls();
    }
  }

  function startJob(type, onItem = () => {}) {
    const job = { id: crypto.randomUUID(), type, channel: new (core().Channel)(), cancelled: false, started: false };
    job.channel.onmessage = (event) => {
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
        setStatus(`无法停止任务：${error}`, "danger");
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

  function readInt(key, label, min = 1, max = 8192) {
    const field = numbers[key];
    const text = field.tagName === "UI-SLIDER" ? String(field.value) : stepperValueString(field).trim();
    const num = Number(text);
    if (!text || !Number.isInteger(num) || num < min || num > max) {
      field.focus?.();
      throw new Error(`${label}须为 ${min}–${max} 之间的整数。`);
    }
    return num;
  }

  function operation() {
    const kind = modeGroup.value || "compress";
    const outputFormat = { format: formatSelect.value || "source" };
    switch (kind) {
      case "compress":
        return {
          kind,
          ...outputFormat,
          pngEffort: Number(pngEffort.value || 2),
          quality: get("jpeg-option").hidden ? 80 : readInt("quality", "JPEG 品质", 1, 100),
        };
      case "resize":
        return {
          kind,
          ...outputFormat,
          width: readInt("resizeWidth", "最大宽度"),
          height: readInt("resizeHeight", "最大高度"),
          allowUpscale: Boolean(get("upscale").checked),
        };
      case "crop":
        return {
          kind,
          ...outputFormat,
          x: readInt("x", "左边距", 0, 8191),
          y: readInt("y", "上边距", 0, 8191),
          width: readInt("cropWidth", "裁剪宽度"),
          height: readInt("cropHeight", "裁剪高度"),
        };
      case "ico": {
        const sizes = [...page.querySelectorAll("[data-size]")]
          .filter((input) => input.checked)
          .map((input) => Number(input.dataset.size));
        if (!sizes.length) throw new Error("请选择至少一种 ICO 尺寸。");
        return { kind, sizes };
      }
      default:
        throw new Error("未知的图片处理方式。");
    }
  }

  async function run() {
    if (startBtn.disabled || active) return;
    let settings;
    try {
      settings = operation();
    } catch (error) {
      setStatus(error.message, "danger");
      return;
    }

    const sources = [...files.keys()];
    let completed = 0;
    let doneCount = 0;
    let failCount = 0;

    const assignResult = (index, result) => {
      const path = sources[index];
      const existing = files.get(path) ?? {};
      files.set(path, { ...existing, result, kind: settings.kind });
      if (result.status === "error") failCount += 1;
      else doneCount += 1;
    };

    const assignPending = (from, text) => {
      for (const path of sources.slice(from)) {
        const existing = files.get(path) ?? {};
        files.set(path, { thumb: existing.thumb, text });
      }
    };

    function syncProgressBar() {
      const pct = sources.length ? Math.round((completed / sources.length) * 100) : 0;
      summaryBar.hidden = false;
      summaryBar.state = "running";
      summaryBar.progress = pct;
      summaryBar.statusText = `${pct}% · 已处理 ${formatCount(completed)} / ${formatCount(sources.length)} 张${active?.cancelled ? "（正在停止…）" : ""}`;
      summaryBar.items = [
        { tone: "success", label: "成功", value: formatCount(doneCount) },
        { tone: "neutral", label: "待处理", value: formatCount(Math.max(0, sources.length - completed)) },
        ...(failCount ? [{ tone: "danger", label: "失败", value: formatCount(failCount) }] : []),
      ];
      syncPreviewTopVisibility();
    }

    function flush() {
      cancelAnimationFrame(progressFrame);
      progressFrame = 0;
      for (const { index, result } of pending) {
        assignResult(index, result);
        completed += 1;
      }
      pending = [];
      syncProgressBar();
      updateTableRows();
      setStatus(`已处理 ${formatCount(completed)} / ${formatCount(sources.length)} 张${active?.cancelled ? "，等待当前图片完成…" : "…"}`, "info");
    }

    const job = startJob("batch", (items) => {
      pending.push(...items);
      if (!progressFrame) progressFrame = requestAnimationFrame(flush);
    });

    try {
      assignPending(0, "等待处理");
      updateTableRows();
      syncProgressBar();
      setStatus(`正在处理 0 / ${formatCount(sources.length)} 张图片…`, "info");

      const summary = await invoke("tool_images_run", {
        jobId: job.id,
        request: { sources, outputDir: directoryField.value, operation: settings },
        progress: job.channel,
      });
      if (!mounted) return;
      flush();
      for (const [index, result] of summary.items.entries()) {
        if (index >= completed) {
          assignResult(index, result);
          completed += 1;
        }
      }
      assignPending(summary.items.length, "未处理");

      summaryBar.hidden = false;
      summaryBar.state = summary.failed ? "idle" : "done";
      summaryBar.progress = summary.skipped ? Math.round((summary.items.length / Math.max(1, sources.length)) * 100) : 100;
      summaryBar.statusText = `成功 ${formatCount(summary.succeeded)} 张，失败 ${formatCount(summary.failed)} 张${summary.skipped ? `，已停止 ${formatCount(summary.skipped)} 张` : ""}`;
      summaryBar.items = [
        { tone: "success", label: "成功", value: formatCount(summary.succeeded) },
        ...(summary.failed ? [{ tone: "danger", label: "失败", value: formatCount(summary.failed) }] : []),
        ...(summary.skipped ? [{ tone: "warning", label: "已停止", value: formatCount(summary.skipped) }] : []),
      ];

      updateTableRows();
      const counts = computeCounts();
      const savedBytes = counts.totalIn - counts.totalOut;
      const savedPct = counts.totalIn ? Math.round((savedBytes / counts.totalIn) * 100) : 0;
      const summaryText = `成功 ${formatCount(summary.succeeded)} 张，失败 ${formatCount(summary.failed)} 张${summary.skipped ? `，已停止 ${formatCount(summary.skipped)} 张` : ""}。`;
      setStatus(summaryText, summary.failed ? "warning" : "success");

      const badges = [];
      if (summary.succeeded) {
        if (settings.kind === "compress" && savedBytes > 0) {
          badges.push({ tone: "success", label: `节省 ${formatBytes(savedBytes)} (${savedPct}%)` });
        } else {
          badges.push({ tone: "success", label: `成功 ${formatCount(summary.succeeded)}` });
        }
      }
      if (summary.failed) badges.push({ tone: "danger", label: `失败 ${formatCount(summary.failed)}` });
      if (summary.skipped) badges.push({ tone: "warning", label: `已停止 ${formatCount(summary.skipped)}` });

      recordToolboxTask({
        tool: "tool-images",
        route: "tool-images",
        title: `图片处理 · ${MODE_NAMES[settings.kind] ?? settings.kind}`,
        detail: `${formatCount(sources.length)} 张 · 输出到 ${splitPathParts(directoryField.value).name || directoryField.value}`,
        summary: `${formatCount(sources.length)} 张`,
        badges,
      }, {
        toastType: summary.failed ? "warning" : "success",
        toastTitle: `${MODE_NAMES[settings.kind]}完成（成功 ${formatCount(summary.succeeded)} 张）`,
        toastContent: savedBytes > 0 && settings.kind === "compress"
          ? `共节省 ${formatBytes(savedBytes)}（${savedPct}%）`
          : summaryText,
        onView: () => navigate("toolbox"),
      });
    } catch (error) {
      if (!mounted) return;
      flush();
      assignPending(completed, "未处理");
      summaryBar.hidden = true;
      updateTableRows();
      setStatus(String(error), "danger");
    } finally {
      finish(job);
    }
  }

  function closePreview() {
    if (active?.type === "preview") cancel(active);
    preview = null;
    drag = null;
    stage.hidden = true;
    outline.hidden = true;
    picture.removeAttribute("src");
    get("preview-status").hidden = false;
    get("preview-status").textContent = "点击下方图片即可载入大图选区预览";
    get("crop-coords").textContent = "拖拽图片设置选区";
  }

  async function showPreview(path) {
    if (active?.type === "batch") return;
    if (active?.type === "preview") cancel(active);
    const current = { path };
    preview = current;
    get("preview-label").textContent = `选区预览 · ${fileName(path)}`;
    get("preview-status").hidden = false;
    get("preview-status").textContent = "正在载入预览图…";
    stage.hidden = true;
    const job = startJob("preview");
    try {
      const info = await invoke("tool_images_preview", { jobId: job.id, path, progress: job.channel });
      if (!mounted || preview !== current) return;
      Object.assign(current, { width: info.width, height: info.height });
      const dataUrl = `data:image/png;base64,${info.pngBase64}`;
      const existing = files.get(path);
      if (existing) {
        files.set(path, { ...existing, thumb: dataUrl });
        updateTableRows();
      }
      if (!stepperValueString(numbers.cropWidth).trim() && !stepperValueString(numbers.cropHeight).trim()) {
        writeCrop({ x: 0, y: 0, width: info.width, height: info.height });
      }
      picture.src = dataUrl;
      stage.style.width = `${Math.min(info.width, 460, 210 * (info.width / info.height))}px`;
      stage.style.aspectRatio = `${info.width} / ${info.height}`;
      stage.hidden = false;
      get("preview-status").hidden = true;
      drawCrop();
    } catch (error) {
      if (mounted && preview === current) {
        get("preview-status").hidden = false;
        get("preview-status").textContent = String(error);
      }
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
      x: Number(stepperValueString(numbers.x)),
      y: Number(stepperValueString(numbers.y)),
      width: Number(stepperValueString(numbers.cropWidth)),
      height: Number(stepperValueString(numbers.cropHeight)),
    };
    const valid = Object.values(box).every(Number.isInteger)
      && box.x >= 0 && box.y >= 0
      && box.width > 0 && box.height > 0
      && box.x + box.width <= width && box.y + box.height <= height;
    outline.hidden = !valid;
    const coords = get("crop-coords");
    if (valid) {
      coords.textContent = `X ${box.x} · Y ${box.y} · 宽 ${box.width} · 高 ${box.height}`;
      get("crop-dim").textContent = `${box.width} × ${box.height}`;
      outline.style.left = `${(box.x / width) * 100}%`;
      outline.style.top = `${(box.y / height) * 100}%`;
      outline.style.width = `${(box.width / width) * 100}%`;
      outline.style.height = `${(box.height / height) * 100}%`;
    } else {
      coords.textContent = `源图 ${width} × ${height} px · 选区超出范围`;
    }
  }

  function applyAspectRatioPreset(ratio) {
    cropRatio = ratio;
    if (!preview?.width || ratio === "free") return;
    const targetRatio = ratio === "16:9" ? 16 / 9 : 1;
    let w = preview.width;
    let h = Math.round(w / targetRatio);
    if (h > preview.height) {
      h = preview.height;
      w = Math.round(h * targetRatio);
    }
    w = Math.max(1, Math.min(preview.width, w));
    h = Math.max(1, Math.min(preview.height, h));
    const x = Math.floor((preview.width - w) / 2);
    const y = Math.floor((preview.height - h) / 2);
    writeCrop({ x, y, width: w, height: h });
    drawCrop();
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
    let dx = point.x - drag.x;
    let dy = point.y - drag.y;
    if (cropRatio === "16:9" || cropRatio === "1:1") {
      const r = cropRatio === "16:9" ? 16 / 9 : 1;
      const absW = Math.abs(dx);
      const absH = Math.abs(dy);
      if (absW / r > absH) dy = Math.sign(dy || 1) * Math.round(absW / r);
      else dx = Math.sign(dx || 1) * Math.round(absH * r);
    }
    const endX = Math.max(0, Math.min(preview.width, drag.x + dx));
    const endY = Math.max(0, Math.min(preview.height, drag.y + dy));
    return {
      x: Math.min(drag.x, endX),
      y: Math.min(drag.y, endY),
      width: Math.abs(endX - drag.x),
      height: Math.abs(endY - drag.y),
    };
  }

  stage.addEventListener("pointerdown", (event) => {
    if (!preview?.width || event.button !== 0 || active?.type === "batch" || drag) return;
    stage.setPointerCapture(event.pointerId);
    drag = { ...pointerPosition(event), id: event.pointerId };
  });
  stage.addEventListener("pointermove", (event) => {
    if (drag?.id === event.pointerId) drawCrop(draggedBox(event));
  });
  stage.addEventListener("pointerup", (event) => {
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

  modeGroup.addEventListener("change", () => {
    if (modeGroup.value !== "crop") closePreview();
    updateMode();
  });
  formatSelect.addEventListener("change", updateMode);
  cropRatioGroup.addEventListener("change", () => applyAspectRatioPreset(cropRatioGroup.value || "free"));
  filterGroup.addEventListener("change", () => {
    filter = filterGroup.value || "all";
    updateTableRows();
  });

  for (const key of ["x", "y", "cropWidth", "cropHeight"]) {
    numbers[key].addEventListener("input", () => drawCrop());
    numbers[key].addEventListener("change", () => drawCrop());
  }

  table.addEventListener("row-select", (event) => {
    const rowPath = event.detail?.row?.path;
    if (rowPath && modeGroup.value === "crop" && core()) {
      void showPreview(rowPath);
    }
  });

  const pickImages = () => choose({
    multiple: true,
    filters: [{ name: "静态图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
  }, addRows);

  addField.addEventListener("request-pick", pickImages);
  addField.addEventListener("clear", () => {
    if (active) return;
    closePreview();
    files.clear();
    summaryBar.hidden = true;
    setStatus("");
    updateList();
  });
  addField.addEventListener("path-drop", (event) => {
    if (active) return;
    const dropped = event.detail?.paths ?? [];
    if (dropped.length) addRows(dropped);
  });

  emptyStateEl.addEventListener("path-drop", (event) => {
    if (active) return;
    const dropped = event.detail?.paths ?? [];
    if (dropped.length) addRows(dropped);
  });
  get("empty-add").addEventListener("click", pickImages);

  clearBtn.addEventListener("click", () => {
    if (active) return;
    closePreview();
    files.clear();
    summaryBar.hidden = true;
    setStatus("");
    updateList();
  });

  directoryField.addEventListener("request-pick", () => choose({ directory: true, multiple: false }, ([path]) => {
    directoryField.value = path;
    updateControls();
  }));
  directoryField.addEventListener("clear", () => {
    if (active) return;
    directoryField.value = "";
    updateControls();
  });
  directoryField.addEventListener("path-drop", (event) => {
    if (active) return;
    const dropped = event.detail?.paths ?? [];
    if (dropped.length) {
      directoryField.value = dropped[0];
      updateControls();
    }
  });

  startBtn.addEventListener("click", run);
  stopBtn.addEventListener("click", () => {
    if (active?.type !== "batch") return;
    cancel(active);
    setStatus("等待当前图片完成，后续图片将停止处理…", "warning");
  });

  function activate() {
    setTitlebarActions([createRecentTasksTitlebarButton()]);
    disposeDrop?.();
    disposeShortcuts?.();
    disposeDrop = retainToolboxDropBridge();
    disposeShortcuts = bindWorkbenchShortcuts(page, {
      onPrimary: () => {
        if (!startBtn.disabled && !startBtn.hidden) {
          void run();
          return true;
        }
        return false;
      },
      onCancel: () => {
        if (active?.type === "batch") cancel(active);
      },
      isRunning: () => active?.type === "batch",
    });
  }

  function deactivate() {
    disposeDrop?.();
    disposeDrop = null;
    disposeShortcuts?.();
    disposeShortcuts = null;
  }

  updateMode();
  updateList();
  if (!core()) setStatus("请在桌面应用中选择和处理图片。", "muted");
  activate();

  return {
    activate,
    deactivate,
    dispose() {
      mounted = false;
      deactivate();
      cancel(active);
      cancelAnimationFrame(progressFrame);
      pending = [];
    },
  };
}
