import { navigate } from "../core/router.js";
import { ipc } from "../core/ipc.js";
import { bindFileActions } from "./file-browser-actions.js";
import { watchProjectProgress } from "./sync-progress.js";
import { gitFileKind } from "./git-status.js";
import { createFileEntryBatcher, DEFAULT_ENTRY_BATCH_SIZE } from "./file-browser-batcher.js";
export { createFileEntryBatcher, DEFAULT_ENTRY_BATCH_SIZE };

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });
const byteFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

export function render() {
  return `<section class="file-browser" aria-label="项目文件管理器">
    <div class="file-browser__toolbar">
      <div class="file-browser__navigation">
        <ui-button id="back-from-file-browser" variant="ghost" size="sm" title="返回项目列表" aria-label="返回项目列表"><i slot="icon" class="ri-arrow-left-line" aria-hidden="true"></i>返回</ui-button>
        <nav class="file-browser__crumbs" aria-label="当前目录"></nav>
        <ui-icon-button id="open-file-browser-directory" size="sm" title="在文件资源管理器中打开" aria-label="在文件资源管理器中打开"><i class="ri-external-link-line" aria-hidden="true"></i></ui-icon-button>
        <ui-button data-refresh variant="ghost" size="sm" title="刷新目录" aria-label="刷新目录"><i slot="icon" class="ri-refresh-line" aria-hidden="true"></i></ui-button>
      </div>
      <div class="file-browser__settings">
        <ui-segmented-control data-view value="details" aria-label="文件视图"></ui-segmented-control>
        <ui-select data-sort aria-label="排序方式">
          <option value="name">按名称</option><option value="modified">按修改时间</option><option value="size">按大小</option><option value="type">按类型</option>
        </ui-select>
        <ui-button data-direction variant="ghost" size="sm"><i slot="icon" class="ri-sort-asc" aria-hidden="true"></i><span data-direction-label>升序</span></ui-button>
      </div>
    </div>
    <div class="file-browser__panes">
      <aside id="file-browser-tree" class="file-browser__tree" aria-label="目录树"><h3>目录</h3><div data-tree></div></aside>
      <ui-resize-divider data-resize-tree aria-label="调整目录树宽度" aria-controls="file-browser-tree"></ui-resize-divider>
      <div class="file-browser__list" aria-label="当前目录中的文件">
        <div data-entries></div>
        <div class="file-browser__batch-bar" data-batch-bar hidden>
          <span data-batch-summary role="status"></span>
          <div class="file-browser__batch-actions">
            <ui-button size="sm" variant="ghost" data-batch-more>加载更多</ui-button>
            <ui-button size="sm" variant="ghost" data-batch-all>全部显示</ui-button>
          </div>
        </div>
        <p class="file-browser__message" data-list-message role="status"></p>
      </div>
      <ui-resize-divider data-resize-preview reverse aria-label="调整文件预览宽度" aria-controls="file-browser-preview"></ui-resize-divider>
      <aside id="file-browser-preview" class="file-browser__preview" aria-label="文件预览"><h3>预览</h3><div data-preview></div></aside>
    </div>
    <div class="sync-file-progress" data-operation-progress hidden></div>
    <div class="file-browser__status"><span data-selection-count></span><span data-action-feedback role="status"></span></div>
    <div class="file-browser__marquee" data-marquee hidden aria-hidden="true"></div>
    <div class="file-browser__drag-image" data-drag-image hidden aria-hidden="true"><i></i><span></span><b></b></div>
    <div class="file-browser__drop-hint" data-drop-hint hidden role="status"></div>
  </section>`;
}

const paneWidths = {};

function bindPaneWidths(page) {
  const panes = page.querySelector(".file-browser__panes");
  const dividers = [page.querySelector("[data-resize-tree]"), page.querySelector("[data-resize-preview]")];
  const names = ["tree", "preview"];
  const minimum = [138, 180];
  let rafId = null;

  function layout() {
    const available = panes.clientWidth;
    if (!dividers[0].getClientRects().length) return;
    const widthBudget = available - 260 - 16;
    const tree = Math.min(paneWidths.tree ?? minimum[0], widthBudget - minimum[1]);
    const widths = [Math.max(minimum[0], tree)];
    widths.push(Math.max(minimum[1], Math.min(paneWidths.preview ?? minimum[1], widthBudget - widths[0])));
    dividers.forEach((divider, index) => {
      divider.setAttribute("min", minimum[index]);
      divider.setAttribute("max", widthBudget - widths[1 - index]);
      divider.value = widths[index];
      panes.style.setProperty(`--file-${names[index]}-width`, `${widths[index]}px`);
    });
  }

  function scheduleLayout() {
    if (rafId !== null) return;
    rafId = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => {
        rafId = null;
        layout();
      })
      : (layout(), null);
  }

  dividers.forEach((divider, index) => divider.addEventListener("resize", ({ detail }) => {
    // Preserve the other pane's visible width at its current value while dragging.
    paneWidths[names[1 - index]] = dividers[1 - index].value;
    paneWidths[names[index]] = detail.value;
    layout();
  }));
  const observer = new ResizeObserver(scheduleLayout);
  observer.observe(panes);
  layout();
  return () => {
    observer.disconnect();
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  };
}

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text != null) element.textContent = text;
  return element;
}

function glyph(name) {
  const element = node("i", name);
  element.setAttribute("aria-hidden", "true");
  return element;
}

function extension(entry) {
  const index = entry.name.lastIndexOf(".");
  return entry.directory || index <= 0 ? "" : entry.name.slice(index + 1).toUpperCase();
}

function fileSize(size) {
  if (size == null) return "—";
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit++; }
  return `${byteFormat.format(size)} ${units[unit]}`;
}

export function bindEvents({
  project,
  embedded = false,
  scope = document,
  invoke = ipc.isDesktop() ? (command, args) => ipc.invoke(command, args) : undefined,
  entryAction,
  from = "home",
  batchSize = DEFAULT_ENTRY_BATCH_SIZE,
} = {}) {
  const home = scope.querySelector("#back-from-file-browser");
  const explorer = scope.querySelector("#open-file-browser-directory");
  home.setAttribute("aria-label", "返回项目列表");
  explorer.setAttribute("aria-label", "在文件资源管理器中打开");
  home.hidden = embedded;
  if (!embedded) home.focus();
  home.addEventListener("click", () => navigate(from));
  const page = scope.querySelector(".file-browser");
  const stopResize = bindPaneWidths(page);
  const find = (name) => page.querySelector(`[data-${name}]`);
  const crumbs = page.querySelector(".file-browser__crumbs");
  const view = find("view");
  view.options = [{ value: "details", label: "详情" }, { value: "tiles", label: "平铺" }];
  const sort = find("sort");
  const direction = find("direction");
  find("refresh").setAttribute("aria-label", "刷新目录");
  const tree = find("tree");
  const pane = page.querySelector(".file-browser__list");
  const entries = find("entries");
  const batchBar = find("batch-bar");
  const batchSummary = find("batch-summary");
  const batchMore = find("batch-more");
  const batchAll = find("batch-all");
  const listMessage = find("list-message");
  const preview = find("preview");
  const location = new Map();
  let path = [];
  let listing = [];
  let listingByName = new Map();
  let actions;
  let ascending = true;
  let listRequest = 0;
  let previewRequest = 0;
  let scrollRafId = null;
  const pathKey = value => JSON.stringify(value);

  function list(directory) {
    const key = pathKey(directory);
    if (!location.has(key)) {
      location.set(key, invoke("list_sync_project_files", { id: project.id, path: directory }).catch((error) => {
        location.delete(key);
        throw error;
      }));
    }
    return location.get(key);
  }

  function showPreviewMessage(message) {
    preview.replaceChildren(node("p", "file-browser__message", message));
  }

  function makeTreeItem(label, directory, open = false) {
    const branch = node("details", "file-browser__branch");
    const summary = node("summary", "file-browser__branch-label");
    summary.dataset.folder = pathKey(directory);
    summary.append(glyph("ri-folder-3-line"), node("span", "", label));
    branch.append(summary);
    const children = node("div", "file-browser__children");
    branch.append(children);
    branch.open = open;
    summary.addEventListener("click", () => { void openDirectory(directory); });
    let loaded = false;
    branch.addEventListener("toggle", async () => {
      if (!branch.open || loaded) return;
      loaded = true;
      try {
        const folders = (await list(directory)).filter(item => item.directory);
        folders.sort((a, b) => collator.compare(a.name, b.name));
        const branches = document.createDocumentFragment();
        for (const folder of folders) branches.append(makeTreeItem(folder.name, [...directory, folder.name]));
        children.replaceChildren(branches);
        highlightDirectory();
      } catch {
        loaded = false;
        children.replaceChildren(node("p", "file-browser__message", "无法展开目录"));
      }
    });
    return branch;
  }

  function highlightDirectory() {
    for (const summary of tree.querySelectorAll("summary")) {
      const directory = JSON.parse(summary.dataset.folder);
      const contains = directory.length <= path.length && directory.every((segment, index) => segment === path[index]);
      if (contains && directory.length < path.length) summary.parentElement.open = true;
      if (contains && directory.length === path.length) summary.setAttribute("aria-current", "location");
      else summary.removeAttribute("aria-current");
    }
  }

  function drawCrumbs() {
    const labels = [project.name, ...path];
    crumbs.replaceChildren(...labels.map((label, index) => {
      const button = node("button", "file-browser__crumb", label);
      button.type = "button";
      button.title = index === 0 ? project.localPath : label;
      if (index === path.length) button.setAttribute("aria-current", "location");
      button.addEventListener("click", () => { void openDirectory(path.slice(0, index)); });
      return button;
    }));
  }

  function renderEntryRow(entry) {
    const item = node("button", "file-browser__entry");
    item.type = "button";
    item.title = entry.name;
    item.dataset.entry = entry.name;
    item.dataset.directory = String(entry.directory);
    const name = node("span", "file-browser__filename");
    name.append(glyph(entry.directory ? "ri-folder-3-fill" : "ri-file-line"), node("span", "", entry.name));
    if (entry.gitStatus) {
      const info = gitFileKind(entry.gitStatus);
      const tag = node("span", `file-browser__git-status gs-kind gs-kind--${info.kind}`, info.label);
      tag.title = info.label === entry.gitStatus
        ? `Git 状态：${info.label}`
        : `Git 状态：${info.label}（${entry.gitStatus}）`;
      if (entryAction && !entry.directory) {
        tag.classList.add("file-browser__git-status--link");
        tag.dataset.gitLink = "1";
      }
      name.append(tag);
      item.title += ` · ${info.label}`;
    }
    item.append(name,
      node("span", "file-browser__column", entry.directory ? "文件夹" : extension(entry) || "文件"),
      node("span", "file-browser__column", fileSize(entry.size)),
      node("span", "file-browser__column", entry.modified == null ? "—" : dateFormat.format(entry.modified * 1000)));
    return item;
  }

  function createDetailsHeader() {
    const header = node("div", "file-browser__columns");
    header.append(...["名称", "类型", "大小", "修改时间"].map(label => node("span", "", label)));
    return header;
  }

  const batcher = createFileEntryBatcher({
    entriesEl: entries,
    batchSize,
    renderRow: renderEntryRow,
    createHeader: createDetailsHeader,
    onBatchChange({ rendered, total, hasMore }) {
      if (batchBar) {
        batchBar.hidden = !hasMore;
        if (hasMore && batchSummary) {
          batchSummary.textContent = `已显示 ${rendered.toLocaleString("zh-CN")} / ${total.toLocaleString("zh-CN")} 项`;
        }
      }
      actions?.update();
    },
  });

  // 事件委托处理 Git 状态角标点击，避免为每行注册闭包
  if (entryAction) {
    entries.addEventListener("click", (event) => {
      const link = event.target.closest?.("[data-git-link]");
      if (!link) return;
      const row = link.closest?.("[data-entry]");
      const entry = row ? listingByName.get(row.dataset.entry) : null;
      if (!entry || entry.directory) return;
      event.stopPropagation();
      entryAction(entry, path.slice());
    });
  }

  batchMore?.addEventListener("click", () => { batcher.appendNextBatch(); });
  batchAll?.addEventListener("click", () => { batcher.loadAll(); });

  const onPaneScroll = () => {
    if (!batcher.hasMore() || scrollRafId !== null) return;
    scrollRafId = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => {
        scrollRafId = null;
        if (!pane || !batcher.hasMore()) return;
        const remaining = pane.scrollHeight - pane.scrollTop - pane.clientHeight;
        if (remaining <= 320) batcher.appendNextBatch();
      })
      : null;
  };
  pane?.addEventListener("scroll", onPaneScroll, { passive: true });

  function drawEntries() {
    actions?.cancelEdit();
    const criterion = sort.value;
    const ordered = [...listing].sort((left, right) => {
      if (left.directory !== right.directory) return left.directory ? -1 : 1;
      let order = 0;
      if (criterion === "type") order = collator.compare(extension(left), extension(right));
      if (criterion === "size" || criterion === "modified") order = (left[criterion] ?? -1) - (right[criterion] ?? -1);
      return (ascending ? 1 : -1) * (order || collator.compare(left.name, right.name));
    });
    entries.dataset.view = view.value;
    batcher.reset(ordered, view.value);
  }

  async function openDirectory(directory) {
    actions?.cancelEdit();
    path = directory;
    const current = ++listRequest;
    previewRequest++;
    actions?.reset();
    listing = [];
    listingByName = new Map();
    drawCrumbs();
    highlightDirectory();
    batcher.clear();
    if (pane) pane.scrollTop = 0;
    listMessage.textContent = "正在读取目录…";
    showPreviewMessage("选择文件以预览。");
    try {
      const items = await list(directory);
      if (current !== listRequest || !page.isConnected) return;
      listing = items;
      listingByName = new Map(items.map((item) => [item.name, item]));
      listMessage.textContent = items.length ? "" : "此目录为空。";
      drawEntries();
    } catch (error) {
      if (current === listRequest && page.isConnected) listMessage.textContent = String(error);
    }
  }

  async function openPreview(name) {
    const current = ++previewRequest;
    const heading = node("h4", "", name);
    preview.replaceChildren(heading, node("p", "file-browser__message", "正在生成预览…"));
    try {
      const result = await invoke("preview_sync_project_file", { id: project.id, path: [...path, name] });
      if (current !== previewRequest || !page.isConnected) return;
      if (result.kind === "text") {
        const text = node("pre", "file-browser__text", result.content);
        text.tabIndex = 0;
        preview.replaceChildren(heading, text);
        if (result.truncated) preview.append(node("p", "file-browser__message", "仅显示文件开头的 256 KiB。"));
      } else if (result.kind === "image") {
        const image = node("img", "file-browser__image");
        image.alt = name;
        image.addEventListener("error", () => {
          if (current === previewRequest) preview.replaceChildren(heading, node("p", "file-browser__message", "无法显示这张图片。"));
        });
        image.src = `data:${result.mime};base64,${result.data}`;
        preview.replaceChildren(heading, image);
      } else {
        preview.replaceChildren(heading, node("p", "file-browser__message", result.message));
      }
    } catch (error) {
      if (current === previewRequest && page.isConnected) preview.replaceChildren(heading, node("p", "file-browser__message", String(error)));
    }
  }

  if (!invoke || !project) {
    find("refresh").disabled = true;
    explorer.disabled = true;
    listMessage.textContent = "请从桌面应用的项目卡片打开文件管理器。";
    return () => {
      stopResize();
      pane?.removeEventListener("scroll", onPaneScroll);
      if (scrollRafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollRafId);
    };
  }
  const stopProgress = watchProjectProgress(find("operation-progress"), project.id);
  function feedback(message, error = false) {
    const element = find("action-feedback");
    element.textContent = message;
    element.classList.toggle("is-error", error);
  }
  async function openInExplorer(target = path, { reveal = false } = {}) {
    feedback("");
    try {
      await invoke(reveal ? "reveal_sync_project_file" : "open_sync_project_directory", { id: project.id, path: target });
    } catch (error) {
      if (page.isConnected) feedback(String(error), true);
    }
  }
  explorer.addEventListener("click", () => { void openInExplorer(); });
  view.addEventListener("change", drawEntries);
  sort.addEventListener("change", drawEntries);
  direction.addEventListener("click", () => {
    ascending = !ascending;
    direction.querySelector("i").className = ascending ? "ri-sort-asc" : "ri-sort-desc";
    const labelEl = direction.querySelector("[data-direction-label]");
    if (labelEl) labelEl.textContent = ascending ? "升序" : "降序";
    drawEntries();
  });
  function refresh() {
    location.clear();
    resetTree();
    void openDirectory(path);
  }
  find("refresh").addEventListener("click", refresh);
  actions = bindFileActions({
    page,
    project,
    entries,
    pane,
    getPath: () => path,
    getEntries: () => batcher.getItems(),
    ensureEntryMounted(name) {
      const idx = batcher.getItems().findIndex((item) => item.name === name);
      if (idx >= 0) batcher.ensureIndexRendered(idx);
    },
    openDirectory,
    openInExplorer,
    openPreview,
    refresh,
    invoke,
    feedback,
    ...(entryAction ? { entryMenu(name) {
      const entry = listingByName.get(name);
      if (entry?.gitStatus && !entry.directory) {
        return [{ label: "查看 Git 改动", icon: "ri-git-commit-line", onClick: () => entryAction(entry, path.slice()) }];
      }
      return [];
    } } : {}),
  });
  function resetTree() {
    tree.replaceChildren(makeTreeItem(project.name, [], true));
  }
  resetTree();
  void openDirectory([]);
  return () => {
    stopResize();
    stopProgress();
    pane?.removeEventListener("scroll", onPaneScroll);
    if (scrollRafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(scrollRafId);
      scrollRafId = null;
    }
    actions.cleanup();
  };
}
