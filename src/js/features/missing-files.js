import { UiContextMenu } from "my-tauri-ui-kit";
import { openModal } from "../components/modal.js";
import { watchProjectProgress } from "./sync-progress.js";

const PAGE_SIZE = 40;

function textElement(tag, text, className = "") {
  const element = document.createElement(tag);
  element.textContent = text;
  if (className) element.className = className;
  return element;
}

function createPager(changePage) {
  const element = document.createElement("div");
  element.className = "missing-files__pager";
  element.innerHTML = `
    <span class="missing-files__range" aria-live="polite"></span>
    <div class="missing-files__page-buttons">
      <ui-button size="sm" variant="ghost" data-previous>上一页</ui-button>
      <ui-button size="sm" variant="ghost" data-next>下一页</ui-button>
    </div>`;
  const previous = element.querySelector("[data-previous]");
  const next = element.querySelector("[data-next]");
  previous.addEventListener("click", () => changePage(-1));
  next.addEventListener("click", () => changePage(1));
  return {
    element,
    update(page, total, disabled = false) {
      const last = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
      const start = total ? page * PAGE_SIZE + 1 : 0;
      const end = Math.min((page + 1) * PAGE_SIZE, total);
      element.querySelector(".missing-files__range").textContent = `${start}–${end} / ${total} 个文件`;
      element.querySelector(".missing-files__page-buttons").hidden = last === 0;
      previous.disabled = disabled || page === 0;
      next.disabled = disabled || page === last;
    },
  };
}

function confirmDelete(files, endpoint, confirm) {
  const body = document.createElement("div");
  body.className = "missing-files";
  const list = document.createElement("ul");
  list.className = "missing-files__confirm-list";
  let page = 0;
  const pager = createPager((step) => { page += step; render(); });
  function render() {
    const start = page * PAGE_SIZE;
    list.replaceChildren(...files.slice(start, start + PAGE_SIZE).map(({ path }) => textElement("li", path)));
    list.scrollTop = 0;
    pager.update(page, files.length);
  }
  body.append(
    textElement("p", `将从远端移除 ${files.length} 个文件。`),
    textElement("p", endpoint, "missing-files__endpoint"),
    list, pager.element,
    textElement("p", "文件将移入远端的 .gogosync/trash，保留期内可从那里找回。"),
  );
  render();
  openModal({
    title: "确认删除远端文件",
    body,
    size: "sm",
    footer: `
      <ui-button data-cancel variant="secondary">返回</ui-button>
      <ui-button data-confirm variant="danger">确认删除 ${files.length} 个文件</ui-button>`,
    onOpen({ footerEl, close }) {
      const cancel = footerEl.querySelector("[data-cancel]");
      cancel.addEventListener("click", close);
      footerEl.querySelector("[data-confirm]").addEventListener("click", () => {
        close();
        confirm();
      });
      queueMicrotask(() => cancel.focus());
    },
  });
}

export function openMissingFiles(project, report, resolve, onComplete) {
  const body = document.createElement("div");
  body.className = "missing-files missing-files--workspace";
  const list = document.createElement("ul");
  list.className = "missing-files__choices";
  list.setAttribute("aria-label", "本地缺失文件");
  const controls = document.createElement("div");
  controls.className = "missing-files__controls";
  controls.innerHTML = `
    <div class="missing-files__filters">
      <ui-input type="search" placeholder="搜索文件名或相对路径" data-search></ui-input>
      <ui-select data-filter>
        <option value="all">全部文件</option>
        <option value="selected">已选文件</option>
        <option value="deletable">可删除</option>
        <option value="download-only">仅可下载</option>
      </ui-select>
    </div>
    <div class="missing-files__selection">
      <span role="status" data-count></span>
      <div class="missing-files__selection-buttons">
        <ui-button size="sm" variant="ghost" data-select-all>全选筛选结果</ui-button>
        <ui-button size="sm" variant="ghost" data-clear>清空选择</ui-button>
      </div>
    </div>`;
  const status = textElement("p", "", "missing-files__status");
  status.setAttribute("role", "status");
  const progress = textElement("div", "", "sync-file-progress");
  progress.hidden = true;
  const failures = document.createElement("ul");
  failures.className = "missing-files__failures";
  const endpoint = textElement("p", report.endpoint, "missing-files__endpoint");
  endpoint.title = report.endpoint;
  const empty = textElement("p", "", "missing-files__empty");
  const pending = new Map(report.localMissing.map((file) => {
    const separator = file.path.lastIndexOf("/");
    return [file.path, {
      file,
      name: file.path.slice(separator + 1),
      directory: separator < 0 ? "" : file.path.slice(0, separator),
      searchKey: file.path.toLocaleLowerCase(),
    }];
  }));
  const selected = new Set();
  let filtered = [];
  let page = 0;
  let running = false;
  let renderRows;
  let closeFilterOnEscape;
  let stopProgress;
  const pager = createPager((step) => { page += step; renderRows(); });
  body.append(endpoint, progress, controls, list, empty, pager.element, status, failures);
  openModal({
    title: `处理本地缺失文件 · ${project.name}`,
    body,
    size: "md",
    footer: `
      <ui-button data-later variant="ghost">关闭</ui-button>
      <ui-button data-restore variant="primary"><span data-label>下载回本地</span></ui-button>
      <ui-button data-delete variant="danger"><span data-label>删除远端文件</span></ui-button>`,
    onClose() {
      window.removeEventListener("keydown", closeFilterOnEscape, true);
      stopProgress?.();
    },
    onOpen({ footerEl, root, close }) {
      stopProgress = watchProjectProgress(progress, project.id);
      const search = controls.querySelector("[data-search]");
      const filter = controls.querySelector("[data-filter]");
      const selectAll = controls.querySelector("[data-select-all]");
      const clear = controls.querySelector("[data-clear]");
      const summary = controls.querySelector("[data-count]");
      const restore = footerEl.querySelector("[data-restore]");
      const remove = footerEl.querySelector("[data-delete]");
      search.querySelector("input").setAttribute("aria-label", "搜索文件名或相对路径");
      const filterButton = filter.querySelector("button");
      filterButton.setAttribute("aria-label", "按处理状态筛选");
      closeFilterOnEscape = (event) => {
        if (event.key !== "Escape" || !filter.hasAttribute("open")) return;
        event.preventDefault();
        event.stopPropagation();
        UiContextMenu.close();
        filterButton.focus();
      };
      window.addEventListener("keydown", closeFilterOnEscape, true);

      const selection = () => [...selected].map((path) => pending.get(path).file);
      function updateButtons() {
        const deletableCount = selection().filter(({ canDelete }) => canDelete).length;
        restore.disabled = running || selected.size === 0;
        remove.disabled = running || deletableCount === 0;
        restore.querySelector("[data-label]").textContent = selected.size ? `下载 ${selected.size} 个文件` : "下载回本地";
        remove.querySelector("[data-label]").textContent = deletableCount ? `删除 ${deletableCount} 个远端文件` : "删除远端文件";
        summary.textContent = `待处理 ${pending.size} 个 · 已选 ${selected.size} 个`
          + (deletableCount < selected.size ? ` · 其中 ${selected.size - deletableCount} 个仅可下载` : "");
        selectAll.disabled = running || filtered.every(({ file }) => selected.has(file.path));
        clear.disabled = running || selected.size === 0;
      }

      function refresh(resetPage = false) {
        const term = search.value.trim().toLocaleLowerCase();
        const option = filter.value;
        filtered = [...pending.values()].filter(({ file, searchKey }) => {
          if (!searchKey.includes(term)) return false;
          return (option !== "selected" || selected.has(file.path))
            && (option !== "deletable" || file.canDelete)
            && (option !== "download-only" || !file.canDelete);
        });
        page = resetPage ? 0 : Math.min(page, Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1));
        renderRows();
      }

      renderRows = () => {
        const start = page * PAGE_SIZE;
        list.replaceChildren(...filtered.slice(start, start + PAGE_SIZE).map(({ file, name, directory }) => {
          const row = document.createElement("li");
          const checkbox = document.createElement("ui-checkbox");
          checkbox.setAttribute("label", name);
          checkbox.setAttribute("title", file.path);
          checkbox.toggleAttribute("checked", selected.has(file.path));
          checkbox.toggleAttribute("disabled", running);
          row.classList.toggle("is-selected", selected.has(file.path));
          const info = document.createElement("div");
          info.className = "missing-files__file";
          info.append(checkbox);
          if (directory) {
            const location = textElement("span", directory, "missing-files__directory");
            location.title = file.path;
            info.append(location);
          }
          row.append(info);
          if (!file.canDelete) {
            const note = textElement("span", "仅可下载", "missing-files__note");
            note.title = "远端文件已变更，或当前入口无法安全删除";
            row.append(note);
          }
          checkbox.addEventListener("change", (event) => {
            if (event.target !== checkbox) return;
            if (checkbox.checked) selected.add(file.path);
            else selected.delete(file.path);
            row.classList.toggle("is-selected", checkbox.checked);
            if (filter.value === "selected" && !checkbox.checked) {
              refresh();
              (list.querySelector("ui-checkbox") ?? search).focus();
            } else updateButtons();
          });
          row.addEventListener("click", (event) => {
            if (!event.target.closest("ui-checkbox") && !running) checkbox.querySelector("input").click();
          });
          return row;
        }));
        list.hidden = filtered.length === 0;
        list.scrollTop = 0;
        empty.hidden = filtered.length > 0;
        empty.textContent = pending.size ? "没有符合当前条件的文件。" : "缺失文件已处理完毕。";
        pager.update(page, filtered.length, running);
        updateButtons();
      };

      async function apply(action, files) {
        if (running || !files.length) return;
        running = true;
        search.disabled = true;
        filter.disabled = true;
        renderRows();
        failures.replaceChildren();
        status.textContent = "正在重新核对并处理选中的文件…";
        try {
          const result = await resolve(action, files);
          if (!root.isConnected) return;
          for (const { path } of result.items) {
            selected.delete(path);
            pending.delete(path);
          }
          const changed = action === "delete" ? `已从远端移除 ${result.deleted || 0} 个文件。` : `已下载 ${result.downloaded} 个文件。`;
          const detail = [changed, result.trashPath && `回收位置 ${result.trashPath}`, result.indexWarning].filter(Boolean).join(" ");
          if (pending.size === 0 && !result.resolutionErrors?.length) {
            close();
            onComplete?.(detail, Boolean(result.indexWarning));
            return;
          }
          status.textContent = detail;
          for (const { path, error } of result.resolutionErrors ?? []) {
            failures.append(textElement("li", `${path} · ${error}`));
          }
        } catch (error) {
          if (root.isConnected) status.textContent = String(error);
        } finally {
          running = false;
          if (root.isConnected) {
            search.disabled = false;
            filter.disabled = false;
            refresh();
          }
        }
      }
      search.addEventListener("input", () => refresh(true));
      filter.addEventListener("change", () => refresh(true));
      selectAll.addEventListener("click", () => {
        for (const { file } of filtered) selected.add(file.path);
        renderRows();
      });
      clear.addEventListener("click", () => { selected.clear(); refresh(); });
      footerEl.querySelector("[data-later]").addEventListener("click", close);
      restore.addEventListener("click", () => { if (!restore.disabled) apply("restore", selection()); });
      remove.addEventListener("click", () => {
        if (remove.disabled) return;
        const files = selection().filter(({ canDelete }) => canDelete);
        confirmDelete(files, report.endpoint, () => apply("delete", files));
      });
      refresh();
    },
  });
}
