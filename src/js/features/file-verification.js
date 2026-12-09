
import {
  button, copyText, createInspectionRunner, desktop, element, field, formatBytes,
  integer, invoke, progressMarkup, segmented,
} from "./file-inspection-ui.js";

const HASH_PAGE_SIZE = 30;
const TEXT_LIMIT = 1024 * 1024;
const fileName = (path) => path.split(/[\\/]/u).at(-1);

const markup = `
  <ui-segmented-control class="inspection-mode" aria-label="文件工具" data-mode value="hash"></ui-segmented-control>
  <ui-panel>
    <div class="inspection-fields" data-hash>
      <div class="inspection-field">
        <span>算法</span>
        <ui-segmented-control data-algorithm data-lock aria-label="哈希算法" value="sha256"></ui-segmented-control>
      </div>
      <div class="inspection-field">
        <span>待校验文件</span>
        <div class="inspection-actions" data-hash-pick></div>
        <div data-hash-selection class="inspection-path inspection-muted">未选择文件</div>
      </div>
      <label class="inspection-field">
        <span>预期哈希（可选）</span>
        <ui-input data-expected data-lock placeholder="填写十六进制值，与每个所选文件比对"></ui-input>
      </label>
      <div class="inspection-actions" data-hash-submit></div>
    </div>
    <div class="inspection-fields" data-base64 hidden>
      <div class="inspection-choices">
        <div class="inspection-field">
          <span>操作</span>
          <ui-segmented-control data-direction data-lock aria-label="Base64 操作" value="encode"></ui-segmented-control>
        </div>
        <div class="inspection-field">
          <span>输入</span>
          <ui-segmented-control data-source data-lock aria-label="输入类型" value="text"></ui-segmented-control>
        </div>
        <div class="inspection-field">
          <span>输出</span>
          <ui-segmented-control data-destination data-lock aria-label="输出类型" value="text"></ui-segmented-control>
        </div>
      </div>
      <label class="inspection-field" data-text-input>
        <span data-text-label>UTF-8 文本</span>
        <ui-textarea rows="5" data-text data-lock></ui-textarea>
      </label>
      <div class="inspection-field" data-file-input hidden>
        <div class="inspection-actions" data-file-pick></div>
        <div class="inspection-path inspection-muted" data-source-path>未选择文件</div>
      </div>
      <p class="inspection-muted" data-conversion-help></p>
      <div class="inspection-actions" data-convert></div>
    </div>
    ${progressMarkup}
    <p class="inspection-status" data-status role="status"></p>
  </ui-panel>
  <ui-panel data-hash-output hidden>
    <div class="inspection-results">
      <h2 data-hash-summary>哈希结果</h2>
      <div data-hash-rows class="inspection-hash-rows"></div>
      <div data-hash-pages class="inspection-pager" aria-label="哈希结果分页" hidden></div>
    </div>
  </ui-panel>
  <ui-panel data-base64-output hidden>
    <div class="inspection-results">
      <div class="inspection-actions" data-result-actions><h2 data-result-title></h2></div>
      <textarea class="inspection-text-result" data-result-text aria-label="转换结果" rows="5" wrap="off" readonly></textarea>
      <p data-result-path class="inspection-path" hidden></p>
    </div>
  </ui-panel>`;

export function loadFileVerification(container) {
  const root = element("section", null, "inspection-page inspection-verification");
  root.setAttribute("aria-label", "文件校验");
  root.innerHTML = markup;
  container.append(root);

  const get = (name) => field(root, name);
  const status = get("status");
  const mode = segmented(get("mode"), [["hash", "哈希校验"], ["base64", "Base64"]]);
  const algorithm = segmented(get("algorithm"), [["sha256", "SHA-256"], ["sha512", "SHA-512"]]);
  const direction = segmented(get("direction"), [["encode", "编码"], ["decode", "解码"]]);
  const source = segmented(get("source"), [["text", "文本"], ["file", "文件"]]);
  const destination = segmented(get("destination"), [["text", "显示文本"], ["file", "保存到文件"]]);
  const expected = get("expected");
  const input = get("text");
  const hashOutput = get("hash-output");
  const base64Output = get("base64-output");
  const resultText = get("result-text");
  const resultPath = get("result-path");
  let paths = [];
  let inputPath;
  let hashResults = [];
  let hashOffset = 0;
  let conversion;
  let choosing = false;

  const chooseHash = button("选择文件", () => chooseFiles(true), { icon: "ri-file-add-line" });
  const chooseSource = button("选择源文件", () => chooseFiles(false), { icon: "ri-file-add-line" });
  const runHash = button("计算哈希", calculate, { variant: "primary", icon: "ri-fingerprint-line" });
  const runConversion = button("", convert, { variant: "primary", icon: "ri-arrow-left-right-line" });
  const conversionLabel = element("span");
  runConversion.append(conversionLabel);
  const copyConversion = button("复制结果", () => copy(conversion?.text ?? ""), { icon: "ri-file-copy-line" });
  get("hash-pick").append(chooseHash);
  get("file-pick").append(chooseSource);
  get("hash-submit").append(runHash);
  get("convert").append(runConversion);
  get("result-actions").append(copyConversion);

  const runner = createInspectionRunner(root, progressText, setControls);
  const supported = Boolean(desktop());
  setMode();
  setConversionOptions();
  setControls();
  if (!supported) status.textContent = "请在桌面应用中选择文件和转换内容。";

  function setControls(busy = runner.busy) {
    const locked = !supported || busy || choosing;
    for (const control of [mode, ...root.querySelectorAll("[data-lock]"), chooseHash, chooseSource]) {
      control.toggleAttribute("disabled", locked);
    }
    runHash.disabled = locked || !paths.length;
    runConversion.disabled = locked || (source.value === "file" && !inputPath);
  }

  function setMode() {
    const hashing = mode.value === "hash";
    get("hash").hidden = !hashing;
    get("base64").hidden = hashing;
    hashOutput.hidden = !hashing || !hashResults.length;
    base64Output.hidden = hashing || !conversion;
  }

  function setConversionOptions() {
    const decode = direction.value === "decode";
    const fromFile = source.value === "file";
    const toFile = destination.value === "file";
    const label = decode ? "Base64 文本" : "UTF-8 文本";
    get("text-label").textContent = label;
    get("text-input").hidden = fromFile;
    get("file-input").hidden = !fromFile;
    conversionLabel.textContent = toFile ? "选择位置并保存" : "转换";
    const help = decode
      ? "使用标准 Base64，允许换行和空白。" + (toFile ? "" : " 解码结果须为 UTF-8 文本。")
      : toFile ? "输出标准 Base64 文本文件。" : "输出标准 Base64 文本。";
    get("conversion-help").textContent = help + (toFile
      ? " 保存为新文件，保留源文件。"
      : " 文本结果限 1 MiB，可复制。");
    base64Output.hidden = true;
    conversion = undefined;
    setControls();
  }

  async function chooseFiles(multiple) {
    choosing = true;
    setControls();
    try {
      const selected = await invoke("plugin:dialog|open", { options: { multiple, directory: false } });
      if (!selected || runner.disposed) return;
      status.textContent = "";
      if (multiple) {
        paths = [...new Set(Array.isArray(selected) ? selected : [selected])];
        clearHashes();
        const selection = get("hash-selection");
        selection.replaceChildren(element("strong", "已选择 " + integer.format(paths.length) + " 个文件"));
        for (const path of paths.slice(0, 3)) selection.append(element("div", path));
        if (paths.length > 3) selection.append(element("div", "其余文件将在结果中显示"));
      } else {
        inputPath = selected;
        get("source-path").textContent = inputPath;
        setConversionOptions();
      }
    } catch (error) {
      if (!runner.disposed) status.textContent = String(error);
    } finally {
      choosing = false;
      if (!runner.disposed) setControls();
    }
  }

  function clearHashes() {
    hashResults = [];
    hashOffset = 0;
    hashOutput.hidden = true;
    get("hash-rows").replaceChildren();
    status.textContent = "";
  }

  function drawHashes() {
    const rows = get("hash-rows");
    const start = hashOffset;
    const end = Math.min(start + HASH_PAGE_SIZE, hashResults.length);
    rows.replaceChildren(...hashResults.slice(start, end).map((result) => {
      const row = element("article", null, "inspection-hash-row");
      const header = element("div", null, "inspection-hash-heading");
      const name = element("strong", fileName(result.path));
      name.title = result.path;
      header.append(name);
      const verdict = result.error ? "读取失败" : result.matches === true ? "匹配"
        : result.matches === false ? "不匹配" : "已计算";
      const tone = result.error || result.matches === false ? "error"
        : result.matches ? "success" : "neutral";
      header.append(element("span", verdict, "inspection-verdict inspection-verdict--" + tone));
      if (result.digest) header.append(button("复制", () => copy(result.digest), { icon: "ri-file-copy-line" }));
      row.append(header, element(result.error ? "p" : "code", result.error ?? result.digest));
      return row;
    }));
    const pages = get("hash-pages");
    pages.hidden = hashResults.length <= HASH_PAGE_SIZE;
    if (pages.hidden) {
      pages.replaceChildren();
    } else {
      const move = (offset, focus) => {
        hashOffset = offset;
        drawHashes();
        const control = pages.querySelector("[data-" + focus + "]:not([disabled])")
          ?? pages.querySelector("ui-button:not([disabled])");
        control?.querySelector("button")?.focus();
      };
      const back = button("上一页", () => move(start - HASH_PAGE_SIZE, "prev"));
      const next = button("下一页", () => move(end, "next"));
      back.dataset.prev = "";
      next.dataset.next = "";
      back.disabled = start === 0;
      next.disabled = end >= hashResults.length;
      pages.replaceChildren(back, element("span", (start + 1) + "–" + end + " / " + hashResults.length), next);
    }
  }

  async function calculate() {
    if (runHash.disabled) return;
    clearHashes();
    try {
      const results = await runner.run("inspect_hash_files", {
        paths, algorithm: algorithm.value, expected: expected.value,
      }, "正在计算哈希…");
      if (runner.disposed) return;
      hashResults = results;
      let failures = 0;
      let mismatches = 0;
      for (const result of results) {
        if (result.error) failures += 1;
        else if (result.matches === false) mismatches += 1;
      }
      const counts = ["哈希结果 · " + integer.format(results.length) + " 个文件"];
      if (failures) counts.push(integer.format(failures) + " 个读取失败");
      if (mismatches) counts.push(integer.format(mismatches) + " 个不匹配");
      get("hash-summary").textContent = counts.join("，");
      drawHashes();
      hashOutput.hidden = false;
      status.textContent = "哈希计算完成。";
    } catch (error) {
      if (!runner.disposed) status.textContent = String(error);
    }
  }

  async function convert() {
    if (runConversion.disabled) return;
    const fromFile = source.value === "file";
    const toFile = destination.value === "file";
    const args = { direction: direction.value, outputPath: null };
    if (fromFile) {
      args.inputPath = inputPath;
    } else {
      args.text = input.value;
      if (args.text.length > TEXT_LIMIT || new TextEncoder().encode(args.text).length > TEXT_LIMIT) {
        status.textContent = "文本输入超过 1 MiB，请使用文件输入。";
        return;
      }
    }
    try {
      if (toFile) {
        choosing = true;
        setControls();
        const extension = args.direction === "encode" ? ".base64" : ".decoded";
        const defaultPath = fromFile ? inputPath + extension : "转换结果" + extension;
        try {
          args.outputPath = await invoke("plugin:dialog|save", { options: { defaultPath } });
        } finally {
          choosing = false;
          if (!runner.disposed) setControls();
        }
        if (!args.outputPath || runner.disposed) return;
      }
      status.textContent = "";
      conversion = undefined;
      base64Output.hidden = true;
      resultText.value = "";
      const result = await runner.run(fromFile ? "inspect_base64_file" : "inspect_base64_text",
        args, args.direction === "encode" ? "正在编码…" : "正在解码…");
      if (runner.disposed) return;
      conversion = result;
      const text = result.kind === "text";
      get("result-title").textContent = text ? (args.direction === "encode" ? "编码结果" : "解码结果")
        : "已保存 · " + formatBytes(result.bytes);
      resultText.hidden = !text;
      resultPath.hidden = text;
      copyConversion.hidden = !text;
      if (text) resultText.value = result.text;
      else resultPath.textContent = result.path;
      base64Output.hidden = false;
      status.textContent = "转换完成。";
    } catch (error) {
      if (!runner.disposed) status.textContent = String(error);
    }
  }

  async function copy(text) {
    try {
      await copyText(text);
      if (!runner.disposed) status.textContent = "已复制。";
    } catch (error) {
      if (!runner.disposed) status.textContent = String(error);
    }
  }

  function progressText({ files, totalFiles, bytes, totalBytes }) {
    if (mode.value === "hash" && totalFiles != null) {
      const counts = "已完成 " + integer.format(files) + " / " + integer.format(totalFiles) + " 个文件";
      return totalBytes == null ? counts : counts + " · 当前文件 " + formatBytes(bytes) + " / " + formatBytes(totalBytes);
    }
    return totalBytes == null ? "" : "已读取 " + formatBytes(bytes) + " / " + formatBytes(totalBytes);
  }

  mode.addEventListener("change", () => { setMode(); status.textContent = ""; });
  algorithm.addEventListener("change", clearHashes);
  expected.addEventListener("input", clearHashes);
  for (const control of [direction, source, destination, input]) {
    control.addEventListener(control === input ? "input" : "change", () => {
      status.textContent = "";
      setConversionOptions();
    });
  }
  return () => runner.dispose();
}
