import { navigate } from "../core/router.js";
import {
  copyText,
  createInspectionRunner,
  desktop,
  element,
  field,
  formatBytes,
  formatCount,
  invoke,
} from "./file-inspection-ui.js";
import { retainToolboxDropBridge } from "./toolbox-drop.js";
import { recordToolboxTask } from "./toolbox-history.js";
import {
  appendSafeHighlightedSegments,
  bindWorkbenchShortcuts,
  computeHashDiffSegments,
  createBadgeNode,
  setTitlebarActions,
  splitPathParts,
} from "./toolbox-workbench.js";

const HASH_PAGE_SIZE = 30;
const TEXT_LIMIT = 1024 * 1024;
const fileName = (path) => splitPathParts(path).name || path;

const ALGORITHMS = [
  { value: "sha256", label: "SHA-256" },
  { value: "sha512", label: "SHA-512" },
];

const markup = `
  <section class="gs-tool gs-tool--stacked" data-workbench="file-verification" aria-label="文件校验">
    <div class="gs-tool__main" data-hash-view>
      <div class="gs-tool__rules">
        <div class="gs-verify-top">
          <ui-path-field
            data-hash-pick
            mode="files"
            browse-label="选择文件"
            placeholder="选择或拖入待校验文件"
            droppable
          ></ui-path-field>
          <ui-select data-algorithm data-lock value="sha256" aria-label="哈希算法"></ui-select>
        </div>
        <ui-input
          data-expected
          data-lock
          icon="ri-fingerprint-line"
          placeholder="期望哈希（可选，留空仅计算哈希，比对时不一致字符会标红）"
          aria-label="期望哈希"
        ></ui-input>
      </div>

      <div class="gs-tool__preview">
        <div class="gs-tool__preview-head" data-hash-head hidden>
          <ui-chip-group data-hash-filter mode="single" value="all" aria-label="筛选校验结果"></ui-chip-group>
        </div>

        <ui-summary-bar data-hash-summary hidden>
          <span slot="actions" class="gs-muted gs-xs" data-hash-elapsed></span>
        </ui-summary-bar>
        <ui-summary-bar data-progress hidden></ui-summary-bar>

        <div class="gs-tool__empty-wrap" data-hash-empty>
          <ui-empty-state
            data-hash-empty-state
            icon="ri-shield-check-line"
            heading="选择要校验的文件"
            desc="计算 SHA-256 / SHA-512 哈希，粘贴期望值后自动逐项比对并标红差异字符"
            drop-hint="可直接拖入多个文件"
            droppable
          >
            <ui-button slot="actions" variant="primary" size="sm" data-empty-hash-pick>
              <i slot="icon" class="ri-file-add-line" aria-hidden="true"></i>选择文件
            </ui-button>
          </ui-empty-state>
        </div>

        <div class="gs-tool__table-wrap" data-hash-output hidden>
          <div class="gs-verify-hash-list" data-hash-rows role="list" aria-label="哈希校验结果"></div>
          <div class="gs-tool__table-foot" data-hash-pages hidden>
            <span data-hash-range></span>
            <div class="gs-tool__pager">
              <ui-icon-button data-hash-prev size="sm" title="上一页" aria-label="上一页"><i class="ri-arrow-left-s-line" aria-hidden="true"></i></ui-icon-button>
              <ui-icon-button data-hash-next size="sm" title="下一页" aria-label="下一页"><i class="ri-arrow-right-s-line" aria-hidden="true"></i></ui-icon-button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div class="gs-tool__main" data-base64-view hidden>
      <div class="gs-tool__rules">
        <div class="gs-base64-controls">
          <div class="gs-field">
            <span class="gs-field__label">操作</span>
            <ui-segmented-control data-direction data-lock size="sm" aria-label="Base64 操作" value="encode"></ui-segmented-control>
          </div>
          <div class="gs-field">
            <span class="gs-field__label">输入</span>
            <ui-segmented-control data-source data-lock size="sm" aria-label="输入类型" value="text"></ui-segmented-control>
          </div>
          <div class="gs-field">
            <span class="gs-field__label">输出</span>
            <ui-segmented-control data-destination data-lock size="sm" aria-label="输出类型" value="text"></ui-segmented-control>
          </div>
        </div>
      </div>

      <div class="gs-tool__preview">
        <ui-summary-bar data-b64-progress hidden></ui-summary-bar>
        <div class="gs-base64-panel" style="grid-row: 1 / -1">
          <div class="gs-field" data-text-input>
            <span class="gs-field__label" data-text-label>UTF-8 文本</span>
            <ui-textarea rows="5" data-text data-lock placeholder="在此输入要转换的文本内容"></ui-textarea>
          </div>
          <div class="gs-field" data-file-input hidden>
            <span class="gs-field__label">源文件</span>
            <ui-path-field
              data-file-pick
              mode="files"
              browse-label="选择源文件"
              placeholder="选择或拖入要转换的文件"
              droppable
            ></ui-path-field>
          </div>

          <div class="gs-field" data-base64-output hidden>
            <span class="gs-field__label" data-result-title>转换结果</span>
            <ui-textarea rows="5" data-result-text readonly aria-label="转换结果"></ui-textarea>
            <ui-path-field data-result-path mode="save" readonly hidden></ui-path-field>
          </div>
        </div>
      </div>
    </div>

    <ui-action-bar sticky aria-label="文件校验操作栏">
      <div slot="info" class="gs-action-info">
        <ui-loader data-running-loader variant="dots" style="--ui-loader-size:14px" hidden></ui-loader>
        <i data-status-icon class="ri-information-line gs-muted" aria-hidden="true"></i>
        <span data-status role="status" aria-live="polite"></span>
      </div>
      <div slot="actions">
        <ui-button data-copy-all variant="ghost" hidden>
          <i slot="icon" class="ri-file-copy-line" aria-hidden="true"></i>复制结果
        </ui-button>
        <ui-button data-hash-submit variant="primary" disabled>
          <i slot="icon" class="ri-fingerprint-line" aria-hidden="true"></i><span data-hash-submit-label>计算哈希</span>
        </ui-button>
        <ui-button data-convert variant="primary" hidden>
          <i slot="icon" class="ri-arrow-left-right-line" aria-hidden="true"></i><span data-convert-label>编码</span>
        </ui-button>
        <ui-button data-cancel hidden>
          <i slot="icon" class="ri-stop-circle-line" aria-hidden="true"></i>停止
        </ui-button>
      </div>
    </ui-action-bar>
  </section>
`;

export function syncVerificationModeDisabled(modeControl, locked) {
  modeControl?.toggleAttribute?.("disabled", Boolean(locked));
}

export function loadFileVerification(container) {
  container.innerHTML = markup;
  const root = container.querySelector('[data-workbench="file-verification"]');
  const get = (name) => field(root, name);

  // Titlebar segmented mode switcher
  const modeControl = document.createElement("ui-segmented-control");
  modeControl.setAttribute("size", "sm");
  modeControl.setAttribute("aria-label", "文件校验模式");
  modeControl.dataset.mode = "";
  modeControl.options = [
    { value: "hash", label: "哈希校验", icon: "ri-shield-check-line" },
    { value: "base64", label: "Base64 转换", icon: "ri-code-s-slash-line" },
  ];
  modeControl.value = "hash";

  const algorithm = get("algorithm");
  algorithm.options = ALGORITHMS;
  algorithm.value = "sha256";

  const direction = get("direction");
  direction.options = [
    { value: "encode", label: "编码" },
    { value: "decode", label: "解码" },
  ];
  direction.value = "encode";

  const source = get("source");
  source.options = [
    { value: "text", label: "文本" },
    { value: "file", label: "文件" },
  ];
  source.value = "text";

  const destination = get("destination");
  destination.options = [
    { value: "text", label: "显示文本" },
    { value: "file", label: "保存到文件" },
  ];
  destination.value = "text";

  const hashPick = get("hash-pick");
  const filePick = get("file-pick");
  const expectedInput = get("expected");
  const textInput = get("text");
  const hashFilter = get("hash-filter");
  const hashSummary = get("hash-summary");
  const hashOutput = get("hash-output");
  const base64Output = get("base64-output");
  const resultText = get("result-text");
  const resultPath = get("result-path");
  const runHashBtn = get("hash-submit");
  const runConvertBtn = get("convert");
  const copyAllBtn = get("copy-all");
  const cancelBtn = get("cancel");
  const statusEl = get("status");
  const statusIcon = get("status-icon");

  let paths = [];
  let inputPath = "";
  let hashResults = [];
  let hashOffset = 0;
  let activeFilter = "all";
  let lastExpectedUsed = "";
  let conversion = null;
  let choosing = false;
  let disposeDrop = null;
  let disposeShortcuts = null;

  const activeProgressBar = () => (modeControl.value === "hash" ? get("progress") : get("b64-progress"));

  const runner = createInspectionRunner({
    summaryBar: activeProgressBar,
    cancelButton: cancelBtn,
    formatProgress({ files, totalFiles, bytes, totalBytes }) {
      if (modeControl.value === "hash" && totalFiles != null) {
        const statusText = totalBytes == null
          ? `已完成 ${formatCount(files)} / ${formatCount(totalFiles)} 个文件`
          : `已完成 ${formatCount(files)} / ${formatCount(totalFiles)} 个文件 · 当前 ${formatBytes(bytes)} / ${formatBytes(totalBytes)}`;
        return {
          statusText,
          items: [{ tone: "info", label: "进度", value: `${formatCount(files)} / ${formatCount(totalFiles)}` }],
        };
      }
      return {
        statusText: totalBytes == null ? "正在处理…" : `已读取 ${formatBytes(bytes)} / ${formatBytes(totalBytes)}`,
        items: [],
      };
    },
    onBusyChange(busy) {
      if (!busy) {
        get("progress").hidden = true;
        get("b64-progress").hidden = true;
      }
      setControls(busy);
    },
  });

  const supported = Boolean(desktop());

  function setStatus(text, tone = "muted") {
    statusEl.textContent = text;
    if (tone === "danger") statusIcon.className = "ri-error-warning-line gs-tone-danger";
    else if (tone === "success") statusIcon.className = "ri-checkbox-circle-line gs-tone-success";
    else if (tone === "warning") statusIcon.className = "ri-alert-line gs-tone-warning";
    else statusIcon.className = "ri-information-line gs-muted";
  }

  function setControls(busy = runner.busy) {
    const locked = !supported || busy || choosing;
    const hashing = modeControl.value === "hash";
    syncVerificationModeDisabled(modeControl, busy || choosing);
    for (const control of root.querySelectorAll("[data-lock]")) {
      control.toggleAttribute("disabled", locked);
    }
    hashPick.disabled = locked;
    filePick.disabled = locked;
    get("empty-hash-pick").disabled = locked;

    get("running-loader").hidden = !busy;
    statusIcon.hidden = busy;

    runHashBtn.hidden = !hashing || busy;
    runHashBtn.disabled = locked || !paths.length;
    get("hash-submit-label").textContent = hashResults.length
      ? "重新计算"
      : paths.length
        ? `计算 ${formatCount(paths.length)} 个文件`
        : "计算哈希";

    runConvertBtn.hidden = hashing || busy;
    runConvertBtn.disabled = locked || (source.value === "file" && !inputPath);

    const canCopyHash = hashing && !busy && hashResults.some((r) => Boolean(r.digest));
    const canCopyBase64 = !hashing && !busy && conversion?.kind === "text" && Boolean(conversion.text);
    copyAllBtn.hidden = !(canCopyHash || canCopyBase64);
    cancelBtn.hidden = !busy;
  }

  function setMode() {
    const hashing = modeControl.value === "hash";
    get("hash-view").hidden = !hashing;
    get("base64-view").hidden = hashing;
    if (hashing) {
      if (!statusEl.textContent) setStatus("期望值可留空，仅计算哈希");
    } else {
      setConversionOptions();
    }
    setControls();
  }

  function setConversionOptions() {
    const decode = direction.value === "decode";
    const fromFile = source.value === "file";
    const toFile = destination.value === "file";
    get("text-label").textContent = decode ? "Base64 文本" : "UTF-8 文本";
    get("text-input").hidden = fromFile;
    get("file-input").hidden = !fromFile;
    get("convert-label").textContent = toFile ? "选择位置并保存" : decode ? "解码" : "编码";

    const help = decode
      ? `标准 Base64 解码，允许换行与空白${toFile ? "，保存为新文件" : "，输出须为 UTF-8 文本（限 1 MiB）"}`
      : toFile
        ? "标准 Base64 编码，保存为新文件并保留源文件"
        : "标准 Base64 编码，文本结果限 1 MiB 并支持一键复制";
    if (modeControl.value === "base64") setStatus(help);

    base64Output.hidden = true;
    conversion = null;
    setControls();
  }

  function applyHashFiles(nextPaths) {
    paths = [...new Set(nextPaths)];
    clearHashes();
    hashPick.value = paths.length ? `已选 ${formatCount(paths.length)} 个文件` : "";
    hashPick.setAttribute("browse-label", paths.length ? "更换" : "选择文件");
    hashPick.hint = paths.length === 1 ? paths[0] : paths.length > 1 ? `${fileName(paths[0])} 等 ${formatCount(paths.length)} 个文件` : "";
    get("hash-empty").hidden = paths.length > 0;
    setStatus(paths.length ? `已选 ${formatCount(paths.length)} 个文件，点击计算哈希` : "期望值可留空，仅计算哈希");
    setControls();
  }

  async function chooseFiles(multiple) {
    if (choosing || runner.busy) return;
    choosing = true;
    setControls();
    try {
      const selected = await invoke("plugin:dialog|open", { options: { multiple, directory: false } });
      if (!selected || runner.disposed) return;
      if (multiple) {
        applyHashFiles(Array.isArray(selected) ? selected : [selected]);
      } else {
        inputPath = Array.isArray(selected) ? selected[0] : selected;
        filePick.value = inputPath;
        setConversionOptions();
      }
    } catch (error) {
      if (!runner.disposed) setStatus(String(error), "danger");
    } finally {
      choosing = false;
      if (!runner.disposed) setControls();
    }
  }

  function clearHashes() {
    hashResults = [];
    hashOffset = 0;
    activeFilter = "all";
    hashOutput.hidden = true;
    hashSummary.hidden = true;
    get("hash-head").hidden = true;
    get("hash-rows").replaceChildren();
    get("hash-empty").hidden = paths.length > 0;
    setControls();
  }

  function filteredHashResults() {
    if (activeFilter === "match") return hashResults.filter((r) => !r.error && r.matches === true);
    if (activeFilter === "mismatch") return hashResults.filter((r) => !r.error && r.matches === false);
    if (activeFilter === "error") return hashResults.filter((r) => Boolean(r.error));
    return hashResults;
  }

  function drawHashes() {
    const list = filteredHashResults();
    const start = Math.min(hashOffset, Math.max(0, Math.floor((list.length - 1) / HASH_PAGE_SIZE) * HASH_PAGE_SIZE));
    hashOffset = start;
    const end = Math.min(start + HASH_PAGE_SIZE, list.length);
    const rowsEl = get("hash-rows");

    const fragment = document.createDocumentFragment();
    for (const result of list.slice(start, end)) {
      const row = element("article", null, "gs-hash-row");
      row.setAttribute("role", "listitem");

      const icon = element("i", null, "gs-hash-row__icon");
      icon.setAttribute("aria-hidden", "true");
      let badgeSpec;
      if (result.error) {
        icon.classList.add("ri-error-warning-fill", "gs-muted");
        badgeSpec = { tone: "neutral", label: "无法读取" };
      } else if (result.matches === true) {
        icon.classList.add("ri-checkbox-circle-fill", "gs-tone-success");
        badgeSpec = { tone: "success", label: "与期望值一致" };
      } else if (result.matches === false) {
        icon.classList.add("ri-close-circle-fill", "gs-tone-danger");
        badgeSpec = { tone: "danger", label: "不一致" };
      } else {
        icon.classList.add("ri-fingerprint-line", "gs-tone-info");
        badgeSpec = { tone: "info", label: "已计算" };
      }

      const name = element("span", fileName(result.path), "gs-hash-row__name");
      name.title = result.path;

      const badge = createBadgeNode(badgeSpec);

      const copyBtn = document.createElement("ui-icon-button");
      copyBtn.setAttribute("size", "sm");
      copyBtn.setAttribute("title", "复制哈希值");
      copyBtn.setAttribute("aria-label", `复制 ${fileName(result.path)} 的哈希值`);
      if (!result.digest) copyBtn.hidden = true;
      const copyIcon = element("i", null, "ri-file-copy-line");
      copyIcon.setAttribute("aria-hidden", "true");
      copyBtn.appendChild(copyIcon);
      copyBtn.addEventListener("click", () => void copy(result.digest));

      const code = element("code", null, "gs-hash-row__code");
      if (result.error) {
        code.textContent = result.error;
      } else if (result.matches === false && lastExpectedUsed) {
        const segments = computeHashDiffSegments(result.digest, lastExpectedUsed);
        appendSafeHighlightedSegments(code, segments, { markTag: "mark", markClass: "", key: "diff" });
      } else {
        code.textContent = result.digest ?? "";
      }

      row.append(icon, name, badge, copyBtn, code);
      fragment.appendChild(row);
    }

    if (!list.length) {
      const emptyNote = element("p", "当前筛选条件下没有记录。", "gs-muted gs-sm");
      emptyNote.style.padding = "16px";
      fragment.appendChild(emptyNote);
    }
    rowsEl.replaceChildren(fragment);

    const pages = get("hash-pages");
    pages.hidden = list.length <= HASH_PAGE_SIZE;
    get("hash-range").textContent = list.length
      ? `显示 ${formatCount(start + 1)}–${formatCount(end)} / ${formatCount(list.length)}`
      : "0 项";
    get("hash-prev").disabled = start === 0;
    get("hash-next").disabled = end >= list.length;
  }

  async function calculate() {
    if (runHashBtn.disabled || runner.busy) return;
    clearHashes();
    const expectedVal = expectedInput.value ?? "";
    lastExpectedUsed = expectedVal.trim();
    const startedAt = performance.now();
    try {
      const results = await runner.run("inspect_hash_files", {
        paths,
        algorithm: algorithm.value,
        expected: expectedVal,
      }, "正在计算哈希…");
      if (runner.disposed) return;

      const elapsedSec = ((performance.now() - startedAt) / 1000).toFixed(1);
      hashResults = results;

      let matched = 0;
      let mismatched = 0;
      let failed = 0;
      let computed = 0;
      for (const r of results) {
        if (r.error) failed += 1;
        else if (r.matches === true) matched += 1;
        else if (r.matches === false) mismatched += 1;
        else computed += 1;
      }

      const summaryItems = [];
      if (lastExpectedUsed) {
        summaryItems.push({ tone: "success", label: "一致", value: formatCount(matched) });
        summaryItems.push({ tone: "danger", label: "不一致", value: formatCount(mismatched) });
        if (failed) summaryItems.push({ tone: "neutral", label: "无法读取", value: formatCount(failed) });
      } else {
        summaryItems.push({ tone: "info", label: "已计算", value: formatCount(computed) });
        if (failed) summaryItems.push({ tone: "danger", label: "无法读取", value: formatCount(failed) });
      }
      hashSummary.items = summaryItems;
      hashSummary.state = mismatched || failed ? "idle" : "done";
      hashSummary.progress = null;
      hashSummary.statusText = "";
      hashSummary.hidden = false;
      get("hash-elapsed").textContent = `用时 ${elapsedSec} 秒`;

      const filterItems = [{ value: "all", label: "全部", count: formatCount(results.length) }];
      if (matched) filterItems.push({ value: "match", label: "一致", tone: "success", count: formatCount(matched) });
      if (mismatched) filterItems.push({ value: "mismatch", label: "不一致", icon: "ri-close-circle-line", tone: "danger", count: formatCount(mismatched) });
      if (failed) filterItems.push({ value: "error", label: "无法读取", tone: "warning", count: formatCount(failed) });
      get("hash-head").hidden = filterItems.length <= 1;
      hashFilter.items = filterItems;
      hashFilter.value = "all";

      drawHashes();
      get("hash-empty").hidden = true;
      hashOutput.hidden = false;
      setStatus("哈希计算完成。", mismatched || failed ? "warning" : "success");
      setControls();

      const algoLabel = algorithm.value.toUpperCase().replace("SHA", "SHA-");
      const badges = [];
      if (lastExpectedUsed) {
        if (matched) badges.push({ tone: "success", label: `一致 ${formatCount(matched)}` });
        if (mismatched) badges.push({ tone: "danger", label: `${formatCount(mismatched)} 个不一致` });
      } else if (computed) {
        badges.push({ tone: "success", label: `已计算 ${formatCount(computed)}` });
      }
      if (failed) badges.push({ tone: "warning", label: `无法读取 ${formatCount(failed)}` });

      recordToolboxTask({
        tool: "file-verification",
        route: "file-verification",
        title: `文件校验 · ${algoLabel}`,
        detail: lastExpectedUsed
          ? `${formatCount(results.length)} 个文件与期望值比对`
          : `计算 ${formatCount(results.length)} 个文件的 ${algoLabel} 哈希`,
        summary: `${formatCount(results.length)} 个文件`,
        badges,
      }, {
        toastType: mismatched || failed ? "warning" : "success",
        toastTitle: `${algoLabel} 校验完成`,
        toastContent: lastExpectedUsed
          ? `一致 ${matched} 个，不一致 ${mismatched} 个${failed ? `，无法读取 ${failed} 个` : ""}`
          : `已计算 ${computed} 个文件${failed ? `，${failed} 个无法读取` : ""}`,
        onView: () => navigate("toolbox"),
      });
    } catch (error) {
      if (!runner.disposed) setStatus(String(error), "danger");
    }
  }

  async function convert() {
    if (runConvertBtn.disabled || runner.busy) return;
    const fromFile = source.value === "file";
    const toFile = destination.value === "file";
    const args = { direction: direction.value, outputPath: null };
    if (fromFile) {
      args.inputPath = inputPath;
    } else {
      args.text = textInput.value;
      if (args.text.length > TEXT_LIMIT || new TextEncoder().encode(args.text).length > TEXT_LIMIT) {
        setStatus("文本输入超过 1 MiB，请使用文件输入。", "danger");
        return;
      }
    }
    try {
      if (toFile) {
        choosing = true;
        setControls();
        const extension = args.direction === "encode" ? ".base64" : ".decoded";
        const defaultPath = fromFile ? inputPath + extension : `转换结果${extension}`;
        try {
          args.outputPath = await invoke("plugin:dialog|save", { options: { defaultPath } });
        } finally {
          choosing = false;
          if (!runner.disposed) setControls();
        }
        if (!args.outputPath || runner.disposed) return;
      }
      setStatus("");
      conversion = null;
      base64Output.hidden = true;
      resultText.value = "";
      const result = await runner.run(
        fromFile ? "inspect_base64_file" : "inspect_base64_text",
        args,
        args.direction === "encode" ? "正在编码…" : "正在解码…",
      );
      if (runner.disposed) return;
      conversion = result;
      const isText = result.kind === "text";
      get("result-title").textContent = isText
        ? (args.direction === "encode" ? "编码结果" : "解码结果")
        : `已保存 · ${formatBytes(result.bytes)}`;
      resultText.hidden = !isText;
      resultPath.hidden = isText;
      if (isText) resultText.value = result.text;
      else resultPath.value = result.path;
      base64Output.hidden = false;
      setStatus("转换完成。", "success");
      setControls();

      const verb = args.direction === "encode" ? "编码" : "解码";
      recordToolboxTask({
        tool: "file-verification",
        route: "file-verification",
        title: `Base64 ${verb}`,
        detail: isText ? "文本转换完成" : `已输出到 ${fileName(result.path)}（${formatBytes(result.bytes)}）`,
        summary: `Base64 ${verb}`,
        badges: [{ tone: "success", label: `已${verb}` }],
      }, {
        toastType: "success",
        toastTitle: `Base64 ${verb}完成`,
        toastContent: isText ? "可点击操作栏「复制结果」" : `已保存到 ${result.path}`,
        onView: () => navigate("toolbox"),
      });
    } catch (error) {
      if (!runner.disposed) setStatus(String(error), "danger");
    }
  }

  async function copy(text) {
    if (!text) return;
    try {
      await copyText(text);
      if (!runner.disposed) setStatus("已复制到剪贴板。", "success");
    } catch (error) {
      if (!runner.disposed) setStatus(String(error), "danger");
    }
  }

  function copyAllResults() {
    if (modeControl.value === "hash") {
      const lines = hashResults
        .filter((r) => r.digest)
        .map((r) => `${r.digest}  ${fileName(r.path)}`);
      if (lines.length) void copy(lines.join("\n"));
    } else if (conversion?.kind === "text" && conversion.text) {
      void copy(conversion.text);
    }
  }

  modeControl.addEventListener("change", () => {
    setMode();
  });
  algorithm.addEventListener("change", clearHashes);
  expectedInput.addEventListener("input", clearHashes);
  hashFilter.addEventListener("change", () => {
    activeFilter = hashFilter.value || "all";
    hashOffset = 0;
    drawHashes();
  });

  hashPick.addEventListener("request-pick", () => void chooseFiles(true));
  hashPick.addEventListener("clear", () => {
    if (runner.busy) return;
    applyHashFiles([]);
  });
  hashPick.addEventListener("path-drop", (event) => {
    if (runner.busy) return;
    const dropped = event.detail?.paths ?? [];
    if (dropped.length) applyHashFiles(dropped);
  });
  get("hash-empty-state").addEventListener("path-drop", (event) => {
    if (runner.busy) return;
    const dropped = event.detail?.paths ?? [];
    if (dropped.length) applyHashFiles(dropped);
  });
  get("empty-hash-pick").addEventListener("click", () => void chooseFiles(true));

  filePick.addEventListener("request-pick", () => void chooseFiles(false));
  filePick.addEventListener("clear", () => {
    if (runner.busy) return;
    inputPath = "";
    filePick.value = "";
    setConversionOptions();
  });
  filePick.addEventListener("path-drop", (event) => {
    if (runner.busy) return;
    const dropped = event.detail?.paths ?? [];
    if (dropped.length) {
      inputPath = dropped[0];
      filePick.value = inputPath;
      setConversionOptions();
    }
  });

  get("hash-prev").addEventListener("click", () => {
    hashOffset = Math.max(0, hashOffset - HASH_PAGE_SIZE);
    drawHashes();
  });
  get("hash-next").addEventListener("click", () => {
    if (hashOffset + HASH_PAGE_SIZE < filteredHashResults().length) {
      hashOffset += HASH_PAGE_SIZE;
      drawHashes();
    }
  });

  runHashBtn.addEventListener("click", calculate);
  runConvertBtn.addEventListener("click", convert);
  copyAllBtn.addEventListener("click", copyAllResults);

  for (const control of [direction, source, destination, textInput]) {
    control.addEventListener(control === textInput ? "input" : "change", () => {
      setConversionOptions();
    });
  }

  function activate() {
    setTitlebarActions([modeControl]);
    disposeDrop?.();
    disposeShortcuts?.();
    disposeDrop = retainToolboxDropBridge();
    disposeShortcuts = bindWorkbenchShortcuts(root, {
      onPrimary: () => {
        if (modeControl.value === "hash" && !runHashBtn.disabled && !runHashBtn.hidden) {
          void calculate();
          return true;
        }
        if (modeControl.value === "base64" && !runConvertBtn.disabled && !runConvertBtn.hidden) {
          void convert();
          return true;
        }
        return false;
      },
      onCancel: () => runner.cancel(),
      isRunning: () => runner.busy,
    });
  }

  function deactivate() {
    disposeDrop?.();
    disposeDrop = null;
    disposeShortcuts?.();
    disposeShortcuts = null;
  }

  setMode();
  setConversionOptions();
  setControls();
  if (!supported) setStatus("请在桌面应用中选择文件和转换内容。", "muted");
  activate();

  return {
    activate,
    deactivate,
    dispose() {
      deactivate();
      runner.dispose();
    },
  };
}
