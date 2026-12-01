import { UiContextMenu } from "my-tauri-ui-kit";
import { openModal } from "../components/modal.js";
import { navigate } from "../core/router.js";
import { formatSyncDate, openSyncHistory, openSyncReport, renderMetricTags } from "./sync-report.js";
import { notifySyncOutcome, syncOutcome } from "./sync-outcome.js";
import { fileStatusOutcome } from "./sync-status.js";

const tauri = () => window.__TAURI__;
const invoke = (command, args) => tauri().core.invoke(command, args);
const protocolLabel = (kind) => kind === "smb" ? "SMB" : "WebDAV";

export function headerActions() {
  return `<ui-button id="add-sync-project" variant="primary"><i slot="icon" class="ri-add-line" aria-hidden="true"></i>添加项目</ui-button>`;
}

export function render() {
  return `
    <p id="projects-feedback" class="projects-feedback" role="status" hidden></p>
    <div id="recent-projects" class="projects-grid" aria-label="最近的同步项目"></div>
    <template id="project-card-template">
      <ui-panel class="project-card">
        <div class="project-card__body">
          <header class="project-card__header">
            <h3 class="project-card__title"><ui-button class="project-card__name" variant="ghost" size="lg" data-action="open">
              <i slot="icon" class="ri-folder-transfer-line project-card__icon" aria-hidden="true"></i>
              <span class="project-card__name-label"><span data-field="name"></span><span data-field="protocol"></span></span>
              <i class="ri-arrow-right-s-line project-card__chevron" aria-hidden="true"></i>
            </ui-button></h3>
          </header>
          <p class="project-card__path"><i class="ri-folder-3-line" aria-hidden="true"></i><span data-field="path"></span></p>
          <div class="project-card__status">
            <p class="project-card__time"><i class="ri-time-line" aria-hidden="true"></i><span data-field="status"></span></p>
            <p data-field="error" class="is-error" hidden></p>
            <ul class="sync-metrics" data-field="metrics" aria-label="上次同步统计" role="list" hidden></ul>
          </div>
          <footer class="project-card__actions">
            <div class="project-card__primary-actions">
              <ui-split-button variant="primary" size="sm" data-action="sync" menu-label="选择同步入口或预览"><i slot="icon" class="ri-refresh-line" aria-hidden="true"></i>立即同步</ui-split-button>
            </div>
            <div class="project-card__secondary-actions">
              <ui-button variant="ghost" size="sm" data-action="log"><i slot="icon" class="ri-file-list-3-line" aria-hidden="true"></i>日志</ui-button>
              <ui-button variant="ghost" size="sm" data-action="edit"><i slot="icon" class="ri-pencil-line" aria-hidden="true"></i>编辑</ui-button>
            </div>
          </footer>
          <div class="project-card__outcome" data-field="outcome">
            <ui-icon-button size="sm" data-action="refresh-status" title="刷新同步状态"><i class="ri-refresh-line" aria-hidden="true"></i></ui-icon-button>
            <div class="project-card__outcome-message" role="status">
              <i data-field="outcome-icon" aria-hidden="true"></i>
              <div><span data-field="outcome-label"></span><small data-field="outcome-detail" hidden></small></div>
            </div>
          </div>
        </div>
      </ui-panel>
    </template>`;
}

function protocols(project) {
  const [first] = project.endpoints;
  if (!first) return "未配置远端路径";
  const label = protocolLabel(first.kind);
  return project.endpoints.length > 1 ? `首选 ${label} · ${project.endpoints.length} 条远端路径` : label;
}

export function bindEvents() {
  const grid = document.getElementById("recent-projects");
  const feedback = document.getElementById("projects-feedback");
  const add = document.getElementById("add-sync-project");
  const template = document.getElementById("project-card-template");
  const busy = new Map();
  let projects = [];
  let revision = 0;
  let unlisten;
  let projectMenu;
  let deleteDialog;

  function message(text, error = true) {
    feedback.textContent = text;
    feedback.hidden = !text;
    feedback.classList.toggle("is-error", error);
  }

  function draw() {
    const focused = document.activeElement?.closest("[data-action]");
    const focusProject = focused?.closest("[data-project]")?.dataset.project;
    const cards = document.createDocumentFragment();
    for (const project of projects) {
      const card = template.content.cloneNode(true).querySelector("ui-panel");
      const field = (name) => card.querySelector(`[data-field="${name}"]`);
      const button = (action) => card.querySelector(`[data-action="${action}"]`);
      card.dataset.project = project.id;
      card.classList.toggle("is-pinned", project.pinned);
      field("name").textContent = project.name;
      field("protocol").textContent = protocols(project);
      field("path").textContent = project.localPath;
      field("path").title = project.localPath;
      const active = project.running || busy.has(project.id);
      const split = button("sync");
      split.items = [
        ...project.endpoints.map((entry) => ({
          value: entry.id,
          label: `${entry.name || protocolLabel(entry.kind)} · ${entry.address}`,
          icon: entry.kind === "smb" ? "ri-server-line" : "ri-global-line",
        })),
        { value: "preview", label: "同步预览", icon: "ri-eye-line" },
      ];
      split.addEventListener("activate", () => runProject(project));
      split.addEventListener("select", ({ detail }) => runProject(project, detail.value === "preview"
        ? { preview: true }
        : { endpointId: detail.value }));
      const outcome = active
        ? { label: busy.get(project.id) ?? (project.checkingStatus ? "正在检查目录…" : "正在同步…"), icon: "ri-loader-4-line", tone: "info" }
        : project.fileStatus
          ? fileStatusOutcome(project.fileStatus)
          : syncOutcome(project.lastReport, !!project.lastError);
      const outcomePanel = field("outcome");
      outcomePanel.dataset.tone = outcome.tone;
      field("outcome-icon").className = outcome.icon;
      field("outcome-label").textContent = outcome.label;
      if (!active && project.fileStatus) {
        const { checkedAt, metadataOnly, error } = project.fileStatus;
        const detail = field("outcome-detail");
        detail.textContent = error || `${metadataOnly ? "目录检查" : "内容核对"} · ${formatSyncDate(checkedAt)}`;
        detail.title = error || "";
        detail.hidden = false;
      } else if (!active && project.lastAttempt) {
        field("outcome-detail").textContent = "上次同步结果";
        field("outcome-detail").hidden = false;
      }
      const schedule = project.intervalMinutes ? `每 ${project.intervalMinutes} 分钟` : "手动同步";
      field("status").textContent = !active && project.lastAttempt
        ? `上次同步 · ${formatSyncDate(project.lastAttempt)} · ${schedule}`
        : schedule;
      if (!active && project.lastError) {
        field("error").textContent = project.lastError;
        field("error").hidden = false;
      } else if (!active && project.lastReport) {
        renderMetricTags(field("metrics"), project.lastReport);
      }
      for (const action of ["sync", "edit", "open", "refresh-status"]) {
        const control = button(action);
        control.toggleAttribute("disabled", active);
      }
      cards.append(card);
    }
    if (!projects.length) {
      const empty = document.createElement("ui-panel");
      empty.className = "projects-empty";
      empty.setAttribute("heading", "暂无同步项目");
      empty.setAttribute("desc", "添加一个项目，连接此电脑上的文件夹和 NAS。");
      cards.append(empty);
    }
    grid.replaceChildren(cards);
    if (focusProject) {
      grid.querySelector(`[data-project="${CSS.escape(focusProject)}"] [data-action="${CSS.escape(focused.dataset.action)}"]`)?.focus();
    }
  }

  async function refresh() {
    const request = ++revision;
    try {
      const updated = await invoke("list_sync_projects");
      if (request === revision && grid.isConnected) { projects = updated; draw(); }
    } catch (err) {
      if (request === revision) message(String(err));
    }
  }

  async function runProject(project, { preview = false, endpointId = null, showPreview = preview } = {}) {
    const { id } = project;
    if (project.running || busy.has(id)) return;
    const attempt = Math.floor(Date.now() / 1000);
    busy.set(id, showPreview ? "正在生成预览…" : preview ? "正在核对文件…" : "正在同步…");
    message("");
    draw();
    let report;
    let error;
    try {
      report = await invoke("run_sync_project", { id, preview, endpointId });
    } catch (err) {
      error = String(err) || "同步失败";
    } finally {
      busy.delete(id);
    }
    if (!preview) notifySyncOutcome(project.name, report, !!error);
    if (grid.isConnected) {
      if (showPreview) {
        openSyncReport(project, { preview, report, error, attempt });
      } else if (preview && error) {
        message(error);
      } else if (!preview) {
        const current = projects.find((item) => item.id === id);
        if (current) {
          Object.assign(current, { running: false, lastAttempt: attempt, lastReport: report, lastError: error, fileStatus: null });
        }
      }
      draw();
      refresh();
    }
  }

  async function pinProject(project) {
    try {
      message("");
      await invoke("pin_sync_project", { id: project.id, pinned: !project.pinned });
    } catch (error) {
      if (grid.isConnected) message(String(error));
    } finally {
      if (grid.isConnected) refresh();
    }
  }

  async function openLocalFolder(project) {
    message("");
    try {
      await invoke("open_sync_local_folder", { localPath: project.localPath });
    } catch (error) {
      if (grid.isConnected) message(String(error));
    }
  }

  function confirmDelete(project) {
    if (deleteDialog || busy.has(project.id)) return;
    deleteDialog = openModal({
      title: `删除项目「${project.name}」？`,
      size: "sm",
      body: `
        <div class="project-delete">
          <p>删除此电脑上的项目配置和同步日志。NAS 上的文件会保留。</p>
          <div class="project-delete__path">本地目录 <strong></strong></div>
          <ui-checkbox label="同时清理本地文件"></ui-checkbox>
          <p class="project-delete__warning is-error" hidden>本地文件将被永久删除。项目目录及其 .gogosync 标识会保留。</p>
          <p class="is-error" role="alert" hidden></p>
        </div>`,
      footer: `
        <ui-button data-cancel variant="secondary">取消</ui-button>
        <ui-button data-confirm variant="danger"><span data-confirm-label>删除项目</span></ui-button>`,
      onClose: () => { deleteDialog = undefined; },
      onOpen: ({ root, bodyEl, footerEl, close }) => {
        bodyEl.querySelector("strong").textContent = project.localPath;
        const checkbox = bodyEl.querySelector("ui-checkbox");
        const warning = bodyEl.querySelector(".project-delete__warning");
        const error = bodyEl.querySelector("[role=alert]");
        const confirm = footerEl.querySelector("[data-confirm]");
        const confirmLabel = confirm.querySelector("[data-confirm-label]");
        checkbox.addEventListener("change", () => {
          warning.hidden = !checkbox.checked;
          confirmLabel.textContent = checkbox.checked ? "删除项目并清理文件" : "删除项目";
        });
        footerEl.querySelector("[data-cancel]").addEventListener("click", close);
        confirm.addEventListener("click", async () => {
          if (busy.has(project.id)) return;
          const clearLocal = checkbox.checked;
          confirm.disabled = true;
          checkbox.disabled = true;
          error.hidden = true;
          busy.set(project.id, "正在删除项目…");
          draw();
          try {
            await invoke("delete_sync_project", { id: project.id, localPath: project.localPath, clearLocal });
            if (root.isConnected) close();
          } catch (err) {
            if (root.isConnected) {
              error.textContent = String(err);
              error.hidden = false;
              confirm.disabled = false;
              checkbox.disabled = false;
            } else if (grid.isConnected) {
              message(String(err));
            }
          } finally {
            busy.delete(project.id);
            if (grid.isConnected) refresh();
          }
        });
      },
    });
  }

  function openProjectMenu(event) {
    const title = event.target.closest('[data-action="open"]');
    if (!title) return;
    const project = projects.find(({ id }) => id === title.closest("[data-project]")?.dataset.project);
    if (!project) return;
    event.preventDefault();
    const disabled = project.running || busy.has(project.id);
    projectMenu = UiContextMenu.open({
      ...(event.type === "keydown"
        ? { anchor: title, placement: "bottom-start" }
        : { x: event.clientX, y: event.clientY }),
      keyboardNavigation: true,
      focusIndex: 0,
      onClose: () => {
        if (title.isConnected && !title.disabled) title.focus({ preventScroll: true });
      },
      items: [
        { label: "打开本地文件夹", icon: "ri-folder-open-line", onClick: () => openLocalFolder(project) },
        { label: "编辑项目", icon: "ri-pencil-line", disabled, onClick: () => navigate("project", { project }) },
        {
          label: project.pinned ? "取消置顶" : "置顶",
          icon: project.pinned ? "ri-pushpin-fill" : "ri-pushpin-line",
          onClick: () => pinProject(project),
        },
        { divider: true },
        { label: "删除项目", icon: "ri-delete-bin-line", danger: true, disabled, onClick: () => confirmDelete(project) },
      ],
    });
  }

  if (!tauri()) {
    add.setAttribute("disabled", "");
    message("请打开桌面应用来连接目录并运行同步。", false);
    draw();
    return;
  }
  add.addEventListener("click", () => navigate("project"));
  grid.addEventListener("contextmenu", openProjectMenu);
  grid.addEventListener("keydown", (event) => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) openProjectMenu(event);
  });
  grid.addEventListener("click", (event) => {
    const button = event.target.closest("[data-action]");
    if (!button || button.hasAttribute("disabled")) return;
    const project = projects.find(({ id }) => id === button.closest("[data-project]")?.dataset.project);
    if (!project) return;
    const action = button.dataset.action;
    if (action === "refresh-status") { runProject(project, { preview: true, showPreview: false }); return; }
    if (action === "edit" || action === "open") { navigate("project", { project }); return; }
    if (action === "log") openSyncHistory(project);
  });
  tauri().event.listen("sync-projects-changed", refresh).then((stop) => {
    if (!grid.isConnected) stop();
    else { unlisten = stop; refresh(); }
  }).catch((err) => { message(String(err)); refresh(); });
  return () => {
    revision++;
    unlisten?.();
    if (projectMenu && UiContextMenu.current === projectMenu) UiContextMenu.close();
    deleteDialog?.close();
  };
}
