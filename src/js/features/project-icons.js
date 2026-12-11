import { openDialog } from "my-tauri-ui-kit/components/dialog.js";
import { ipc } from "../core/ipc.js";

const defaultIcon = "ri-folder-line";
const imagePrefix = "data:image/png;base64,";
const defaultColor = "#ffffff";
const validColor = value => /^#[\da-f]{6}$/i.test(value) ? value : defaultColor;

export function savedProjectIcon(project) {
  return project?.icon?.kind === "remix" ? { ...project.icon, color: project.iconColor } : project?.icon;
}

export function paintProjectIcon(target, icon, projectId, cache = new Map()) {
  const glyph = document.createElement("i");
  const remix = icon?.kind === "remix" && /^ri-[a-z0-9-]+$/.test(icon.value);
  glyph.className = remix ? icon.value : defaultIcon;
  target.classList.toggle("project-icon--remix", icon?.kind !== "image");
  target.style.setProperty("--project-glyph-color", remix ? validColor(icon.color) : "");
  glyph.setAttribute("aria-hidden", "true");
  target.replaceChildren(glyph);
  if (icon?.kind !== "image") return;

  const displayImage = (encoded) => {
    if (!encoded || glyph.parentNode !== target) return;
    const image = new Image();
    image.alt = "";
    image.onload = () => {
      if (glyph.parentNode === target) glyph.replaceWith(image);
    };
    image.src = imagePrefix + encoded;
  };
  if (icon.preview) {
    displayImage(icon.value);
  } else if (projectId && ipc.isDesktop()) {
    const key = `${projectId}:${icon.value}`;
    if (!cache.has(key)) {
      cache.set(key, ipc.invoke("read_sync_project_icon", { id: projectId, hash: icon.value }).then((encoded) => {
        if (!encoded) cache.delete(key);
        return encoded;
      }).catch(() => { cache.delete(key); return null; }));
    }
    void cache.get(key).then(displayImage);
  }
}

async function makeProjectImage(file) {
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png").slice(imagePrefix.length);
  } finally {
    bitmap.close();
  }
}

export function openProjectIconPicker(current, onChoose, onClose) {
  const { root, close, bodyEl, footerEl } = openDialog({
    title: "设置项目图标",
    html: true,
    body: `<div class="project-icon-picker">
      <ui-panel heading="自定义图片" desc="支持 PNG、JPEG、WebP、GIF、BMP、ICO 和 AVIF。动图使用静态画面。">
        <input type="file" accept=".png,.jpg,.jpeg,.webp,.gif,.bmp,.ico,.avif" hidden>
        <ui-button data-upload variant="secondary"><i slot="icon" class="ri-image-add-line" aria-hidden="true"></i>选择图片</ui-button>
        <p data-image-error role="alert" hidden></p>
      </ui-panel>
      <div class="project-icon-picker__remix">
        <span class="project-icon project-icon-picker__preview" aria-hidden="true"></span>
        <details><summary>图标颜色</summary><ui-color-picker></ui-color-picker></details>
      </div>
      <ui-remix-icon-picker></ui-remix-icon-picker>
    </div>`,
    footer: `<ui-button data-reset variant="ghost">使用默认图标</ui-button><ui-button data-use-remix variant="primary" disabled>使用图标</ui-button>`,
    onClose,
  });
  const picker = bodyEl.querySelector("ui-remix-icon-picker");
  const color = bodyEl.querySelector("ui-color-picker");
  const preview = bodyEl.querySelector(".project-icon-picker__preview");
  const applyRemix = footerEl.querySelector("[data-use-remix]");
  let iconName = current?.kind === "remix" ? current.value : "";
  if (iconName) picker.value = iconName;
  color.value = validColor(current?.color);
  const remixChoice = () => ({ kind: "remix", value: iconName, color: color.value });
  const updateRemix = () => {
    paintProjectIcon(preview, { ...remixChoice(), value: iconName || defaultIcon });
    applyRemix.disabled = !iconName;
  };
  updateRemix();
  const fileInput = bodyEl.querySelector('input[type="file"]');
  const upload = bodyEl.querySelector("[data-upload]");
  const error = bodyEl.querySelector("[data-image-error]");
  const select = (icon) => { onChoose(icon); close(); };
  picker.addEventListener("select", ({ detail }) => { iconName = detail.value; updateRemix(); });
  color.addEventListener("input", updateRemix);
  color.addEventListener("change", updateRemix);
  applyRemix.addEventListener("click", () => { if (iconName) select(remixChoice()); });
  footerEl.querySelector("[data-reset]").addEventListener("click", () => select({ kind: "default" }));
  upload.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const [file] = fileInput.files;
    if (!file) return;
    fileInput.value = "";
    error.hidden = true;
    if (file.size > 16 * 1024 * 1024) {
      error.textContent = "请选择不超过 16 MB 的图片。";
      error.hidden = false;
      return;
    }
    upload.disabled = true;
    try {
      const encoded = await makeProjectImage(file);
      if (root.isConnected) select({ kind: "image", value: encoded, preview: true });
    } catch {
      error.textContent = "无法读取这张图片，请选择受支持的图像文件。";
      error.hidden = false;
    } finally {
      upload.disabled = false;
    }
  });
  picker.querySelector("ui-input").focus();
  return close;
}
