
import {
  button, createInspectionRunner, desktop, element, field, formatBytes,
  integer, invoke, percentage, progressMarkup,
} from "./file-inspection-ui.js";

const markup = `
  <div class="inspection-actions" data-toolbar></div>
  ${progressMarkup}
  <p class="inspection-status" data-status role="status"></p>
  <p class="inspection-muted" data-hint>选择目录查看文件和子目录的逻辑大小。</p>
  <div data-result class="inspection-disk-results" hidden>
    <ui-panel>
      <div class="inspection-disk-summary">
        <div class="inspection-disk-title">
          <div>
            <p class="inspection-current-path" data-path tabindex="-1"></p>
            <p class="inspection-muted" data-counts></p>
          </div>
          <strong class="inspection-total" data-total></strong>
        </div>
        <p class="inspection-warning" data-warning hidden></p>
        <details data-errors hidden>
          <summary>查看部分读取错误</summary>
          <ul data-error-list></ul>
        </details>
        <div class="inspection-disk-chart" data-chart role="group" aria-label="当前目录的空间分布"></div>
        <div class="inspection-disk-legend" data-legend role="group" aria-label="空间分布图例"></div>
        <p class="inspection-muted" data-empty hidden></p>
      </div>
    </ui-panel>
    <ui-panel>
      <div class="inspection-disk-details">
        <div class="inspection-disk-list-heading">
          <h2>本层明细</h2>
          <span class="inspection-muted">大小 · 占比</span>
        </div>
        <div class="inspection-disk-list" data-rows></div>
        <div class="inspection-pager" data-pages hidden></div>
      </div>
    </ui-panel>
    <p class="inspection-muted inspection-disk-method">按普通文件的逻辑字节统计，子目录包含其下各层文件。硬链接按路径分别计数，跳过符号链接、重解析点和特殊文件。</p>
  </div>`;

export function loadDiskUsage(container) {
  const root = element("section", null, "inspection-page inspection-disk");
  root.setAttribute("aria-label", "磁盘占用");
  root.innerHTML = markup;
  container.append(root);

  const get = (name) => field(root, name);
  const status = get("status");
  const chart = get("chart");
  const legend = get("legend");
  const rows = get("rows");
  const pageControls = get("pages");
  const currentPath = get("path");
  const supported = Boolean(desktop());
  const history = [];
  let rootPath;
  let page;
  let reading = false;
  let choosing = false;
  let selected;
  let hovered;
  let focused;
  const back = button("返回上一级", goBack, { icon: "ri-arrow-left-line" });
  const choose = button("选择目录", chooseDirectory, { variant: "primary", icon: "ri-folder-open-line" });
  const refresh = button("重扫根目录", () => scan(rootPath), { icon: "ri-refresh-line" });
  get("toolbar").append(choose, refresh, back);

  const runner = createInspectionRunner(root, progressText, setControls);
  setControls();
  if (!supported) status.textContent = "请在桌面应用中扫描目录。";

  function locked() { return !supported || runner.busy || choosing || reading; }

  function setControls(scanning = runner.busy) {
    const disabled = !supported || scanning || choosing || reading;
    choose.disabled = disabled;
    refresh.disabled = disabled || !rootPath;
    back.disabled = disabled;
    back.hidden = history.length === 0;
    for (const control of get("result").querySelectorAll("button[data-entry]")) control.disabled = disabled;
    for (const control of pageControls.querySelectorAll("ui-button")) control.disabled = disabled;
  }

  async function chooseDirectory() {
    if (locked()) return;
    let path;
    choosing = true;
    setControls();
    try {
      path = await invoke("plugin:dialog|open", { options: { directory: true, multiple: false } });
    } catch (error) {
      if (!runner.disposed) status.textContent = String(error);
    } finally {
      choosing = false;
      if (!runner.disposed) setControls();
    }
    if (path && !runner.disposed) await scan(path);
  }

  function progressText({ files, directories, bytes, errors, finishing }) {
    if (finishing || !(files || directories || errors)) return "";
    const counts = "已扫描 " + integer.format(directories) + " 个子目录、"
      + integer.format(files) + " 个文件 · " + formatBytes(bytes);
    return errors ? counts + " · " + integer.format(errors) + " 项读取失败" : counts;
  }

  async function scan(path) {
    if (locked()) return;
    status.textContent = "";
    try {
      const result = await runner.run("inspect_disk_scan", { path }, "正在打开目录…");
      if (runner.disposed) return;
      rootPath = path;
      refresh.title = path;
      history.length = 0;
      showPage(result, null);
      status.textContent = "扫描完成。";
    } catch (error) {
      if (!runner.disposed) {
        const note = page ? " 当前仍显示上次扫描结果。" : "";
        status.textContent = String(error) + note;
      }
    }
  }

  async function load(directoryId, offset, update) {
    if (locked()) return;
    reading = true;
    setControls();
    status.textContent = "";
    try {
      const result = await invoke("inspect_disk_page", { scanId: page.scanId, directoryId, offset });
      if (runner.disposed) return;
      // Re-enable the new controls before moving keyboard focus.
      reading = false;
      update(result);
    } catch (error) {
      if (!runner.disposed) status.textContent = String(error);
    } finally {
      reading = false;
      if (!runner.disposed) setControls();
    }
  }

  function open(child) {
    const previous = { id: page.directoryId, offset: page.offset, childId: child.id };
    void load(child.id, 0, (result) => {
      history.push(previous);
      showPage(result, null);
      currentPath.focus();
    });
  }

  function goBack() {
    const previous = history.at(-1);
    if (!previous) return;
    void load(previous.id, previous.offset, (result) => {
      history.pop();
      const child = result.children.find(({ id }) => id === previous.childId);
      showPage(result, child?.rank < result.chart.length ? String(child.id) : "other");
      focusRow(String(previous.childId));
    });
  }

  function showPage(next, selection) {
    page = next;
    selected = selection;
    hovered = null;
    focused = null;
    currentPath.textContent = page.path;
    currentPath.title = page.path;
    get("hint").hidden = true;
    get("result").hidden = false;
    const { usage } = page;
    get("counts").textContent = integer.format(usage.directories) + " 个子目录 · "
      + integer.format(usage.files) + " 个文件";
    get("total").textContent = formatBytes(usage.bytes);
    get("total").title = integer.format(usage.bytes) + " 字节";
    const messages = [];
    if (usage.errors) messages.push(integer.format(usage.errors) + " 项读取失败，大小为部分结果");
    if (usage.skipped) messages.push("跳过 " + integer.format(usage.skipped) + " 项链接、重解析点或特殊文件");
    const warning = get("warning");
    warning.hidden = !messages.length;
    warning.textContent = messages.join(" · ");
    get("errors").hidden = !page.issues.length;
    get("error-list").replaceChildren(...page.issues.map(({ path, message }) =>
      element("li", path + " · " + message)));
    drawDistribution();
    drawRows();
    setControls();
    highlight();
  }

  function buckets() {
    const items = page.chart.map((child) => ({
      key: String(child.id), color: child.rank, label: child.name, bytes: child.usage.bytes, rank: child.rank,
    }));
    const otherCount = page.childCount - items.length;
    const chartBytes = items.reduce((sum, item) => sum + item.bytes, 0);
    if (page.directFiles) {
      items.push({ key: "files", color: "files", label: "本层文件", bytes: page.directBytes });
    }
    if (otherCount) {
      items.push({
        key: "other", color: "other",
        label: "其他子目录（" + integer.format(otherCount) + "）",
        bytes: page.usage.bytes - chartBytes - page.directBytes,
        rank: page.chart.length,
      });
    }
    return items;
  }

  function drawDistribution() {
    const items = buckets();
    const total = page.usage.bytes;
    chart.hidden = !total;
    chart.replaceChildren(...items.filter((item) => item.bytes > 0).map((item) => {
      const segment = groupButton(item, "inspection-disk-segment");
      segment.style.flexBasis = item.bytes / total * 100 + "%";
      return segment;
    }));
    legend.hidden = !items.length;
    legend.replaceChildren(...items.map((item) => {
      const entry = groupButton(item, "inspection-disk-key");
      entry.append(swatch(), element("span", item.label, "inspection-disk-key-name"),
        element("span", formatBytes(item.bytes), "inspection-disk-size"),
        element("span", percentage(item.bytes, total), "inspection-disk-share"));
      return entry;
    }));
    const empty = get("empty");
    empty.hidden = Boolean(total);
    empty.textContent = page.usage.files ? "已统计文件的逻辑大小为 0 B。" : "此目录下没有统计到普通文件。";
  }

  function swatch() {
    const node = element("span", null, "inspection-disk-swatch");
    node.setAttribute("aria-hidden", "true");
    return node;
  }

  function groupButton(item, className) {
    const entry = interactive(className, item.key, item.color, () => selectBucket(item));
    const label = item.label + " · " + formatBytes(item.bytes) + " · " + percentage(item.bytes, page.usage.bytes);
    entry.title = label;
    entry.setAttribute("aria-label", label);
    entry.setAttribute("aria-pressed", "false");
    return entry;
  }

  function interactive(className, bucket, color, activate, rowKey = bucket) {
    const entry = element("button", null, className);
    entry.type = "button";
    entry.dataset.entry = rowKey;
    entry.dataset.bucket = bucket;
    entry.dataset.color = color;
    entry.addEventListener("click", activate);
    entry.addEventListener("pointerenter", () => { hovered = bucket; highlight(); });
    entry.addEventListener("pointerleave", () => { hovered = null; highlight(); });
    entry.addEventListener("focus", () => { focused = bucket; highlight(); });
    entry.addEventListener("blur", () => { focused = null; highlight(); });
    return entry;
  }

  function highlight() {
    const active = hovered ?? focused ?? selected;
    for (const node of get("result").querySelectorAll("[data-bucket]")) {
      const bucket = node.dataset.bucket;
      node.classList.toggle("is-highlighted", bucket === active);
      if (node.hasAttribute("aria-pressed")) node.setAttribute("aria-pressed", String(bucket === selected));
    }
  }

  function focusRow(key) {
    const row = key === "other"
      ? rows.querySelector('[data-bucket="other"]')
      : rows.querySelector('[data-entry="' + key + '"]');
    row?.focus();
  }

  function selectBucket(item) {
    selected = item.key;
    if (item.rank != null && (item.rank < page.offset || item.rank >= page.offset + page.children.length)) {
      void load(page.directoryId, item.rank, (result) => {
        showPage(result, item.key);
        focusRow(item.key);
      });
      return;
    }
    highlight();
    focusRow(item.key);
  }

  function drawRows() {
    const createRow = (label, detail, bytes, bucket, color, callback, key, icon) => {
      const row = interactive("inspection-disk-row", bucket, color, callback, key);
      const title = element("span", null, "inspection-disk-row-name");
      const glyph = element("i", null, icon);
      glyph.setAttribute("aria-hidden", "true");
      const text = element("span", label);
      text.title = label;
      title.append(swatch(), glyph, text);
      if (detail) title.append(element("small", detail, "inspection-muted"));
      row.append(title, element("span", formatBytes(bytes), "inspection-disk-size"),
        element("span", percentage(bytes, page.usage.bytes), "inspection-disk-share"));
      return row;
    };
    rows.replaceChildren();
    if (page.directFiles) {
      rows.append(createRow("本层文件", integer.format(page.directFiles) + " 个文件", page.directBytes,
        "files", "files", () => { selected = "files"; highlight(); }, "files", "ri-file-list-3-line"));
    }
    for (const child of page.children) {
      const inChart = child.rank < page.chart.length;
      const key = String(child.id);
      const detail = child.usage.errors ? "部分结果 · " + integer.format(child.usage.errors) + " 项读取失败" : "";
      rows.append(createRow(child.name, detail, child.usage.bytes, inChart ? key : "other",
        inChart ? child.rank : "other", () => open(child), key, "ri-folder-3-line"));
    }
    if (!rows.firstChild) rows.append(element("p", "本层没有可列出的文件或子目录。", "inspection-muted"));

    pageControls.hidden = page.previousOffset == null && page.nextOffset == null;
    pageControls.replaceChildren();
    if (!pageControls.hidden) {
      const turn = (offset, focus) => {
        void load(page.directoryId, offset, (result) => {
          showPage(result, selected);
          (pageControls.querySelector("[data-" + focus + "]:not([disabled])")
            ?? pageControls.querySelector("ui-button:not([disabled])"))?.focus();
        });
      };
      const range = element("span", "子目录 " + (page.offset + 1) + "–"
        + (page.offset + page.children.length) + " / " + page.childCount);
      if (page.previousOffset != null) {
        const previous = button("上一页", () => turn(page.previousOffset, "prev"));
        previous.dataset.prev = "";
        pageControls.append(previous);
      }
      pageControls.append(range);
      if (page.nextOffset != null) {
        const next = button("下一页", () => turn(page.nextOffset, "next"));
        next.dataset.next = "";
        pageControls.append(next);
      }
    }
  }

  return () => runner.dispose();
}
