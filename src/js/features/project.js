import { UiContextMenu } from "my-tauri-ui-kit";
import { navigate } from "../core/router.js";

const names = ["name", "localPath", "intervalMinutes"];
const invoke = (command, args) => window.__TAURI__.core.invoke(command, args);
const refreshModes = [
  { value: "off", label: "不参与", description: "跳过同步设置中配置的自动刷新，仍可手动刷新。" },
  { value: "light", label: "轻度刷新", description: "检查目录、文件属性和共享索引，不读取文件内容。" },
  { value: "heavy", label: "重度刷新", description: "核对文件内容，优先使用已有哈希，必要时读取远端文件。" },
];

function backButton(id) {
  return `<ui-button id="${id}" data-back-to-projects variant="ghost"><i slot="icon" class="ri-arrow-left-line" aria-hidden="true"></i>返回项目列表</ui-button>`;
}

export function headerActions() {
  return backButton("back-to-projects-header");
}

export function render() {
  return `
    <form class="sync-project-form" autocomplete="off" novalidate>
      <div class="sync-project-form__scroll">
        <div class="sync-project-form__fields">
          <div class="sync-project-form__row sync-project-form__identity">
            <label>项目名称<ui-input name="name" placeholder="例如 工作资料"></ui-input></label>
            <label for="project-sync-interval" title="填 0 时仅手动同步。">自动同步间隔（分钟）<ui-stepper name="intervalMinutes" min="0" max="1440" step="10" value="0"></ui-stepper></label>
          </div>
          <div class="sync-project-form__local-folder">
            <label>本地目录<ui-input name="localPath" placeholder="选择此电脑上的目录"></ui-input></label>
            <div class="sync-project-form__folder-actions">
              <ui-button id="pick-sync-folder" variant="secondary">浏览</ui-button>
              <ui-button id="open-local-sync-folder" variant="secondary" disabled><i slot="icon" class="ri-folder-open-line" aria-hidden="true"></i>打开文件夹</ui-button>
            </div>
            <p id="local-sync-folder-feedback" class="sync-project-form__status" role="status" hidden></p>
          </div>
          <section class="sync-project-form__refresh" aria-labelledby="project-refresh-title">
            <div class="sync-project-form__refresh-copy">
              <h3 id="project-refresh-title">自动刷新同步状态</h3>
              <p id="project-refresh-description" aria-live="polite"></p>
            </div>
            <ui-segmented-control id="project-refresh-mode" aria-label="自动刷新同步状态"></ui-segmented-control>
          </section>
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
        <ui-button id="save-sync-project" variant="primary">保存项目</ui-button>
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

export function bindEvents({ project } = {}) {
  const title = document.querySelector("#content-body .content__title");
  if (project) title.textContent = project.name;
  title.tabIndex = -1;
  title.focus();

  const form = document.querySelector(".sync-project-form");
  const refreshMode = form.querySelector("#project-refresh-mode");
  const refreshDescription = form.querySelector("#project-refresh-description");
  refreshMode.options = refreshModes;
  refreshMode.value = project?.autoRefreshMode ?? (project?.autoRefreshStatus === false ? "off" : "light");
  const updateRefreshDescription = () => {
    refreshDescription.textContent = refreshModes.find(({ value }) => value === refreshMode.value)?.description ?? "";
  };
  refreshMode.addEventListener("change", updateRefreshDescription);
  updateRefreshDescription();
  const field = (name) => form.querySelector(`:is(ui-input, ui-stepper)[name="${name}"]`);
  field("intervalMinutes").querySelector("input").id = "project-sync-interval";
  const list = form.querySelector(".project-endpoints__list");
  const addButton = form.querySelector("#add-project-endpoint");
  const saveButton = form.querySelector("#save-sync-project");
  const localPathField = field("localPath");
  const openFolderButton = form.querySelector("#open-local-sync-folder");
  const folderFeedback = form.querySelector("#local-sync-folder-feedback");
  const backButtons = document.querySelectorAll("#content-body [data-back-to-projects]");
  const status = form.querySelector(".sync-project-form__toolbar .sync-project-form__status");
  for (const name of names) {
    if (project?.[name] != null) field(name).value = String(project[name]);
  }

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
        const result = await invoke("test_sync_endpoint", { projectId: project?.id ?? null, localPath, input });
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
    if (!saveButton.disabled) navigate("home");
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

  async function save() {
    if (saveButton.disabled) return;
    const input = Object.fromEntries(names.map((name) => [name, field(name).value]));
    input.id = project?.id ?? null;
    input.intervalMinutes = Number(input.intervalMinutes);
    input.autoRefreshMode = refreshMode.value;
    input.endpoints = [...list.children].map(readEndpoint);
    if (!Number.isInteger(input.intervalMinutes) || input.intervalMinutes < 0 || input.intervalMinutes > 1440) {
      showStatus(status, "请输入 0 到 1440 之间的整数分钟。", true);
      field("intervalMinutes").focus();
      return;
    }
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
    for (const button of backButtons) button.disabled = true;
    showStatus(status, "正在保存并验证项目…");
    try {
      await invoke("save_sync_project", { input });
      if (form.isConnected) navigate("home");
    } catch (error) {
      showStatus(status, String(error), true);
    } finally {
      saveButton.disabled = false;
      for (const button of backButtons) button.disabled = false;
    }
  }

  form.addEventListener("submit", (event) => { event.preventDefault(); save(); });
  saveButton.addEventListener("click", save);
  return () => {
    window.removeEventListener("keydown", onKeyDown, true);
    if (endpointMenu && UiContextMenu.current === endpointMenu) UiContextMenu.close();
  };
}
