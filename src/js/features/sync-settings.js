import { bindSettingsSearch, settingsRow, settingsSearch, settingsSection } from "my-tauri-ui-kit/src/components/settings-layout.js";
import { config } from "../core/config.js";
import { bindTags, renderTags } from "./sync-tags.js";

export { settingsSearch as titlebarActions };

const toggleOptions = [{ value: "off", label: "关闭" }, { value: "on", label: "开启" }];

function toggleRow(name, attributes) {
  return settingsRow(name, `<ui-segmented-control ${attributes} aria-label="${name}"></ui-segmented-control>`);
}

function retentionRow(name, label, { placeholder, min, max, description }) {
  return settingsRow(label, `
    <div class="sync-retention-control">
      <ui-stepper id="sync-${name}-retention-field" variant="arrows" min="${min}" max="${max}" placeholder="${placeholder}" disabled></ui-stepper>
      <p id="sync-${name}-retention-feedback" class="sync-settings-feedback" role="status" hidden></p>
    </div>`, { forId: `sync-${name}-retention`, description });
}

export function render() {
  return `<div id="sync-settings-page" class="ui-settings-layout">
    ${settingsSection("自动刷新", [
      toggleRow("自动刷新同步状态", 'id="enable-sync-status-refresh"'),
      toggleRow("定时刷新", 'data-refresh-trigger="interval"'),
      toggleRow("切换到主页时刷新", 'data-refresh-trigger="home"'),
      toggleRow("程序启动时刷新", 'data-refresh-trigger="startup"'),
      settingsRow("检查间隔（分钟）", '<ui-stepper id="sync-status-interval-field" min="1" max="1440" step="1"></ui-stepper>', { forId: "sync-status-interval" }),
    ].join(""), "可组合选择刷新时机。是否参与及检查方式由各项目设置决定。")}
    ${settingsSection("同步通知", [
      toggleRow("右上角弹窗消息", 'data-sync-setting="syncNotifications"'),
      toggleRow("同步提示音", 'data-sync-setting="syncSounds"'),
    ].join(""), "手动同步和自动同步完成时生效。")}
    ${settingsSection("记录与回收", [
      retentionRow("log", "同步日志保留条数", { placeholder: 100, min: 1, max: 0xffffffff, description: "按项目保留。调低条数会立即清理较早的日志。" }),
      retentionRow("trash", "远端回收区保留月数", { placeholder: 3, min: 0, max: 1200, description: "到期文件会被永久清理。填 0 停止自动清理。" }),
    ].join(""), "离开输入框或按 Enter 时自动保存。")}
    ${settingsSection("标签管理", settingsRow("项目标签", renderTags(), { wide: true, description: "新建标签，或为所有使用该标签的项目统一改名和移除。" }))}
    ${settingsSection("存储", settingsRow("同步数据库", `
      <ui-button id="open-sync-database-dir" variant="secondary" size="sm">
        <i slot="icon" class="ri-folder-open-line" aria-hidden="true"></i>打开数据库目录
      </ui-button>
      <p id="sync-database-feedback" class="sync-settings-feedback" role="status" hidden></p>
    `, { description: "项目配置和日志保存在应用的 sync.sqlite3 中。文件基线和哈希缓存位于各项目的 .gogosync/state.sqlite3。" }))}
  </div>`;
}


function bindRetention(core, { name, resource, argument }) {
  const field = document.getElementById(`sync-${name}-retention-field`);
  const feedback = document.getElementById(`sync-${name}-retention-feedback`);
  const input = field.querySelector("input");
  input.id = `sync-${name}-retention`;
  input.setAttribute("aria-describedby", feedback.id);
  const min = Number(input.min);
  const max = Number(input.max);
  let savedValue;
  const message = (text) => {
    feedback.textContent = text;
    feedback.hidden = !text;
  };
  if (!core) {
    message(`请在桌面应用中设置${resource}。`);
    return;
  }
  core.invoke(`get_sync_${name}_retention`).then((value) => {
    savedValue = value;
    field.value = value;
    field.disabled = false;
  }).catch((error) => message(String(error)));

  async function saveRetention() {
    if (field.disabled) return;
    const raw = input.value;
    const value = Number(raw);
    if (!raw || !Number.isInteger(value) || value < min || value > max) {
      message(`请输入 ${min} 到 ${max.toLocaleString("zh-CN")} 之间的整数。`);
      return;
    }
    message("");
    if (value === savedValue) return;
    field.disabled = true;
    try {
      await core.invoke(`set_sync_${name}_retention`, { [argument]: value });
      savedValue = value;
    } catch (error) {
      message(String(error));
    } finally {
      field.disabled = false;
    }
  }
  field.addEventListener("focusout", (event) => {
    if (!field.contains(event.relatedTarget)) void saveRetention();
  });
  field.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    void saveRetention();
  });
}

export function bindEvents() {
  const root = document.getElementById("sync-settings-page");
  bindSettingsSearch(root, document.querySelector("#titlebar-actions [data-settings-search]"));
  const settings = config.get();
  for (const toggle of root.querySelectorAll("ui-segmented-control")) toggle.options = toggleOptions;
  for (const toggle of root.querySelectorAll("[data-sync-setting]")) {
    const key = toggle.dataset.syncSetting;
    toggle.value = settings[key] ? "on" : "off";
    toggle.addEventListener("change", () => config.set(key, toggle.value === "on", { immediate: true }));
  }
  const triggers = [...root.querySelectorAll("[data-refresh-trigger]")];
  const enabled = document.getElementById("enable-sync-status-refresh");
  const interval = document.getElementById("sync-status-interval-field");
  const intervalInput = interval.querySelector("input");
  intervalInput.id = "sync-status-interval";
  interval.value = settings.syncStatusIntervalMinutes;
  function showTriggers({ syncStatusRefreshTriggers: selected, syncStatusRefreshEnabled: active }) {
    enabled.value = active ? "on" : "off";
    for (const toggle of triggers) {
      toggle.value = selected.includes(toggle.dataset.refreshTrigger) ? "on" : "off";
      toggle.toggleAttribute("disabled", !active);
    }
    interval.disabled = !active || !selected.includes("interval");
  }
  showTriggers(settings);
  for (const toggle of triggers) {
    toggle.addEventListener("change", () => {
      config.set("syncStatusRefreshTriggers", triggers.filter((option) => option.value === "on").map((option) => option.dataset.refreshTrigger), { immediate: true });
      showTriggers(config.get());
    });
  }
  enabled.addEventListener("change", () => {
    const active = enabled.value === "on";
    const patch = { syncStatusRefreshEnabled: active };
    if (active && !config.get().syncStatusRefreshTriggers.length) patch.syncStatusRefreshTriggers = ["interval"];
    config.patch(patch, { immediate: true });
    showTriggers(config.get());
  });
  interval.addEventListener("input", () => {
    const minutes = interval.value;
    if (Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440) {
      config.set("syncStatusIntervalMinutes", minutes);
    }
  });
  intervalInput.addEventListener("blur", () => { interval.value = config.get().syncStatusIntervalMinutes; });
  const button = document.getElementById("open-sync-database-dir");
  const feedback = document.getElementById("sync-database-feedback");
  const core = window.__TAURI__?.core;
  bindTags(core);
  bindRetention(core, { name: "log", resource: "日志保留条数", argument: "limit" });
  bindRetention(core, { name: "trash", resource: "回收区保留月数", argument: "months" });
  if (!core) {
    button.setAttribute("disabled", "");
    feedback.textContent = "请在桌面应用中打开数据库目录。";
    feedback.hidden = false;
    return;
  }
  button.addEventListener("click", async () => {
    button.setAttribute("disabled", "");
    feedback.hidden = true;
    try {
      await core.invoke("open_sync_database_dir");
    } catch (error) {
      feedback.textContent = String(error);
      feedback.hidden = false;
    } finally {
      button.removeAttribute("disabled");
    }
  });
}
