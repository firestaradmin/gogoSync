import { config } from "../core/config.js";
import { bindTags, renderTags } from "./sync-tags.js";

export function render() {
  return `
    <ui-panel heading="自动刷新同步状态设置" desc="可组合选择刷新时机。是否参与及检查方式由各项目设置决定。">
      <div class="sync-status-settings">
        <ui-switch id="enable-sync-status-refresh" label="自动刷新同步状态"></ui-switch>
        <div class="sync-status-options" role="group" aria-label="自动刷新时机">
          <ui-checkbox data-refresh-trigger="interval" label="定时刷新"></ui-checkbox>
          <ui-checkbox data-refresh-trigger="home" label="切换到主页时刷新"></ui-checkbox>
          <ui-checkbox data-refresh-trigger="startup" label="程序启动时刷新"></ui-checkbox>
        </div>
        <label class="sync-status-interval" for="sync-status-interval">检查间隔（分钟）
          <ui-stepper id="sync-status-interval-field" min="1" max="1440" step="1"></ui-stepper>
        </label>
      </div>
    </ui-panel>
    ${renderTags()}
    <ui-panel heading="同步通知" desc="手动同步和自动同步完成时，可分别开启右上角通知和提示音。">
      <div class="sync-notification-settings">
        <ui-switch data-sync-setting="syncNotifications" label="右上角弹窗消息"></ui-switch>
        <ui-switch data-sync-setting="syncSounds" label="同步提示音"></ui-switch>
      </div>
    </ui-panel>
    <ui-panel heading="同步日志" desc="为本机每个项目保留最近的同步记录。调低条数会立即清理较早的日志。">
      <div class="sync-log-settings">
        <label for="sync-log-retention">每个项目保留条数
          <ui-input id="sync-log-retention-field" type="number" placeholder="100" disabled></ui-input>
        </label>
        <ui-button id="save-sync-log-retention" variant="primary" disabled>保存</ui-button>
        <p id="sync-log-retention-feedback" role="status" hidden></p>
      </div>
    </ui-panel>
    <ui-panel heading="远端回收区" desc="程序运行时会检查各项目的回收区，并永久清理超过保留期的文件。填 0 停止自动清理。">
      <div class="sync-log-settings">
        <label for="sync-trash-retention">保留月数
          <ui-input id="sync-trash-retention-field" type="number" placeholder="3" disabled></ui-input>
        </label>
        <ui-button id="save-sync-trash-retention" variant="primary" disabled>保存</ui-button>
        <p id="sync-trash-retention-feedback" role="status" hidden></p>
      </div>
    </ui-panel>
    <ui-panel heading="同步数据库" desc="项目配置和日志保存在应用的 sync.sqlite3 中。文件基线和哈希缓存位于各项目的 .gogosync/state.sqlite3。">
      <ui-button id="open-sync-database-dir" variant="secondary">
        <i slot="icon" class="ri-folder-open-line" aria-hidden="true"></i>打开数据库目录
      </ui-button>
      <p id="sync-database-feedback" role="status" hidden></p>
    </ui-panel>
  `;
}

function bindRetention(core, { name, resource, argument, min, max, saved }) {
  const field = document.getElementById(`sync-${name}-retention-field`);
  const save = document.getElementById(`save-sync-${name}-retention`);
  const feedback = document.getElementById(`sync-${name}-retention-feedback`);
  field.querySelector("input").id = `sync-${name}-retention`;
  const message = (text) => {
    feedback.textContent = text;
    feedback.hidden = !text;
  };
  if (!core) {
    message(`请在桌面应用中设置${resource}。`);
    return;
  }
  core.invoke(`get_sync_${name}_retention`).then((value) => {
    field.value = String(value);
    field.disabled = false;
    save.disabled = false;
  }).catch((error) => message(String(error)));

  async function saveRetention() {
    if (save.disabled) return;
    const raw = String(field.value).trim();
    const value = Number(raw);
    if (!raw || !Number.isInteger(value) || value < min || value > max) {
      message(`请输入 ${min} 到 ${max.toLocaleString("zh-CN")} 之间的整数。`);
      field.focus();
      return;
    }
    field.disabled = true;
    save.disabled = true;
    try {
      await core.invoke(`set_sync_${name}_retention`, { [argument]: value });
      message(saved(value));
    } catch (error) {
      message(String(error));
    } finally {
      field.disabled = false;
      save.disabled = false;
    }
  }
  save.addEventListener("click", saveRetention);
  field.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) saveRetention();
  });
}

export function bindEvents() {
  const settings = config.get();
  for (const toggle of document.querySelectorAll("[data-sync-setting]")) {
    const key = toggle.dataset.syncSetting;
    toggle.checked = settings[key];
    toggle.addEventListener("change", () => config.set(key, toggle.checked, { immediate: true }));
  }
  const triggers = [...document.querySelectorAll("[data-refresh-trigger]")];
  const enabled = document.getElementById("enable-sync-status-refresh");
  const interval = document.getElementById("sync-status-interval-field");
  const intervalInput = interval.querySelector("input");
  intervalInput.id = "sync-status-interval";
  interval.value = settings.syncStatusIntervalMinutes;
  function showTriggers({ syncStatusRefreshTriggers: selected, syncStatusRefreshEnabled: active }) {
    enabled.checked = active;
    for (const checkbox of triggers) {
      checkbox.checked = selected.includes(checkbox.dataset.refreshTrigger);
      checkbox.disabled = !active;
    }
    interval.disabled = !active || !selected.includes("interval");
  }
  showTriggers(settings);
  for (const checkbox of triggers) {
    checkbox.addEventListener("change", (event) => {
      if (event.target !== checkbox) return;
      config.set("syncStatusRefreshTriggers", triggers.filter((option) => option.checked).map((option) => option.dataset.refreshTrigger), { immediate: true });
      showTriggers(config.get());
    });
  }
  enabled.addEventListener("change", (event) => {
    if (event.target !== enabled) return;
    const patch = { syncStatusRefreshEnabled: enabled.checked };
    if (enabled.checked && !config.get().syncStatusRefreshTriggers.length) patch.syncStatusRefreshTriggers = ["interval"];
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
  bindRetention(core, {
    name: "log", resource: "日志保留条数", argument: "limit", min: 1, max: 0xffffffff,
    saved: (limit) => `已保存。每个项目保留最近 ${limit} 条日志。`,
  });
  bindRetention(core, {
    name: "trash", resource: "回收区保留月数", argument: "months", min: 0, max: 1200,
    saved: (months) => months ? `已保存。远端回收区保留 ${months} 个月。` : "已停止自动清理远端回收区。",
  });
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
