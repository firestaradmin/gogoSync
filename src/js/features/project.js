import { UiContextMenu, UiToast } from "my-tauri-ui-kit";
import { guardNavigation, navigate } from "../core/router.js";
import { openModal } from "../components/modal.js";
import { editProjectIgnore } from "./project-files.js";
import { openProjectIconPicker, paintProjectIcon, savedProjectIcon } from "./project-icons.js";
import localIcon from "../../assets/icons/protocol-local.png";
import smbIcon from "../../assets/icons/protocol-smb.png";
import webdavIcon from "../../assets/icons/protocol-webdav.png";

const protocolIcons = new Map([
  ["local", localIcon],
  ["smb", smbIcon],
  ["webdav", webdavIcon],
]);

const names = ["name", "localPath", "intervalMinutes"];
const defaultSyncInterval = 10;
const invoke = (command, args) => window.__TAURI__.core.invoke(command, args);
const refreshModes = [
  { value: "off", label: "不参与", description: "跳过项目同步设置中配置的自动刷新，仍可手动刷新。" },
  { value: "light", label: "参与", description: "按项目同步设置自动检查目录、文件属性和共享索引。" },
];

function backButton(id) {
  return `<ui-button id="${id}" data-back-to-projects variant="ghost"><i slot="icon" class="ri-arrow-left-line" aria-hidden="true"></i>返回项目列表</ui-button>`;
}

export function headerActions() {
  return backButton("back-to-projects-header");
}

export function render({ project, importExisting } = {}) {
  return `
    <form class="sync-project-form" autocomplete="off" novalidate>
      <div class="sync-project-form__scroll">
        <div class="sync-project-form__fields">
          ${importExisting ? '<p class="sync-project-form__intro">选择本地目录并填写已有远端项目的入口。保存时会验证远端项目标识。</p>' : ""}
          <div class="sync-project-form__project-name">
            <ui-button class="sync-project-form__icon-button" variant="ghost" title="设置项目图标"><span class="project-icon sync-project-form__icon" aria-hidden="true"></span></ui-button>
            <label>项目名称<ui-input name="name" placeholder="例如 工作资料"></ui-input></label>
          </div>
          <div class="sync-project-form__local-folder">
            <label>本地目录<ui-input name="localPath" placeholder="选择此电脑上的目录"></ui-input></label>
            <div class="sync-project-form__folder-actions">
              <ui-button id="pick-sync-folder" variant="secondary">浏览</ui-button>
              <ui-button id="open-local-sync-folder" variant="secondary" disabled><i slot="icon" class="ri-folder-open-line" aria-hidden="true"></i>打开文件夹</ui-button>
            </div>
            <p id="local-sync-folder-feedback" class="sync-project-form__status" role="status" hidden></p>
          </div>
          <section class="project-tags" aria-labelledby="project-tags-title">
            <h3 id="project-tags-title">项目标签</h3>
            <div class="project-tags__choices">
              <div id="project-tags" role="group" aria-label="可选标签"></div>
              <ui-button id="new-project-tag" variant="ghost" size="sm"><i slot="icon" class="ri-add-line" aria-hidden="true"></i>新建标签</ui-button>
            </div>
            <div id="project-tag-editor" hidden>
              <div class="project-tags__entry">
                <label class="project-tags__label">标签名称<ui-input id="project-tag-name" placeholder="例如 工作"></ui-input></label>
                <ui-button id="confirm-project-tag" variant="secondary">添加</ui-button>
                <ui-button id="cancel-project-tag" variant="ghost">取消</ui-button>
              </div>
            </div>
            <p id="project-tag-feedback" class="sync-project-form__status is-error" role="status" hidden></p>
          </section>
          <ui-panel class="sync-project-form__ignore" heading="忽略规则" desc="项目根目录的 .ggsignore 会随项目同步。匹配的文件和目录会被跳过。">
            ${project ? `<ui-button id="edit-project-ignore" variant="secondary"><i slot="icon" class="ri-file-settings-line" aria-hidden="true"></i>编辑忽略规则</ui-button>` : "<small>保存项目后即可编辑忽略规则。</small>"}
          </ui-panel>
          <div class="sync-project-form__automation">
            <section aria-labelledby="project-refresh-title">
              <div class="sync-project-form__automation-copy">
                <h3 id="project-refresh-title">自动刷新同步状态</h3>
                <p id="project-refresh-description" aria-live="polite"></p>
              </div>
              <ui-segmented-control id="project-refresh-mode" aria-label="自动刷新同步状态"></ui-segmented-control>
            </section>
            <section aria-labelledby="project-auto-sync-title">
              <div class="sync-project-form__automation-copy">
                <h3 id="project-auto-sync-title">自动同步</h3>
                <p>按设定的间隔同步本地与远端文件。</p>
              </div>
              <div class="sync-project-form__schedule">
                <label for="project-sync-interval">间隔（分钟）</label>
                <ui-stepper name="intervalMinutes" min="1" max="1440" step="10" value="${defaultSyncInterval}" disabled></ui-stepper>
                <ui-switch id="project-auto-sync"></ui-switch>
              </div>
            </section>
          </div>
          <section class="project-endpoints" aria-labelledby="project-endpoints-title">
            <header class="project-endpoints__header">
              <div>
                <h3 id="project-endpoints-title">远端路径</h3>
                <p>所有路径应指向同一目录。自动同步按列表顺序尝试。</p>
              </div>
              <ui-button id="add-project-endpoint" variant="secondary"><i slot="icon" class="ri-add-line" aria-hidden="true"></i>添加远端路径</ui-button>
            </header>
            <ol class="project-endpoints__list" role="list"></ol>
            <template id="project-endpoint-template">
              <li class="project-endpoint">
                <ui-panel>
                  <div class="project-endpoint__body">
                    <img class="project-endpoint__icon" width="48" height="48" alt="" hidden>
                    <div class="project-endpoint__header">
                      <label class="project-endpoint__name">名称<ui-input data-endpoint="name" placeholder="例如 家中 NAS"></ui-input></label>
                      <div class="project-endpoint__order">
                        <ui-button variant="ghost" size="sm" data-move="up"><i slot="icon" class="ri-arrow-up-line" aria-hidden="true"></i>上移</ui-button>
                        <ui-button variant="ghost" size="sm" data-move="down"><i slot="icon" class="ri-arrow-down-line" aria-hidden="true"></i>下移</ui-button>
                        <ui-button variant="ghost" size="sm" data-remove>移除</ui-button>
                      </div>
                    </div>
                    <div class="sync-project-form__with-button">
                      <label><span data-address-label></span><ui-input data-endpoint="address"></ui-input></label>
                      <ui-button variant="secondary" data-test-endpoint>测试连接</ui-button>
                    </div>
                    <div class="sync-project-form__row" data-webdav hidden>
                      <label>WebDAV 用户名<ui-input data-endpoint="username"></ui-input></label>
                      <label>WebDAV 密码<ui-input data-endpoint="password" type="password"></ui-input></label>
                    </div>
                    <p class="sync-project-form__status" role="status" hidden></p>
                  </div>
                </ui-panel>
              </li>
            </template>
          </section>
        </div>
      </div>
      <footer class="sync-project-form__toolbar">
        ${backButton("back-to-projects")}
        <p class="sync-project-form__status" role="status" hidden></p>
        <button type="submit" hidden></button>
        <ui-button id="save-sync-project" variant="primary">${importExisting ? "导入项目" : "保存项目"}</ui-button>
      </footer>
    </form>`;
}

function showStatus(status, text, error = false) {
  status.textContent = text;
  status.hidden = !text;
  status.classList.toggle("is-error", error);
}

function endpointField(row, name) {
  return row.querySelector(`[data-endpoint="${name}"]`);
}

function readEndpoint(row) {
  const { kind } = row.dataset;
  return {
    id: row.dataset.endpointId || null,
    name: endpointField(row, "name").value.trim(),
    kind,
    address: endpointField(row, "address").value,
    username: kind === "webdav" ? endpointField(row, "username").value : "",
    password: kind === "webdav" ? endpointField(row, "password").value || null : null,
  };
}

function bindProjectTags(form, initial = []) {
  const list = form.querySelector("#project-tags");
  const create = form.querySelector("#new-project-tag");
  const editor = form.querySelector("#project-tag-editor");
  const field = form.querySelector("#project-tag-name");
  const feedback = form.querySelector("#project-tag-feedback");
  const selected = new Map(initial.map((label) => [label.toLowerCase(), label]));
  const buttons = new Map();

  function setSelected(key, label, checked) {
    if (checked && !selected.has(key) && selected.size === 20) {
      showStatus(feedback, "每个项目最多支持 20 个标签。", true);
      return false;
    }
    if (checked) selected.set(key, label);
    else selected.delete(key);
    buttons.get(key).setAttribute("aria-pressed", String(checked));
    showStatus(feedback, "");
    return true;
  }

  function addChoice(label) {
    const key = label.toLowerCase();
    if (buttons.has(key)) return buttons.get(key);
    const control = document.createElement("ui-button");
    control.setAttribute("variant", "secondary");
    control.setAttribute("size", "sm");
    control.textContent = label;
    list.append(control);
    const button = control.querySelector("button");
    button.setAttribute("aria-pressed", String(selected.has(key)));
    buttons.set(key, button);
    control.addEventListener("click", () => setSelected(key, label, !selected.has(key)));
    return button;
  }

  function toggleEditor(open) {
    editor.hidden = !open;
    create.querySelector("button").setAttribute("aria-expanded", String(open));
    if (open) field.focus();
    else { field.value = ""; showStatus(feedback, ""); create.focus(); }
  }

  function addTag() {
    const label = field.value.trim();
    if (!label || [...label].length > 32) {
      showStatus(feedback, "请输入 1 到 32 个字符的标签名称。", true);
      field.focus();
      return;
    }
    const key = label.toLowerCase();
    if (selected.size === 20 && !selected.has(key)) {
      showStatus(feedback, "每个项目最多支持 20 个标签。", true);
      return;
    }
    const button = addChoice(label);
    if (setSelected(key, selected.get(key) ?? button.textContent.trim(), true)) toggleEditor(false);
  }

  create.querySelector("button").setAttribute("aria-controls", editor.id);
  create.querySelector("button").setAttribute("aria-expanded", "false");
  create.addEventListener("click", () => toggleEditor(editor.hidden));
  form.querySelector("#confirm-project-tag").addEventListener("click", addTag);
  form.querySelector("#cancel-project-tag").addEventListener("click", () => toggleEditor(false));
  field.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    addTag();
  });
  initial.forEach(addChoice);
  if (window.__TAURI__?.core) {
    invoke("list_sync_tags").then((tags) => {
      if (form.isConnected) tags.forEach(({ name }) => addChoice(name));
    }).catch((error) => console.error("[project] 无法读取已有标签", error));
  }
  return () => [...selected.values()];
}

export function bindEvents({ project, importExisting = false, from = "home" } = {}) {
  const form = document.querySelector(".sync-project-form");
  const iconButton = form.querySelector(".sync-project-form__icon-button");
  const icon = iconButton.querySelector(".project-icon");
  iconButton.querySelector("button").setAttribute("aria-label", "设置项目图标");
  let iconChoice;
  let closePicker;
  const originalIcon = savedProjectIcon(project);
  paintProjectIcon(icon, originalIcon, project?.id);
  iconButton.addEventListener("click", () => {
    if (closePicker) return;
    closePicker = openProjectIconPicker(iconChoice ?? originalIcon, (choice) => {
      iconChoice = choice;
      paintProjectIcon(icon, choice);
    }, () => { closePicker = undefined; });
  });
  document.querySelector(".titlebar-page-title")?.focus();

  const selectedTags = bindProjectTags(form, project?.tags);
  const ignoreButton = form.querySelector("#edit-project-ignore");
  ignoreButton?.addEventListener("click", () => editProjectIgnore(project));
  const refreshMode = form.querySelector("#project-refresh-mode");
  const refreshDescription = form.querySelector("#project-refresh-description");
  refreshMode.options = refreshModes;
  const savedRefreshMode = project?.autoRefreshMode ?? (project?.autoRefreshStatus === false ? "off" : "light");
  refreshMode.value = savedRefreshMode === "off" ? "off" : "light";
  const updateRefreshDescription = () => {
    refreshDescription.textContent = refreshModes.find(({ value }) => value === refreshMode.value)?.description ?? "";
  };
  refreshMode.addEventListener("change", updateRefreshDescription);
  updateRefreshDescription();
  const field = (name) => form.querySelector(`:is(ui-input, ui-stepper)[name="${name}"]`);
  const interval = field("intervalMinutes");
  interval.querySelector("input").id = "project-sync-interval";
  const autoSync = form.querySelector("#project-auto-sync");
  const autoSyncInput = autoSync.querySelector("input");
  autoSyncInput.setAttribute("role", "switch");
  autoSyncInput.setAttribute("aria-labelledby", "project-auto-sync-title");
  autoSyncInput.setAttribute("aria-controls", "project-sync-interval");
  const list = form.querySelector(".project-endpoints__list");
  const addButton = form.querySelector("#add-project-endpoint");
  const saveButton = form.querySelector("#save-sync-project");
  const localPathField = field("localPath");
  const openFolderButton = form.querySelector("#open-local-sync-folder");
  const folderFeedback = form.querySelector("#local-sync-folder-feedback");
  const backButtons = document.querySelectorAll("#content-body [data-back-to-projects]");
  const fields = form.querySelector(".sync-project-form__scroll");
  const status = form.querySelector(".sync-project-form__toolbar .sync-project-form__status");
  for (const name of names) {
    if (project?.[name] != null) field(name).value = String(project[name]);
  }
  autoSync.checked = project?.autoSyncEnabled !== false && Number(project?.intervalMinutes) > 0;
  if (!(Number(interval.value) > 0)) interval.value = String(defaultSyncInterval);
  const updateSchedule = () => { interval.disabled = !autoSync.checked; };
  autoSync.addEventListener("change", (event) => { if (event.target === autoSync) updateSchedule(); });
  updateSchedule();

  function updateOrder() {
    for (const row of list.children) {
      row.querySelector('[data-move="up"]').disabled = !row.previousElementSibling;
      row.querySelector('[data-move="down"]').disabled = !row.nextElementSibling;
    }
  }

  function addEndpoint(endpoint) {
    const row = form.querySelector("#project-endpoint-template").content.cloneNode(true).firstElementChild;
    row.dataset.endpointId = endpoint.id ?? "";
    row.dataset.kind = endpoint.kind;
    const iconUrl = protocolIcons.get(endpoint.kind);
    if (iconUrl) {
      const icon = row.querySelector(".project-endpoint__icon");
      icon.src = iconUrl;
      icon.hidden = false;
    }
    const used = new Set([...list.children].map((entry) => endpointField(entry, "name").value.trim()));
    let fallbackName = endpoint.kind;
    for (let index = 1; used.has(fallbackName); index++) fallbackName = `${endpoint.kind}${index}`;
    list.append(row);
    const name = endpointField(row, "name");
    name.value = endpoint.name || fallbackName;
    const address = endpointField(row, "address");
    const rowStatus = row.querySelector(".sync-project-form__status");
    const testButton = row.querySelector("[data-test-endpoint]");
    address.value = endpoint?.address ?? "";
    endpointField(row, "username").value = endpoint?.username ?? "";
    endpointField(row, "password").setAttribute("placeholder", endpoint?.username ? "留空沿用已保存的密码" : "可选");

    const webdav = endpoint.kind === "webdav";
    row.querySelector("[data-webdav]").hidden = !webdav;
    row.querySelector("[data-address-label]").textContent = webdav ? "WebDAV 地址" : endpoint.kind === "local" ? "目标目录路径" : "SMB 路径";
    address.setAttribute("placeholder", webdav
      ? "https://nas.example.com/dav/folder/"
      : endpoint.kind === "local" ? "目标文件夹的绝对路径" : "\\\\nas\\share\\folder 或已挂载的路径");
    row.addEventListener("input", () => showStatus(rowStatus, ""));
    testButton.addEventListener("click", async () => {
      const input = readEndpoint(row);
      const localPath = field("localPath").value;
      const snapshot = JSON.stringify({ input, localPath });
      const isCurrent = () => row.isConnected && snapshot === JSON.stringify({ input: readEndpoint(row), localPath: field("localPath").value });
      testButton.disabled = true;
      showStatus(rowStatus, "正在测试连接…");
      try {
        const result = await invoke("test_sync_endpoint", { projectId: project?.id ?? null, localPath, input, importExisting });
        if (isCurrent()) showStatus(rowStatus, result);
      } catch (error) {
        if (isCurrent()) showStatus(rowStatus, String(error), true);
      } finally {
        if (!isCurrent()) showStatus(rowStatus, "");
        testButton.disabled = false;
      }
    });

    for (const button of row.querySelectorAll("[data-move]")) {
      button.addEventListener("click", () => {
        const previous = row.previousElementSibling;
        const next = row.nextElementSibling;
        if (button.dataset.move === "up" && previous) list.insertBefore(row, previous);
        if (button.dataset.move === "down" && next) list.insertBefore(next, row);
        updateOrder();
        if (button.disabled) address.focus();
        else button.focus();
      });
    }
    row.querySelector("[data-remove]").addEventListener("click", () => {
      const neighbor = row.nextElementSibling || row.previousElementSibling;
      row.remove();
      updateOrder();
      if (neighbor) endpointField(neighbor, "address").focus();
      else addButton.focus();
    });
    updateOrder();
    return address;
  }

  for (const endpoint of project?.endpoints ?? []) addEndpoint(endpoint);
  const trigger = addButton.querySelector("button");
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  let endpointMenu;
  addButton.addEventListener("click", () => {
    const menu = UiContextMenu.open({
      anchor: trigger,
      placement: "auto",
      width: trigger.getBoundingClientRect().width,
      keyboardNavigation: true,
      items: [
        { label: "SMB", icon: "ri-server-line", onClick: () => addEndpoint({ kind: "smb" }).focus() },
        { label: "WebDAV", icon: "ri-global-line", onClick: () => addEndpoint({ kind: "webdav" }).focus() },
        { label: "本地目录", icon: "ri-folder-3-line", onClick: () => addEndpoint({ kind: "local" }).focus() },
      ],
      onClose() {
        trigger.setAttribute("aria-expanded", "false");
        trigger.removeAttribute("aria-controls");
        if (trigger.isConnected && menu.contains(document.activeElement)) trigger.focus();
        endpointMenu = null;
      },
    });
    endpointMenu = menu;
    trigger.setAttribute("aria-expanded", "true");
    trigger.setAttribute("aria-controls", menu.id);
  });
  function backToProjects() {
    if (!saveButton.disabled) navigate(from);
  }
  function onKeyDown(event) {
    if (event.key !== "Escape" || event.repeat || event.isComposing || event.defaultPrevented) return;
    if (saveButton.disabled || UiContextMenu.current || document.querySelector(".modal-root")) return;
    event.preventDefault();
    backToProjects();
  }
  for (const button of backButtons) button.addEventListener("click", backToProjects);
  // Check for open overlays before their document-level Escape handlers run.
  window.addEventListener("keydown", onKeyDown, true);
  const desktop = !!window.__TAURI__?.core;
  let openingFolder = false;
  function updateFolderButton() {
    openFolderButton.disabled = !desktop || openingFolder || !localPathField.value.trim();
    if (ignoreButton) ignoreButton.disabled = !desktop || localPathField.value.trim() !== project.localPath;
  }
  function folderPathChanged() {
    showStatus(folderFeedback, "");
    updateFolderButton();
  }
  localPathField.addEventListener("input", folderPathChanged);
  updateFolderButton();
  openFolderButton.addEventListener("click", async () => {
    if (openFolderButton.disabled) return;
    const localPath = localPathField.value.trim();
    openingFolder = true;
    folderPathChanged();
    try {
      await invoke("open_sync_local_folder", { localPath });
    } catch (error) {
      if (localPathField.value.trim() === localPath) showStatus(folderFeedback, String(error), true);
    } finally {
      openingFolder = false;
      updateFolderButton();
    }
  });
  const pickFolderButton = form.querySelector("#pick-sync-folder");
  pickFolderButton.disabled = !desktop;
  pickFolderButton.addEventListener("click", async () => {
    try {
      const result = await invoke("plugin:dialog|open", { options: { directory: true, multiple: false } });
      if (typeof result === "string") {
        localPathField.value = result;
        folderPathChanged();
      }
    } catch (error) {
      showStatus(folderFeedback, String(error), true);
    }
  });

  function readForm() {
    const input = Object.fromEntries(names.map((name) => [name, field(name).value]));
    input.id = project?.id ?? null;
    input.importExisting = importExisting;
    input.tags = selectedTags();
    if (iconChoice) input.icon = { kind: iconChoice.kind, value: iconChoice.value };
    if (iconChoice?.kind === "remix") input.iconColor = iconChoice.color;
    input.autoRefreshMode = refreshMode.value;
    input.autoSyncEnabled = autoSync.checked;
    input.endpoints = [...list.children].map(readEndpoint);
    return input;
  }

  function snapshot(input = readForm()) {
    const current = input.icon ?? originalIcon;
    const color = input.icon ? input.iconColor : originalIcon?.color;
    return JSON.stringify({
      ...input,
      tags: [...input.tags].sort(),
      icon: { kind: current?.kind ?? "default", value: current?.value },
      iconColor: current?.kind === "remix" ? color ?? "#ffffff" : undefined,
    });
  }

  let savedSnapshot = snapshot();
  let leaveDialog;
  const hasPendingEdits = () => saveButton.disabled || snapshot() !== savedSnapshot;
  guardNavigation((proceed) => {
    if (saveButton.disabled) return false;
    if (!hasPendingEdits()) return true;
    if (leaveDialog) return false;
    leaveDialog = openModal({
      title: "有未保存的修改",
      size: "sm",
      body: "<p>离开前要保存对这个项目的修改吗？</p>",
      footer: `
        <ui-button data-continue variant="ghost">继续编辑</ui-button>
        <ui-button data-discard variant="danger">放弃修改</ui-button>
        <ui-button data-save variant="primary">保存并离开</ui-button>`,
      onOpen({ footerEl, close }) {
        const keepEditing = footerEl.querySelector("[data-continue]");
        keepEditing.addEventListener("click", close);
        footerEl.querySelector("[data-discard]").addEventListener("click", () => { close(); proceed(); });
        footerEl.querySelector("[data-save]").addEventListener("click", () => { close(); void save(proceed); });
        queueMicrotask(() => { if (keepEditing.isConnected) keepEditing.focus(); });
      },
      onClose() { leaveDialog = undefined; },
    });
    return false;
  }, hasPendingEdits);

  async function save(onSaved = backToProjects) {
    if (saveButton.disabled) return;
    const input = readForm();
    const submittedSnapshot = snapshot(input);
    input.intervalMinutes = Number(input.intervalMinutes);
    const validInterval = Number.isInteger(input.intervalMinutes) && input.intervalMinutes >= 1 && input.intervalMinutes <= 1440;
    if (input.autoSyncEnabled && !validInterval) {
      showStatus(status, "请输入 1 到 1440 之间的整数分钟。", true);
      interval.focus();
      return;
    }
    if (!validInterval) input.intervalMinutes = defaultSyncInterval;
    if (!input.endpoints.length) {
      showStatus(status, "请添加至少一个远端路径。", true);
      addButton.focus();
      return;
    }
    const usedNames = new Set();
    const invalidName = input.endpoints.findIndex(({ name }) => {
      if (!name || usedNames.has(name)) return true;
      usedNames.add(name);
      return false;
    });
    if (invalidName >= 0) {
      showStatus(status, `请为第 ${invalidName + 1} 条远端路径填写唯一名称。`, true);
      endpointField(list.children[invalidName], "name").focus();
      return;
    }

    saveButton.disabled = true;
    iconButton.disabled = true;
    fields.inert = true;
    for (const button of backButtons) button.disabled = true;
    showStatus(status, "正在保存并验证项目…");
    let saved;
    try {
      saved = await invoke("save_sync_project", { input });
      savedSnapshot = submittedSnapshot;
    } catch (error) {
      showStatus(status, String(error), true);
      return;
    } finally {
      saveButton.disabled = false;
      iconButton.disabled = false;
      fields.inert = false;
      for (const button of backButtons) button.disabled = false;
    }
    if (form.isConnected) onSaved();
    if (saved?.iconCleanupWarning) {
      const content = document.createElement("span");
      content.textContent = saved.iconCleanupWarning;
      UiToast.show({ title: "项目已保存，旧图标清理未完成", content, type: "warning", position: "top-right", sound: false, closable: true });
    }
  }

  form.addEventListener("submit", (event) => { event.preventDefault(); save(); });
  saveButton.addEventListener("click", () => { void save(); });
  return () => {
    leaveDialog?.close();
    closePicker?.();
    window.removeEventListener("keydown", onKeyDown, true);
    if (endpointMenu && UiContextMenu.current === endpointMenu) UiContextMenu.close();
  };
}
