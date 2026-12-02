import { openModal } from "../components/modal.js";

export function renderTags() {
  return `<ui-panel heading="项目标签" desc="新建标签，或为所有使用该标签的项目统一改名和移除。">
    <section id="sync-tag-settings" class="sync-tag-settings">
      <div data-tags></div>
      <div data-tag-editor hidden><label>标签名称<ui-input></ui-input></label><ui-button data-save-tag variant="primary">保存</ui-button><ui-button data-cancel-tag variant="ghost">取消</ui-button></div>
      <ui-button data-new-tag variant="secondary" size="sm" disabled><i slot="icon" class="ri-add-line" aria-hidden="true"></i>新建标签</ui-button>
      <p data-tag-message role="status" hidden></p>
    </section>
  </ui-panel>`;
}

export function bindTags(core) {
  const panel = document.getElementById("sync-tag-settings");
  const list = panel.querySelector("[data-tags]");
  const editor = panel.querySelector("[data-tag-editor]");
  const field = editor.querySelector("ui-input");
  const create = panel.querySelector("[data-new-tag]");
  const save = panel.querySelector("[data-save-tag]");
  const message = panel.querySelector("[data-tag-message]");
  let previous;
  let busy = false;

  function showMessage(text = "", error = false) {
    message.textContent = text;
    message.hidden = !text;
    message.classList.toggle("is-error", error);
  }

  function begin(name = null) {
    if (busy) return;
    previous = name;
    editor.hidden = false;
    field.value = name ?? "";
    showMessage();
    field.focus();
    field.querySelector("input").select();
  }

  function draw(tags) {
    tags.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    const rows = document.createDocumentFragment();
    for (const tag of tags) {
      const row = document.createElement("div");
      row.className = "sync-tag-row";
      row.innerHTML = `<span class="sync-tag-row__name"></span><small></small>
        <ui-button data-rename-tag variant="ghost" size="sm">编辑</ui-button><ui-button data-delete-tag variant="ghost" size="sm">删除</ui-button>`;
      row.querySelector("span").textContent = tag.name;
      row.querySelector("small").textContent = `${tag.projectCount} 个项目`;
      row.querySelector("[data-rename-tag]").addEventListener("click", () => begin(tag.name));
      row.querySelector("[data-delete-tag]").addEventListener("click", () => confirmDelete(tag));
      rows.append(row);
    }
    list.replaceChildren(rows);
    if (!tags.length) list.textContent = "暂无标签。";
    create.disabled = false;
  }

  async function edit(request) {
    if (busy) return;
    busy = true;
    create.disabled = save.disabled = true;
    showMessage();
    try {
      const tags = await core.invoke("edit_sync_tag", { edit: request });
      if (!panel.isConnected) return;
      editor.hidden = true;
      draw(tags);
      create.focus();
    } catch (error) {
      showMessage(String(error), true);
    } finally {
      busy = false;
      create.disabled = save.disabled = false;
    }
  }

  function confirmDelete(tag) {
    if (busy) return;
    const { bodyEl, footerEl, close } = openModal({
      title: "删除项目标签", size: "sm", body: "<p></p>",
      footer: '<ui-button data-cancel variant="ghost">取消</ui-button><ui-button data-confirm variant="danger">删除标签</ui-button>',
    });
    bodyEl.querySelector("p").textContent = `删除「${tag.name}」后，将从 ${tag.projectCount} 个项目中移除这个标签。项目及文件会保留。`;
    footerEl.querySelector("[data-cancel]").addEventListener("click", close);
    footerEl.querySelector("[data-confirm]").addEventListener("click", () => { close(); void edit({ kind: "delete", name: tag.name }); });
  }

  function saveName() {
    const name = field.value.trim();
    if (!name) { showMessage("请输入标签名称。", true); field.focus(); return; }
    void edit(previous == null ? { kind: "create", name } : { kind: "rename", previous, name });
  }

  if (!core) { showMessage("请在桌面应用中管理标签。"); return; }
  create.addEventListener("click", () => begin());
  save.addEventListener("click", saveName);
  panel.querySelector("[data-cancel-tag]").addEventListener("click", () => { if (!busy) { editor.hidden = true; showMessage(); create.focus(); } });
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); saveName(); }
  });
  void core.invoke("list_sync_tags").then(tags => { if (panel.isConnected) draw(tags); }).catch(error => showMessage(String(error), true));
}
