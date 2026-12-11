import { openDialog } from "my-tauri-ui-kit/global";
import { ipc } from "../core/ipc.js";
import { watchProjectProgress } from "./sync-progress.js";
import { isRemotePathError } from "./sync-status.js";

const invoke = (command, args) => ipc.invoke(command, args);

export function selectProjectDirectory({ project, restoreProject = false, onComplete }) {
  const migrating = Boolean(project) && !restoreProject;
  let stopProgress;
  const dialog = openDialog({
    title: migrating ? "移动或重命名本地文件夹" : "恢复本地项目",
    size: "sm",
    html: true,
    body: `<div class="project-file-dialog">
      <p>${migrating ? "可以原地改名，也可以选择同一磁盘上的其他父目录。" : "选择手动移动后的项目根目录。应用会用目录标识找回本机的原有项目配置。"}</p>
      <p data-source hidden></p>
      <label class="project-file-dialog__field">${migrating ? "目标父目录" : "移动后的项目目录"}
        <span class="project-file-dialog__row"><ui-input placeholder="输入绝对路径"></ui-input><ui-button data-browse variant="secondary">浏览</ui-button></span>
      </label>
      ${migrating ? '<label class="project-file-dialog__field">新文件夹名称<ui-input data-folder-name></ui-input></label>' : ""}
      <p data-destination hidden></p>
      <div class="sync-file-progress" data-operation-progress hidden></div>
      <p class="sync-project-form__status" data-feedback role="status" hidden></p>
    </div>`,
    onClose: () => stopProgress?.(),
    footer: `<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-confirm variant="primary" disabled>${migrating ? "移动文件夹" : "恢复项目"}</ui-button>`,
  });
  const { root, close, bodyEl, footerEl } = dialog;
  const path = bodyEl.querySelector("ui-input");
  const folderName = bodyEl.querySelector("[data-folder-name]");
  const browse = bodyEl.querySelector("[data-browse]");
  const source = bodyEl.querySelector("[data-source]");
  const destination = bodyEl.querySelector("[data-destination]");
  const feedback = bodyEl.querySelector("[data-feedback]");
  const confirm = footerEl.querySelector("[data-confirm]");
  let running = false;
  if (migrating) {
    stopProgress = watchProjectProgress(bodyEl.querySelector("[data-operation-progress]"), project.id);
    source.hidden = false;
    source.textContent = `原目录 · ${project.localPath}`;
    const original = project.localPath.replace(/[\\/]+$/, "");
    const separator = Math.max(original.lastIndexOf("/"), original.lastIndexOf("\\"));
    path.value = original.slice(0, separator + 1);
    folderName.value = original.slice(separator + 1);
  }

  function update() {
    const value = path.value.trim();
    path.disabled = browse.disabled = running;
    confirm.disabled = running || !value;
    if (folderName) folderName.disabled = running;
    if (migrating && value) {
      const name = folderName.value.trim();
      confirm.disabled ||= !name;
      const separator = value.includes("\\") || /^[A-Za-z]:$/.test(value) ? "\\" : "/";
      destination.textContent = `移动至 · ${value.replace(/[\\/]+$/, "")}${separator}${name}`;
    }
    destination.hidden = !migrating || !value;
  }

  function message(text, error = false) {
    feedback.textContent = text;
    feedback.hidden = !text;
    feedback.classList.toggle("is-error", error);
  }

  path.addEventListener("input", update);
  folderName?.addEventListener("input", update);
  update();
  browse.addEventListener("click", async () => {
    running = true;
    update();
    try {
      const selected = await invoke("plugin:dialog|open", { options: { directory: true, multiple: false } });
      if (typeof selected === "string") path.value = selected;
    } catch (error) {
      message(String(error), true);
    } finally {
      running = false;
      update();
    }
  });
  footerEl.querySelector("[data-cancel]").addEventListener("click", close);
  confirm.addEventListener("click", async () => {
    if (confirm.disabled) return;
    const value = path.value.trim();
    running = true;
    update();
    message(migrating ? "正在移动项目文件夹…" : "正在恢复本地项目…");
    try {
      if (migrating) await invoke("migrate_sync_local_project", { id: project.id, parent: value, name: folderName.value.trim() });
      else await invoke("restore_sync_local_project", { localPath: value, ...(restoreProject ? { expectedProjectId: project.id } : {}) });
      if (root.isConnected) close();
      onComplete();
    } catch (error) {
      message(String(error), true);
    } finally {
      running = false;
      update();
    }
  });
}

export function manageProjectFolders(project, { localMove, localLink, remoteMove, remoteLink }) {
  const body = document.createElement("div");
  body.className = "project-folder-locations";
  const sections = [
    {
      title: "本地文件夹", icon: "ri-folder-3-line",
      locations: [{ address: project.localPath }],
      moveText: "在同一磁盘内移动文件夹，或在原位置改名。",
      move: localMove, link: localLink,
    },
    {
      title: "远端文件夹", icon: "ri-server-line",
      locations: project.endpoints,
      moveText: "通过选定的入口移动或改名，再验证并更新本机的远端地址。",
      move: remoteMove, link: remoteLink,
    },
  ];
  for (const { title, icon, locations, moveText, move, link } of sections) {
    const section = document.createElement("section");
    section.setAttribute("aria-label", title);
    section.innerHTML = `
      <header><i class="${icon}" aria-hidden="true"></i><h4>${title}</h4></header>
      <ul class="project-folder-locations__paths" aria-label="当前配置的路径"></ul>
      <div class="project-folder-locations__action">
        <p id="${icon}-move-help">${moveText}</p>
        <ui-button data-move size="sm"><i slot="icon" class="ri-folder-transfer-line" aria-hidden="true"></i>移动或重命名</ui-button>
      </div>
      <div class="project-folder-locations__action">
        <p id="${icon}-link-help">文件夹已移走或改名时，只更新项目记录的路径。</p>
        <ui-button data-link size="sm" variant="ghost"><i slot="icon" class="ri-link" aria-hidden="true"></i>重新关联路径</ui-button>
      </div>`;
    const paths = section.querySelector("ul");
    for (const { name, address } of locations.length ? locations : [{ address: "未配置远端路径" }]) {
      const item = document.createElement("li");
      if (name) {
        const label = document.createElement("span");
        label.textContent = name;
        item.append(label);
      }
      const path = document.createElement("span");
      path.textContent = address;
      item.append(path);
      paths.append(item);
    }
    for (const [action, callback] of [["move", move], ["link", link]]) {
      const button = section.querySelector(`[data-${action}]`);
      button.disabled = !locations.length;
      button.addEventListener("click", () => { if (!button.disabled) { close(); callback(); } });
    }
    body.append(section);
  }
  const { close } = openDialog({ title: "管理文件夹位置", size: "sm", body });
  for (const action of body.querySelectorAll(".project-folder-locations__action")) {
    action.querySelector("button").setAttribute("aria-describedby", action.querySelector("p").id);
  }
}

export function moveRemoteFolder(project, onComplete) {
  const body = document.createElement("div");
  body.className = "project-file-dialog";
  body.innerHTML = `
    <p>填写移动后各入口的地址。目标父目录须已存在，其他电脑需要重新关联路径。</p>
    <div class="project-file-dialog__field" data-move-method>
      <span id="remote-move-source-label">执行移动的入口</span><ui-select data-source-entry></ui-select>
    </div>
    <div class="project-remote-destinations"></div>
    <div class="sync-file-progress" data-operation-progress hidden></div>
    <p class="sync-project-form__status" data-feedback role="status" hidden></p>`;
  const source = body.querySelector("[data-source-entry]");
  const protocolNames = { local: "本地目录", smb: "SMB", webdav: "WebDAV" };
  const controls = project.endpoints.map((entry, index) => {
    const title = entry.name || protocolNames[entry.kind];
    const option = document.createElement("option");
    option.value = entry.id;
    option.textContent = title;
    source.append(option);
    const field = document.createElement("div");
    field.className = "project-file-dialog__field";
    field.innerHTML = '<label></label><p data-source></p><ui-input></ui-input>';
    const label = field.querySelector("label");
    label.textContent = `${title}的新路径`;
    label.htmlFor = `remote-move-destination-${index}`;
    field.querySelector("[data-source]").textContent = `原路径 · ${entry.address}`;
    body.querySelector(".project-remote-destinations").append(field);
    return { entry, input: field.querySelector("ui-input"), label };
  });
  source.value = project.endpoints[0].id;
  body.querySelector("[data-move-method]").hidden = controls.length < 2;
  let stopProgress;
  const { root, close, footerEl } = openDialog({
    title: "移动或重命名远端文件夹",
    body,
    size: controls.length > 2 ? "md" : "sm",
    onClose: () => stopProgress?.(),
    footer: '<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-move variant="primary">移动并保存</ui-button>',
  });
  stopProgress = watchProjectProgress(body.querySelector("[data-operation-progress]"), project.id);
  source.querySelector("button").setAttribute("aria-labelledby", "remote-move-source-label");
  const feedback = body.querySelector("[data-feedback]");
  const move = footerEl.querySelector("[data-move]");
  const cancel = footerEl.querySelector("[data-cancel]");
  let running = false;
  function update() {
    const chosen = controls.find(({ entry }) => entry.id === source.value);
    move.disabled = running || !chosen || chosen.input.value.trim() === chosen.entry.address
      || controls.some(({ input }) => !input.value.trim());
    source.disabled = cancel.disabled = running;
    for (const { input } of controls) input.disabled = running;
  }
  for (const { entry, input, label } of controls) {
    input.value = entry.address;
    input.querySelector("input").id = label.htmlFor;
    input.addEventListener("input", update);
  }
  update();
  source.addEventListener("change", update);
  cancel.addEventListener("click", close);
  move.addEventListener("click", async () => {
    if (move.disabled) return;
    running = true;
    update();
    feedback.hidden = true;
    try {
      const result = await invoke("migrate_sync_remote_project", {
        id: project.id,
        sourceId: source.value,
        destinations: controls.map(({ entry, input }) => ({
          endpointId: entry.id, previousAddress: entry.address, address: input.value.trim(),
        })),
      });
      if (root.isConnected) close();
      onComplete(result.warning);
    } catch (error) {
      feedback.hidden = false;
      feedback.textContent = String(error);
      feedback.classList.add("is-error");
    } finally {
      running = false;
      update();
    }
  });
}

export function chooseLocalRecovery(project, { redownload, chooseMoved, removeProject, replaceRemote }) {
  let stopProgress;
  const { root, close, bodyEl, footerEl } = openDialog({
    title: "本地项目目录找不到",
    onClose: () => stopProgress?.(),
    size: "sm",
    html: true,
    body: `<div class="project-file-dialog">
      <p data-recovery-path></p>
      <div class="sync-file-progress" data-operation-progress hidden></div>
      <p>如果文件夹已移动，请选择新位置。也可以把远端文件下载到原路径，重新建立本地目录。</p>
      <div class="project-file-dialog__remove"><ui-button data-remove-project variant="ghost" size="sm"><i slot="icon" class="ri-delete-bin-line" aria-hidden="true"></i>删除项目</ui-button></div>
      <p class="sync-project-form__status" data-feedback role="status" hidden></p>
    </div>`,
    footer: `<ui-button data-redownload variant="secondary"><i slot="icon" class="ri-download-cloud-line" aria-hidden="true"></i>下载到原目录</ui-button>
      <ui-button data-choose-moved variant="primary"><i slot="icon" class="ri-folder-open-line" aria-hidden="true"></i>选择新位置</ui-button>`,
  });
  bodyEl.querySelector("[data-recovery-path]").textContent = project.localPath;
  stopProgress = watchProjectProgress(bodyEl.querySelector("[data-operation-progress]"), project.id);
  const feedback = bodyEl.querySelector("[data-feedback]");
  const download = footerEl.querySelector("[data-redownload]");
  const choose = footerEl.querySelector("[data-choose-moved]");
  const remove = bodyEl.querySelector("[data-remove-project]");
  choose.addEventListener("click", () => { close(); chooseMoved(); });
  remove.addEventListener("click", () => { close(); removeProject(); });
  download.addEventListener("click", async () => {
    if (download.disabled) return;
    download.disabled = choose.disabled = remove.disabled = true;
    feedback.hidden = false;
    feedback.classList.remove("is-error");
    feedback.textContent = "正在从远端下载项目文件…";
    try {
      await redownload();
      if (root.isConnected) close();
    } catch (error) {
      if (root.isConnected && isRemotePathError(String(error))) {
        close();
        replaceRemote();
      } else {
        feedback.textContent = String(error);
        feedback.classList.add("is-error");
      }
    } finally {
      download.disabled = choose.disabled = remove.disabled = false;
    }
  });
}

export function replaceRemotePath(project, { endpointId, onClose, onComplete }) {
  const endpoints = project.endpoints;
  const initial = endpoints.find((entry) => entry.id === endpointId) ?? endpoints[0];
  const body = document.createElement("div");
  body.className = "project-file-dialog";
  body.innerHTML = `
      <p>如果远端目录已移动或改名，请填写它的新位置。保存前会核对项目标识。</p>
      <div class="project-file-dialog__field" data-choose-endpoint>
        <span id="replace-remote-endpoint-label">远端入口</span><ui-select data-endpoint></ui-select>
      </div>
      <p data-source></p>
      <label class="project-file-dialog__field" for="replace-remote-address">新远端路径</label>
      <ui-input id="replace-remote-address-control"></ui-input>
      <p class="sync-project-form__status" data-feedback role="status" hidden></p>`;
  const endpoint = body.querySelector("[data-endpoint]");
  for (const entry of endpoints) {
    const option = document.createElement("option");
    option.value = entry.id;
    option.textContent = entry.name;
    endpoint.append(option);
  }
  endpoint.value = initial.id;
  body.querySelector("[data-choose-endpoint]").hidden = endpoints.length < 2;
  const { root, close, bodyEl, footerEl } = openDialog({
    title: "更换远端路径",
    size: "sm",
    onClose,
    body,
    footer: '<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-confirm variant="primary" disabled>验证并保存</ui-button>',
  });
  const address = bodyEl.querySelector("#replace-remote-address-control");
  const input = address.querySelector("input");
  input.id = "replace-remote-address";
  const source = bodyEl.querySelector("[data-source]");
  const feedback = bodyEl.querySelector("[data-feedback]");
  const save = footerEl.querySelector("[data-confirm]");
  const cancel = footerEl.querySelector("[data-cancel]");
  let running = false;

  endpoint.querySelector("button").setAttribute("aria-labelledby", "replace-remote-endpoint-label");

  const selected = () => endpoints.find((entry) => entry.id === endpoint.value) ?? initial;
  function update() {
    const entry = selected();
    save.disabled = running || !address.value.trim() || address.value.trim() === entry.address;
    endpoint.disabled = address.disabled = running;
    source.textContent = `原路径 · ${entry.address}`;
    address.setAttribute("placeholder", entry.address);
  }
  endpoint.addEventListener("change", () => { address.value = ""; feedback.hidden = true; update(); });
  address.addEventListener("input", () => { feedback.hidden = true; update(); });
  cancel.addEventListener("click", close);
  save.addEventListener("click", async () => {
    if (save.disabled) return;
    const entry = selected();
    running = true;
    update();
    feedback.hidden = false;
    feedback.classList.remove("is-error");
    feedback.textContent = "正在验证新路径的项目标识…";
    try {
      await invoke("replace_sync_endpoint_address", {
        id: project.id, endpointId: entry.id, previousAddress: entry.address, address: address.value.trim(),
      });
      if (root.isConnected) close();
      onComplete();
    } catch (error) {
      feedback.classList.add("is-error");
      feedback.textContent = String(error);
    } finally {
      running = false;
      update();
    }
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) {
      event.preventDefault();
      if (!save.disabled) save.querySelector("button").click();
    }
  });
  update();
  address.focus();
}

export function editProjectIgnore(project) {
  const { root, close, bodyEl, footerEl } = openDialog({
    title: "编辑忽略规则",
    size: "sm",
    html: true,
    body: `<div class="project-file-dialog">
      <p>规则保存在项目根目录的 <code>.ggsignore</code>，随项目双向同步。每行一条，匹配的路径会在两端跳过。清空并保存可取消全部忽略规则。</p>
      <label class="project-file-dialog__field">忽略规则
        <ui-textarea rows="8" placeholder="例如：&#10;*.tmp&#10;/build/&#10;!important.tmp" disabled></ui-textarea>
      </label>
      <p class="sync-project-form__status" data-feedback role="status" hidden></p>
    </div>`,
    footer: `<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-save variant="primary" disabled>保存规则</ui-button>`,
  });
  const input = bodyEl.querySelector("ui-textarea");
  const feedback = bodyEl.querySelector("[data-feedback]");
  const save = footerEl.querySelector("[data-save]");
  const { id } = project;
  let original;
  function showError(error) {
    feedback.textContent = String(error);
    feedback.hidden = false;
    feedback.classList.add("is-error");
  }
  invoke("read_sync_ignore", { id }).then((contents) => {
    if (!root.isConnected) return;
    original = contents;
    input.value = contents ?? "";
    input.disabled = save.disabled = false;
    input.focus();
  }).catch(showError);
  footerEl.querySelector("[data-cancel]").addEventListener("click", close);
  save.addEventListener("click", async () => {
    if (save.disabled) return;
    input.disabled = save.disabled = true;
    feedback.hidden = true;
    try {
      await invoke("save_sync_ignore", { id, original, contents: input.value });
      if (root.isConnected) close();
    } catch (error) {
      showError(error);
    } finally {
      input.disabled = save.disabled = false;
    }
  });
}
