import { openModal } from "../components/modal.js";

const invoke = (command, args) => window.__TAURI__.core.invoke(command, args);

export function selectProjectDirectory({ project, restoreProject = false, onComplete }) {
  const migrating = Boolean(project) && !restoreProject;
  const dialog = openModal({
    title: migrating ? "迁移本地文件夹" : "恢复本地项目",
    size: "sm",
    body: `<div class="project-file-dialog">
      <p>${migrating ? "选择同一磁盘上的目标父目录。应用会移动整个项目文件夹并保留原目录名称。" : "选择手动移动后的项目根目录。应用会用目录标识找回本机的原有项目配置。"}</p>
      <p data-source hidden></p>
      <label class="project-file-dialog__field">${migrating ? "目标父目录" : "移动后的项目目录"}
        <span class="project-file-dialog__row"><ui-input placeholder="输入绝对路径"></ui-input><ui-button data-browse variant="secondary">浏览</ui-button></span>
      </label>
      <p data-destination hidden></p>
      <p class="sync-project-form__status" data-feedback role="status" hidden></p>
    </div>`,
    footer: `<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-confirm variant="primary" disabled>${migrating ? "移动文件夹" : "恢复项目"}</ui-button>`,
  });
  const { root, close, bodyEl, footerEl } = dialog;
  const path = bodyEl.querySelector("ui-input");
  const browse = bodyEl.querySelector("[data-browse]");
  const source = bodyEl.querySelector("[data-source]");
  const destination = bodyEl.querySelector("[data-destination]");
  const feedback = bodyEl.querySelector("[data-feedback]");
  const confirm = footerEl.querySelector("[data-confirm]");
  let running = false;
  if (migrating) {
    source.hidden = false;
    source.textContent = `原目录 · ${project.localPath}`;
  }

  function update() {
    const value = path.value.trim();
    path.disabled = browse.disabled = running;
    confirm.disabled = running || !value;
    if (migrating && value) {
      const name = project.localPath.split(/[\\/]/).filter(Boolean).at(-1);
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
      if (migrating) await invoke("migrate_sync_local_project", { id: project.id, parent: value });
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

export function chooseLocalRecovery(project, { redownload, chooseMoved, removeProject }) {
  const { root, close, bodyEl, footerEl } = openModal({
    title: "本地项目目录找不到",
    size: "sm",
    body: `<div class="project-file-dialog">
      <p data-recovery-path></p>
      <p>如果文件夹已移动，请选择新位置。也可以把远端文件下载到原路径，重新建立本地目录。</p>
      <div class="project-file-dialog__remove"><ui-button data-remove-project variant="ghost" size="sm"><i slot="icon" class="ri-delete-bin-line" aria-hidden="true"></i>删除项目</ui-button></div>
      <p class="sync-project-form__status" data-feedback role="status" hidden></p>
    </div>`,
    footer: `<ui-button data-redownload variant="secondary"><i slot="icon" class="ri-download-cloud-line" aria-hidden="true"></i>下载到原目录</ui-button>
      <ui-button data-choose-moved variant="primary"><i slot="icon" class="ri-folder-open-line" aria-hidden="true"></i>选择新位置</ui-button>`,
  });
  bodyEl.querySelector("[data-recovery-path]").textContent = project.localPath;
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
      feedback.textContent = String(error);
      feedback.classList.add("is-error");
    } finally {
      download.disabled = choose.disabled = remove.disabled = false;
    }
  });
}

export function editProjectIgnore(project) {
  const { root, close, bodyEl, footerEl } = openModal({
    title: "编辑忽略规则",
    size: "sm",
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
