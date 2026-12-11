import { UiContextMenu, openDialog } from "my-tauri-ui-kit/global";
import { ipc } from "../core/ipc.js";
import { createFileSelectionState } from "./file-browser-batcher.js";

let clipboard;

function confirmRemoval(count, submit) {
  const { footerEl, close } = openDialog({
    title: "确认删除",
    size: "sm",
    body: `将永久删除选中的 ${count} 项本地文件或文件夹。`,
    footer: '<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-confirm variant="danger">永久删除</ui-button>',
  });
  footerEl.querySelector("[data-cancel]").addEventListener("click", close);
  footerEl.querySelector("[data-confirm]").addEventListener("click", () => { close(); void submit(); });
}

export function bindFileActions({
  page,
  project,
  entries,
  pane,
  getPath,
  getEntries,
  ensureEntryMounted,
  openDirectory,
  openInExplorer,
  openPreview,
  refresh,
  feedback,
  invoke,
  entryMenu,
}) {
  const rows = () => [...entries.querySelectorAll("[data-entry]")];
  const entryAt = (element) => element?.closest("[data-entry]");
  const resolveEntries = () => (typeof getEntries === "function"
    ? getEntries()
    : rows().map((row) => ({ name: row.dataset.entry, directory: row.dataset.directory === "true" })));
  const selection = createFileSelectionState({ getEntries: resolveEntries, getPath });
  const { names } = selection;
  const windows = /^Win/i.test(navigator.userAgentData?.platform ?? navigator.platform);
  const overlay = page.querySelector("[data-drop-hint]");
  const dragImage = page.querySelector("[data-drag-image]");
  const marquee = page.querySelector("[data-marquee]");
  let gesture;
  let suppressed = false;
  let menu;
  let busy = false;
  let dragging;
  let dropTarget;
  let external = false;
  let alive = true;
  let cancelName;
  const listeners = [];

  function update() {
    selection.syncMountedRows(rows(), page.querySelector("[data-selection-count]"));
  }

  function reset() { selection.reset(); update(); }
  function paths() { return selection.paths(); }

  function select(row, event) {
    const name = row.dataset.entry;
    selection.selectEntry(name, {
      shiftKey: Boolean(event.shiftKey),
      additive: Boolean(event.ctrlKey || event.metaKey),
    });
    update();
    if (names.size === 1 && names.has(name) && row.dataset.directory !== "true") void openPreview(name);
  }

  async function edit(command, refreshOnError = true) {
    if (busy) throw new Error("文件操作正在执行，请稍后再试。");
    busy = true;
    feedback("正在处理文件…");
    let saved = false;
    try {
      await invoke("edit_sync_project_files", { id: project.id, edit: command });
      saved = true;
      feedback("");
    } finally {
      busy = false;
      if (alive && (saved || refreshOnError)) refresh();
    }
  }

  const run = async command => {
    try { await edit(command); return true; }
    catch (error) { if (alive) feedback(String(error), true); return false; }
  };

  function putClipboard(copy) {
    if (!names.size) return;
    clipboard = { id: project.id, sources: paths(), copy };
    feedback(`${copy ? "已复制" : "已剪切"} ${names.size} 项，可到目标文件夹粘贴。`);
  }

  async function paste(directory = getPath()) {
    const stored = clipboard;
    if (stored?.id !== project.id) return;
    if (await run({ kind: "transfer", sources: stored.sources, directory, copy: stored.copy }) && !stored.copy && clipboard === stored) clipboard = undefined;
  }

  function editName(directory, row) {
    if (busy) return;
    cancelName?.();
    const editor = document.createElement("div");
    editor.className = "file-browser__entry file-browser__inline-editor";
    const initial = row?.dataset.entry ?? "新建文件夹";
    const file = row?.dataset.directory === "false";
    if (row) editor.append(...row.cloneNode(true).childNodes);
    else editor.innerHTML = '<span class="file-browser__filename"><i class="ri-folder-3-fill" aria-hidden="true"></i><span></span></span>';
    const input = document.createElement("input");
    input.type = "text";
    input.value = initial;
    input.setAttribute("aria-label", row ? "新名称" : "新建文件夹名称");
    editor.querySelector(".file-browser__filename > span").replaceWith(input);
    if (row) row.replaceWith(editor);
    else {
      entries.insertBefore(editor, entries.querySelector("[data-entry]"));
      page.querySelector("[data-list-message]").hidden = true;
    }
    let submitted = false;
    const finish = (restoreFocus = true) => {
      if (cancelName === finish) cancelName = undefined;
      if (row && editor.isConnected) {
        editor.replaceWith(row);
        if (restoreFocus) row.focus();
      } else {
        editor.remove();
        page.querySelector("[data-list-message]").hidden = false;
        if (restoreFocus) pane.focus();
      }
    };
    cancelName = finish;
    const submit = async () => {
      if (submitted || !editor.isConnected) return;
      const name = input.value.trim();
      if (!name || (row && name === initial)) { finish(false); return; }
      submitted = true;
      input.readOnly = true;
      try {
        await edit(row ? { kind: "rename", path: [...directory, initial], name } : { kind: "create", directory, name }, false);
      } catch (error) {
        feedback(String(error), true);
        submitted = false;
        input.readOnly = false;
        if (editor.isConnected) input.focus();
      }
    };
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.isComposing) return;
      if (event.key === "Enter") { event.preventDefault(); void submit(); }
      if (event.key === "Escape") { event.preventDefault(); finish(); }
    });
    input.addEventListener("blur", () => { if (cancelName === finish) void submit(); });
    input.focus();
    const extension = file ? initial.lastIndexOf(".") : -1;
    input.setSelectionRange(0, extension > 0 ? extension : initial.length);
  }

  function rename(row) {
    if (row) editName(getPath().slice(), row);
  }

  function remove() {
    const sources = paths();
    if (sources.length) confirmRemoval(sources.length, () => run({ kind: "delete", sources }));
  }

  function openMenu(event, useAnchor = false) {
    if (event.target.closest(".file-browser__inline-editor")) return;
    event.preventDefault();
    const row = entryAt(event.target);
    const directory = getPath().slice();
    const canPaste = clipboard?.id === project.id;
    if (row && !names.has(row.dataset.entry)) select(row, {});
    const items = row ? [
      ...(entryMenu?.(row.dataset.entry) ?? []),
      ...(row.dataset.directory === "true" ? [{ label: "打开", icon: "ri-folder-open-line", onClick: () => openDirectory([...directory, row.dataset.entry]) },
        { label: "粘贴到此文件夹", icon: "ri-clipboard-line", disabled: !canPaste, onClick: () => paste([...directory, row.dataset.entry]) }] : [{
        label: "在文件资源管理器中显示", icon: "ri-external-link-line",
        onClick: () => openInExplorer([...directory, row.dataset.entry], { reveal: true }),
      }]),
      { label: "复制", icon: "ri-file-copy-line", onClick: () => putClipboard(true) },
      { label: "剪切", icon: "ri-scissors-line", onClick: () => putClipboard(false) },
      { label: "重命名", icon: "ri-edit-line", disabled: names.size !== 1, onClick: () => rename(row) },
      { divider: true }, { label: "删除", icon: "ri-delete-bin-line", danger: true, onClick: remove },
    ] : [
      { label: "新建文件夹", icon: "ri-folder-add-line", onClick: () => editName(directory) },
      { label: "复制所选项", icon: "ri-file-copy-line", disabled: !names.size, onClick: () => putClipboard(true) },
      { label: "粘贴", icon: "ri-clipboard-line", disabled: !canPaste, onClick: () => paste(directory) },
      { divider: true }, { label: "全选", disabled: !resolveEntries().length, onClick: selectAll },
      { label: "刷新", icon: "ri-refresh-line", onClick: refresh },
      { label: "在文件资源管理器中打开", icon: "ri-external-link-line", onClick: () => openInExplorer(directory) },
    ];
    const anchor = row ?? pane;
    menu = UiContextMenu.open({
      ...(useAnchor ? { anchor, placement: "auto" } : { x: event.clientX, y: event.clientY }),
      keyboardNavigation: true, items, onClose: () => { menu = undefined; if (useAnchor && anchor.isConnected) anchor.focus(); },
    });
  }
  pane.addEventListener("contextmenu", event => openMenu(event));

  function selectAll() { selection.selectAll(); update(); }
  function renameSelected() {
    const selectedName = selection.singleName;
    if (!selectedName) return;
    let targetRow = rows().find((row) => row.dataset.entry === selectedName);
    if (!targetRow && typeof ensureEntryMounted === "function") {
      ensureEntryMounted(selectedName);
      targetRow = rows().find((row) => row.dataset.entry === selectedName);
    }
    if (targetRow) {
      targetRow.scrollIntoView?.({ block: "nearest" });
      rename(targetRow);
    }
  }
  pane.tabIndex = 0;
  pane.addEventListener("keydown", (event) => {
    const key = event.key.toLowerCase();
    if (key === "contextmenu" || (event.shiftKey && key === "f10")) { openMenu(event, true); return; }
    const shortcuts = { a: selectAll, c: () => putClipboard(true), x: () => putClipboard(false), v: () => paste() };
    if ((event.ctrlKey || event.metaKey) && shortcuts[key]) { event.preventDefault(); shortcuts[key](); }
    else if (key === "delete") { event.preventDefault(); remove(); }
    else if (key === "f2" && names.size === 1) { event.preventDefault(); renameSelected(); }
    else if (key === "escape") reset();
    else if ((key === "enter" || key === " ") && entryAt(event.target)?.dataset.directory === "true") {
      event.preventDefault();
      void openDirectory([...getPath(), entryAt(event.target).dataset.entry]);
    }
  });
  pane.addEventListener("click", (event) => {
    if (suppressed || event.target.closest(".file-browser__inline-editor")) return;
    const row = entryAt(event.target);
    if (row) select(row, event);
    else if (!event.ctrlKey && !event.metaKey && !event.shiftKey) reset();
  });
  pane.addEventListener("dblclick", (event) => {
    const row = entryAt(event.target);
    if (row?.dataset.directory === "true") void openDirectory([...getPath(), row.dataset.entry]);
  });

  function markDrop(element) {
    dropTarget?.classList.remove("is-drop-target");
    dropTarget = element;
    dropTarget?.classList.add("is-drop-target");
  }

  function destination(target) {
    if (!target || !page.contains(target)) return null;
    const branch = target.closest("summary[data-folder]");
    if (branch) return { path: JSON.parse(branch.dataset.folder), element: branch };
    if (!pane.contains(target)) return null;
    const row = entryAt(target);
    if (row?.dataset.directory === "true") return { path: [...getPath(), row.dataset.entry], element: row };
    return { path: getPath().slice(), element: pane };
  }

  function endDrop() { overlay.hidden = true; dragImage.hidden = true; markDrop(null); external = false; }

  function hint(target, text) {
    markDrop(target?.element);
    overlay.hidden = !target;
    if (target) overlay.textContent = text;
  }

  pane.addEventListener("pointerdown", event => {
    if (event.button !== 0 || busy || event.target.closest(".file-browser__inline-editor")) return;
    const row = entryAt(event.target);
    gesture = { x: event.clientX, y: event.clientY, row, active: false, initial: event.ctrlKey || event.metaKey || event.shiftKey ? [...names] : [] };
    if (!row) pane.focus({ preventScroll: true });
    (row ?? pane).setPointerCapture(event.pointerId);
  });

  const targetAt = (x, y) => destination(document.elementFromPoint(x, y));
  const canCopy = event => event.ctrlKey || event.metaKey;

  function internalHint(event) {
    const target = targetAt(event.clientX, event.clientY);
    const action = canCopy(event) ? "复制到" : "移动到";
    hint(target, target ? `松开鼠标${action}「${target.path.at(-1) ?? project.name}」` : "");
  }

  pane.addEventListener("pointermove", event => {
    if (!gesture || !event.buttons) return;
    const { x, y, row } = gesture;
    if (!gesture.active && Math.hypot(event.clientX - x, event.clientY - y) < 6) return;
    gesture.active = true;
    if (row) {
      if (gesture.cancelled) return;
      if (!gesture.sources) {
        if (!names.has(row.dataset.entry)) select(row, {});
        gesture.sources = paths();
        dragImage.querySelector("i").className = row.dataset.directory === "true" ? "ri-folder-3-fill" : "ri-file-line";
        dragImage.querySelector("span").textContent = row.dataset.entry;
        const count = dragImage.querySelector("b");
        count.textContent = String(gesture.sources.length);
        count.hidden = gesture.sources.length < 2;
      }
      const outside = event.clientX < 0 || event.clientY < 0 || event.clientX >= innerWidth || event.clientY >= innerHeight;
      if (windows && outside) startNativeDrag(event.pointerId);
      else {
        gesture.position = event;
        dragImage.hidden = outside;
        if (!outside) {
          const bounds = dragImage.getBoundingClientRect();
          const left = event.clientX + 15 + bounds.width > innerWidth ? Math.max(0, event.clientX - bounds.width - 12) : event.clientX + 15;
          const top = Math.min(event.clientY + 13, innerHeight - bounds.height);
          dragImage.style.transform = `translate(${left}px, ${top}px)`;
        }
        internalHint(event);
      }
      return;
    }
    const left = Math.min(x, event.clientX), top = Math.min(y, event.clientY);
    const right = Math.max(x, event.clientX), bottom = Math.max(y, event.clientY);
    Object.assign(marquee.style, { left: `${left}px`, top: `${top}px`, width: `${right - left}px`, height: `${bottom - top}px` });
    marquee.hidden = false;
    names.clear();
    gesture.initial.forEach(name => names.add(name));
    for (const item of rows()) {
      const bounds = item.getBoundingClientRect();
      if (bounds.left < right && bounds.right > left && bounds.top < bottom && bounds.bottom > top) names.add(item.dataset.entry);
    }
    update();
  });

  function startNativeDrag(pointerId) {
    if (!gesture?.sources || dragging) return;
    const { row, sources } = gesture;
    gesture = undefined;
    endDrop();
    if (row.hasPointerCapture(pointerId)) row.releasePointerCapture(pointerId);
    const payload = { sources };
    dragging = payload;
    suppressed = true;
    payload.done = invoke("drag_sync_project_files", { id: project.id, paths: sources }).catch(error => feedback(String(error), true));
    void payload.done.finally(() => {
      // Let the incoming Tauri drop event observe this drag's source selection.
      setTimeout(() => {
        if (dragging === payload) { dragging = undefined; endDrop(); if (alive) refresh(); }
        suppressed = false;
      }, 120);
    });
  }

  function endGesture(event) {
    const sources = gesture?.active && !gesture.cancelled ? gesture.sources : null;
    if (gesture?.active) {
      suppressed = true;
      setTimeout(() => { suppressed = false; }, 0);
    }
    gesture = undefined;
    marquee.hidden = true;
    if (!dragging && !external) endDrop();
    if (sources && event.type === "pointerup") {
      const target = targetAt(event.clientX, event.clientY);
      if (target) void run({ kind: "transfer", sources, directory: target.path, copy: canCopy(event) });
    }
  }
  pane.addEventListener("pointerup", endGesture);
  pane.addEventListener("pointercancel", endGesture);
  const keys = new AbortController();
  function dragKey(event) {
    if (!gesture?.sources || gesture.cancelled) return;
    if (event.key === "Escape") {
      gesture.cancelled = true;
      endDrop();
      event.preventDefault();
      event.stopPropagation();
    } else if (gesture.position) {
      const { clientX, clientY } = gesture.position;
      internalHint({ clientX, clientY, ctrlKey: event.ctrlKey, metaKey: event.metaKey });
    }
  }
  for (const type of ["keydown", "keyup"]) document.addEventListener(type, dragKey, { capture: true, signal: keys.signal });

  let dropMode = "auto";
  let dragSources = [];
  let lastModifierRequest = 0;
  let modifierRequest = false;
  const nativeTarget = (position) => destination(document.elementFromPoint(position.x / devicePixelRatio, position.y / devicePixelRatio));
  const volumeLabel = value => value.replaceAll("/", "\\").replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "").match(/^(?:[a-z]:|\\\\[^\\]+\\[^\\]+)/i)?.[0].toLowerCase();
  function nativeHint(position, sample = true) {
    const target = nativeTarget(position);
    const volume = volumeLabel(project.localPath);
    const knownVolumes = windows && volume && dragSources.length && dragSources.every(source => volumeLabel(source));
    const expected = dropMode !== "auto" ? dropMode : dragging ? "move" : knownVolumes ?
      (dragSources.every(source => volumeLabel(source) === volume) ? "move" : "copy") : "auto";
    const action = expected === "copy" ? "复制到" : expected === "move" ? "移动到" : "导入到";
    hint(target, target ? `松开鼠标${action}「${target.path.at(-1) ?? project.name}」` : "");
    const now = performance.now();
    if (!sample || !target || modifierRequest || now - lastModifierRequest < 65) return;
    lastModifierRequest = now;
    modifierRequest = true;
    const sources = dragSources;
    void invoke("project_file_drop_modifier").then(mode => {
      if (external && dragSources === sources) { dropMode = mode; nativeHint(position, false); }
    }).catch(() => {}).finally(() => { modifierRequest = false; });
  }
  function listen(name, handler) {
    if (!ipc.isDesktop()) return;
    void ipc.listen(name, ({ payload }) => { if (alive) handler(payload); }).then(stop => alive ? listeners.push(stop) : stop()).catch(error => console.error(error));
  }
  listen("tauri://drag-enter", ({ position, paths }) => { external = true; dragSources = paths; dropMode = "auto"; lastModifierRequest = -Infinity; nativeHint(position); });
  listen("tauri://drag-over", ({ position }) => { if (external) nativeHint(position); });
  listen("tauri://drag-leave", endDrop);
  listen("tauri://drag-drop", async ({ position, paths: dropped }) => {
    const target = nativeTarget(position);
    const source = dragging;
    const mode = dropMode;
    endDrop();
    if (!target || !dropped.length) return;
    if (source?.done) {
      dragging = undefined;
      await source.done;
      if (alive) void run({ kind: "transfer", sources: source.sources, directory: target.path, copy: mode === "copy" });
    } else {
      void run({ kind: "import", paths: dropped, directory: target.path, mode });
    }
  });

  return { reset, update, cancelEdit() { cancelName?.(false); }, cleanup() { alive = false; cancelName?.(false); keys.abort(); listeners.forEach(stop => stop()); if (menu && UiContextMenu.current === menu) UiContextMenu.close(); } };
}
