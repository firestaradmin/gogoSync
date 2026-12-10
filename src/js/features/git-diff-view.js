/**
 * git-diff-view — 统一差异解析与行号高亮渲染器（改动片段 / 全文）。
 * 供 GitChangesPanel 与 GitHistoryGraph 共用。
 */

function el(tag, className = "", text = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== "") node.textContent = text;
  return node;
}

/**
 * 解析 unified diff 文本为结构化行列表。
 */
export function parseUnifiedDiff(rawText) {
  if (!rawText) return [];
  const lines = String(rawText).replace(/\r\n/g, "\n").split("\n");
  const result = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i === lines.length - 1 && line === "") continue;

    const hunkMatch = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(line);
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      inHunk = true;
      const ctx = hunkMatch[3]?.trim();
      result.push({
        type: "hunk",
        oldNum: "",
        newNum: "",
        sign: "",
        text: ctx ? `@@ ${ctx} · 第 ${newLine} 行 @@` : `@@ 第 ${newLine} 行 @@`,
      });
      continue;
    }

    if (!inHunk) {
      if (
        line.startsWith("diff --git ")
        || line.startsWith("index ")
        || line.startsWith("--- ")
        || line.startsWith("+++ ")
        || line.startsWith("new file mode")
        || line.startsWith("deleted file mode")
        || line.startsWith("old mode")
        || line.startsWith("new mode")
      ) {
        if (line.startsWith("diff --git ")) {
          const pathMatch = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
          if (pathMatch) {
            result.push({ type: "meta", oldNum: "", newNum: "", sign: "", text: pathMatch[2] });
          }
        }
        continue;
      }
      if (line.startsWith("Binary files ")) {
        result.push({ type: "meta", oldNum: "", newNum: "", sign: "", text: "二进制文件，不支持文本差异预览。" });
        continue;
      }
      result.push({ type: "meta", oldNum: "", newNum: "", sign: "", text: line });
      continue;
    }

    if (line.startsWith("+")) {
      result.push({ type: "add", oldNum: "", newNum: String(newLine++), sign: "+", text: line.slice(1) });
    } else if (line.startsWith("-")) {
      result.push({ type: "del", oldNum: String(oldLine++), newNum: "", sign: "−", text: line.slice(1) });
    } else if (line.startsWith("\\ No newline")) {
      result.push({ type: "meta", oldNum: "", newNum: "", sign: "", text: "文件末尾无换行符" });
    } else {
      const content = line.startsWith(" ") ? line.slice(1) : line;
      result.push({ type: "ctx", oldNum: String(oldLine++), newNum: String(newLine++), sign: "", text: content });
    }
  }
  return result;
}

/** 渲染带行号的差异视图 DOM。 */
export function renderUnifiedDiff(rawText, { truncated = false, emptyText = "没有可显示的文本差异。" } = {}) {
  const rows = parseUnifiedDiff(rawText);
  if (!rows.length) {
    return el("p", "gs-diff__empty", emptyText);
  }
  const code = el("div", "gs-diff__code");
  code.tabIndex = 0;
  code.setAttribute("role", "region");
  code.setAttribute("aria-label", "文件差异内容");

  const fragment = document.createDocumentFragment();
  for (const row of rows) {
    const line = document.createElement("div");
    line.className = `gs-diff__line gs-diff__line--${row.type}`;
    const c1 = el("span", "gs-diff__num", row.oldNum);
    const c2 = el("span", "gs-diff__num", row.newNum);
    const c3 = el("span", "gs-diff__sign", row.sign);
    const c4 = el("span", "gs-diff__text", row.text);
    line.append(c1, c2, c3, c4);
    fragment.append(line);
  }
  code.append(fragment);

  if (!truncated) return code;
  const wrap = el("div", "gs-diff__wrap");
  wrap.append(code, el("p", "gs-diff__notice", "差异内容较长，仅显示开头部分。"));
  return wrap;
}

/** 渲染带行号的全文预览 DOM。 */
export function renderFullFilePreview(result, fileName = "") {
  if (!result) return el("p", "gs-diff__empty", "无法读取文件内容。");
  if (result.kind === "image") {
    const wrap = el("div", "gs-diff__image-wrap");
    const img = document.createElement("img");
    img.className = "gs-diff__image";
    img.alt = fileName;
    img.src = `data:${result.mime};base64,${result.data}`;
    wrap.append(img);
    return wrap;
  }
  if (result.kind !== "text") {
    return el("p", "gs-diff__empty", "此文件不是文本或常见图片格式，暂不支持全文预览。");
  }
  const lines = String(result.content ?? "").replace(/\r\n/g, "\n").split("\n");
  const code = el("div", "gs-diff__code gs-diff__code--full");
  code.tabIndex = 0;
  code.setAttribute("role", "region");
  code.setAttribute("aria-label", "文件全文内容");
  const fragment = document.createDocumentFragment();
  lines.forEach((text, idx) => {
    const line = document.createElement("div");
    line.className = "gs-diff__line gs-diff__line--ctx";
    line.append(
      el("span", "gs-diff__num", String(idx + 1)),
      el("span", "gs-diff__text", text),
    );
    fragment.append(line);
  });
  code.append(fragment);
  if (!result.truncated) return code;
  const wrap = el("div", "gs-diff__wrap");
  wrap.append(code, el("p", "gs-diff__notice", "仅显示文件开头的 256 KiB。"));
  return wrap;
}
