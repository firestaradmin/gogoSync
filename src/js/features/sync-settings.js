import { config } from "../core/config.js";

export function render() {
  return `
    <ui-panel heading="同步状态" desc="定时读取目录和文件元数据，发现可能的变更。卡片上的刷新按钮可核对文件内容。">
      <div class="sync-status-settings">
        <ui-switch data-sync-setting="autoRefreshSyncStatus" label="自动更新状态"></ui-switch>
        <label for="sync-status-interval">检查间隔（分钟）
          <ui-stepper id="sync-status-interval-field" min="1" max="1440" step="1"></ui-stepper>
        </label>
      </div>
    </ui-panel>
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
    <ui-panel heading="同步数据库" desc="项目配置和本机的同步记录保存在 sync.sqlite3 中。">
      <ui-button id="open-sync-database-dir" variant="secondary">
        <i slot="icon" class="ri-folder-open-line" aria-hidden="true"></i>打开数据库目录
      </ui-button>
      <p id="sync-database-feedback" role="status" hidden></p>
    </ui-panel>
  `;
}

export function bindEvents() {
  const settings = config.get();
  for (const toggle of document.querySelectorAll("[data-sync-setting]")) {
    const key = toggle.dataset.syncSetting;
    toggle.checked = settings[key];
    toggle.addEventListener("change", () => config.set(key, toggle.checked, { immediate: true }));
  }
  const autoRefresh = document.querySelector('[data-sync-setting="autoRefreshSyncStatus"]');
  const interval = document.getElementById("sync-status-interval-field");
  const intervalInput = interval.querySelector("input");
  intervalInput.id = "sync-status-interval";
  interval.value = settings.syncStatusIntervalMinutes;
  interval.disabled = !autoRefresh.checked;
  autoRefresh.addEventListener("change", () => { interval.disabled = !autoRefresh.checked; });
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
  const retention = document.getElementById("sync-log-retention-field");
  const save = document.getElementById("save-sync-log-retention");
  const logFeedback = document.getElementById("sync-log-retention-feedback");
  retention.querySelector("input").id = "sync-log-retention";
  const showLogFeedback = (text) => {
    logFeedback.textContent = text;
    logFeedback.hidden = !text;
  };
  if (!core) {
    button.setAttribute("disabled", "");
    feedback.textContent = "请在桌面应用中打开数据库目录。";
    feedback.hidden = false;
    showLogFeedback("请在桌面应用中设置日志保留条数。");
    return;
  }
  core.invoke("get_sync_log_retention").then((limit) => {
    retention.value = String(limit);
    retention.disabled = false;
    save.disabled = false;
  }).catch((error) => showLogFeedback(String(error)));

  async function saveRetention() {
    if (save.disabled) return;
    const limit = Number(retention.value);
    if (!Number.isInteger(limit) || limit < 1 || limit > 0xffffffff) {
      showLogFeedback("请输入 1 到 4,294,967,295 之间的整数。");
      retention.focus();
      return;
    }
    retention.disabled = true;
    save.disabled = true;
    try {
      await core.invoke("set_sync_log_retention", { limit });
      showLogFeedback(`已保存。每个项目保留最近 ${limit} 条日志。`);
    } catch (error) {
      showLogFeedback(String(error));
    } finally {
      retention.disabled = false;
      save.disabled = false;
    }
  }
  save.addEventListener("click", saveRetention);
  retention.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) saveRetention();
  });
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
