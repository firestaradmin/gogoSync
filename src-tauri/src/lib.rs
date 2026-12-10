mod file_inspection;
mod file_toolbox;
mod sync;
mod tool_images;

use std::sync::Arc;

use my_tauri_ui_kit_core::{
    tauri_shell::{
        self,
        backup::{self as config_backup, BackupState},
        desktop::{self, TrayConfig},
        startup, CapabilityStatus, ShellHooks, ShellState,
    },
    KitError, KitResult,
};
use sync::git_projects;
use tauri::Manager;

struct GogoSyncShellHooks;

impl ShellHooks for GogoSyncShellHooks {
    fn acquire_mutation_guard(&self) -> KitResult<Box<dyn Send + Sync>> {
        let guard = sync::PROJECT_OPERATIONS
            .try_read()
            .map_err(|_| KitError::busy("配置正在恢复或应用正在更新"))?;
        Ok(Box::new(guard))
    }

    fn acquire_exclusive_operation(&self) -> KitResult<Box<dyn Send + Sync>> {
        let guard = sync::PROJECT_OPERATIONS
            .try_write()
            .map_err(|_| KitError::busy("同步、工具箱或后台任务正在执行，请完成后再试"))?;
        Ok(Box::new(guard))
    }

    fn on_settings_changed(&self, app: &tauri::AppHandle) {
        config_backup::changed(app);
    }

    fn native_drag_available(&self) -> CapabilityStatus {
        #[cfg(windows)]
        {
            CapabilityStatus::available()
        }
        #[cfg(not(windows))]
        {
            CapabilityStatus::unavailable("拖出到系统文件管理器目前仅支持 Windows")
        }
    }

    fn updater_capability(&self, app: &tauri::AppHandle) -> CapabilityStatus {
        #[cfg(windows)]
        {
            tauri_shell::updater::capability_status(app)
        }
        #[cfg(not(windows))]
        {
            let _ = app;
            CapabilityStatus::unavailable("当前平台暂未提供自动更新")
        }
    }
}

fn kit_err_message(err: KitError) -> String {
    err.message
}

#[tauri::command]
async fn load_settings(
    app: tauri::AppHandle,
    state: tauri::State<'_, ShellState>,
) -> Result<String, String> {
    tauri_shell::load_settings(app, state)
        .await
        .map_err(kit_err_message)
}

#[tauri::command]
async fn save_settings(
    app: tauri::AppHandle,
    state: tauri::State<'_, ShellState>,
    settings: String,
) -> Result<(), String> {
    tauri_shell::save_settings(app, state, settings)
        .await
        .map_err(kit_err_message)
}

#[tauri::command]
async fn save_wallpaper(
    app: tauri::AppHandle,
    state: tauri::State<'_, ShellState>,
    data: Vec<u8>,
    extension: String,
    old_name: Option<String>,
) -> Result<String, String> {
    tauri_shell::save_wallpaper(app, state, data, extension, old_name)
        .await
        .map_err(kit_err_message)
}

#[tauri::command]
async fn delete_wallpaper(
    app: tauri::AppHandle,
    state: tauri::State<'_, ShellState>,
    name: String,
) -> Result<(), String> {
    tauri_shell::delete_wallpaper(app, state, name)
        .await
        .map_err(kit_err_message)
}

#[tauri::command]
async fn resolve_wallpaper(app: tauri::AppHandle, name: String) -> Result<String, String> {
    tauri_shell::resolve_wallpaper(app, name)
        .await
        .map_err(kit_err_message)
}

#[tauri::command]
async fn open_settings_dir(
    app: tauri::AppHandle,
    state: tauri::State<'_, ShellState>,
) -> Result<(), String> {
    tauri_shell::open_settings_dir(app, state)
        .await
        .map_err(kit_err_message)
}

#[tauri::command]
fn get_startup_enabled(app: tauri::AppHandle) -> Result<Option<bool>, String> {
    startup::get_startup_enabled(app).map_err(kit_err_message)
}

#[cfg(windows)]
#[tauri::command]
fn set_startup_enabled(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    startup::set_startup_enabled(app, enabled).map_err(kit_err_message)
}

#[cfg(desktop)]
#[tauri::command]
fn hide_main_window(window: tauri::WebviewWindow) -> Result<(), String> {
    desktop::hide_main_window(window).map_err(kit_err_message)
}

#[cfg(desktop)]
#[tauri::command]
fn reveal_main_window(app: tauri::AppHandle) -> Result<(), String> {
    desktop::reveal_main_window(app).map_err(kit_err_message)
}

#[cfg(desktop)]
#[tauri::command]
fn hide_tray_popup(window: tauri::WebviewWindow) -> Result<(), String> {
    desktop::hide_tray_popup(window).map_err(kit_err_message)
}

#[cfg(desktop)]
#[tauri::command]
fn quit_application(
    app: tauri::AppHandle,
    state: tauri::State<'_, ShellState>,
) -> Result<(), String> {
    desktop::quit_application(app, state).map_err(kit_err_message)
}

#[cfg(windows)]
#[tauri::command]
async fn check_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, tauri_shell::updater::UpdateState>,
) -> Result<Option<tauri_shell::updater::UpdateDetails>, String> {
    tauri_shell::updater::check_update(app, state)
        .await
        .map_err(kit_err_message)
}

#[cfg(windows)]
#[tauri::command]
async fn download_update(
    state: tauri::State<'_, tauri_shell::updater::UpdateState>,
    progress: tauri::ipc::Channel<tauri_shell::updater::DownloadProgress>,
) -> Result<(), String> {
    tauri_shell::updater::download_update(state, progress)
        .await
        .map_err(kit_err_message)
}

#[cfg(windows)]
#[tauri::command]
async fn install_update(
    state: tauri::State<'_, tauri_shell::updater::UpdateState>,
    shell: tauri::State<'_, ShellState>,
) -> Result<bool, String> {
    tauri_shell::updater::install_update(state, shell)
        .await
        .map_err(kit_err_message)
}

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

#[cfg(desktop)]
#[tauri::command]
fn notify_tray_sync_result(app: tauri::AppHandle, body: String) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title("gogoSync · 同步所有项目")
        .body(body)
        .show()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn updates_supported(app: tauri::AppHandle) -> bool {
    #[cfg(windows)]
    return tauri_shell::updater::configured(&app);
    #[cfg(not(windows))]
    {
        let _ = app;
        false
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if cfg!(windows)
                && args
                    .iter()
                    .skip(1)
                    .any(|arg| arg == startup::STARTUP_ARGUMENT)
            {
                return;
            }
            if let Err(error) = desktop::focus_main_window(app, desktop::DEFAULT_MAIN_LABEL) {
                eprintln!("[single-instance] {error}");
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .on_window_event(desktop::keep_main_window);
    #[cfg(windows)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(tauri_shell::updater::UpdateState::default());

    builder
        .manage(ShellState::new(Arc::new(GogoSyncShellHooks)))
        .manage(BackupState::new(Arc::new(
            sync::backup::GogoSyncBackupProfile,
        )))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(file_inspection::DiskUsageState::default())
        // 仅恢复/保存窗口位置，不保存尺寸与装饰状态：
        // - 尺寸：由下方 setup 每次强制为默认值，避免历史尺寸越变越大
        // - 装饰：始终跟随 tauri.conf.json 的 decorations:false（自定义标题栏），
        //   避免恢复出原生标题栏
        .plugin(desktop::window_state_plugin(&[desktop::POPUP_LABEL]))
        .setup(|app| {
            let store = sync::SyncStore::new(&app.path().app_data_dir()?)
                .map_err(|error| std::io::Error::other(format!("{error:#}")))?;
            app.manage(store);
            config_backup::start(app.handle().clone())?;
            sync::start_scheduler(app.handle().clone())
                .map_err(|error| std::io::Error::other(format!("{error:#}")))?;
            git_projects::sync_state::start_scheduler(app.handle().clone())
                .map_err(|error| std::io::Error::other(format!("{error:#}")))?;
            // 所有平台均使用自定义标题栏（tauri.conf.json 中 decorations: false）。
            // Windows 下补回 Aero Snap 所需窗口样式（拖到屏幕顶/边触发系统半屏/最大化）。
            desktop::enable_window_snap(app.handle(), desktop::DEFAULT_MAIN_LABEL);
            #[cfg(desktop)]
            {
                let tray_ready = match desktop::setup_tray(
                    app.handle(),
                    TrayConfig {
                        main_label: desktop::DEFAULT_MAIN_LABEL,
                        actions: &[("tray-sync-all-requested", "同步所有项目")],
                        popup_page: Some("tray-popup.html"),
                    },
                ) {
                    Ok(()) => true,
                    Err(error) => {
                        eprintln!(
                            "[tray] 无法创建系统托盘：{}",
                            my_tauri_ui_kit_core::redact_sensitive(&error.to_string())
                        );
                        false
                    }
                };
                let shell_state = app.state::<ShellState>();
                if !tray_ready
                    || !startup::should_start_silently(|| {
                        tauri_shell::load_settings_blocking(app.handle(), &shell_state)
                    })
                {
                    desktop::focus_main_window(app.handle(), desktop::DEFAULT_MAIN_LABEL)?;
                }
            }
            #[cfg(not(desktop))]
            if let Some(window) = app.get_webview_window(desktop::DEFAULT_MAIN_LABEL) {
                window.show()?;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            file_inspection::inspect_hash_files,
            file_inspection::inspect_base64_text,
            file_inspection::inspect_base64_file,
            file_inspection::inspect_disk_scan,
            file_inspection::inspect_disk_page,
            file_inspection::inspect_cancel,
            file_toolbox::file_toolbox_rename,
            file_toolbox::file_toolbox_organize,
            file_toolbox::file_toolbox_execute,
            file_toolbox::file_toolbox_page,
            file_toolbox::file_toolbox_cancel,
            file_toolbox::recovery::file_toolbox_recovery,
            tool_images::tool_images_run,
            tool_images::tool_images_cancel,
            tool_images::tool_images_preview,
            git_projects::list_git_projects,
            git_projects::sync_state::edit_git_project,
            git_projects::sync_state::refresh_git_project,
            git_projects::sync_state::run_git_project_sync,
            git_projects::sync_state::set_git_project_pinned,
            git_projects::add_git_project,
            git_projects::manage_git_project,
            git_projects::read_git_project,
            git_projects::git_project_file,
            git_projects::edit_git_project_files,
            git_projects::drag_git_project_files,
            tauri_shell::is_debug_build,
            tauri_shell::get_platform_capabilities,
            config_backup::get_backup_settings,
            config_backup::save_backup_settings,
            config_backup::list_config_backups,
            config_backup::create_config_backup,
            config_backup::restore_config_backup,
            config_backup::export_config_backup,
            config_backup::import_config_backup,
            config_backup::pick_config_backup_directory,
            get_startup_enabled,
            #[cfg(desktop)]
            desktop::tray_available,
            #[cfg(desktop)]
            hide_main_window,
            #[cfg(desktop)]
            reveal_main_window,
            #[cfg(desktop)]
            hide_tray_popup,
            #[cfg(desktop)]
            quit_application,
            #[cfg(desktop)]
            notify_tray_sync_result,
            #[cfg(windows)]
            set_startup_enabled,
            updates_supported,
            #[cfg(windows)]
            check_update,
            #[cfg(windows)]
            download_update,
            #[cfg(windows)]
            install_update,
            sync::list_sync_projects,
            sync::tags::list_sync_tags,
            sync::tags::edit_sync_tag,
            sync::project_browser::list_sync_project_files,
            sync::project_browser::open_sync_project_directory,
            sync::project_browser::reveal_sync_project_file,
            sync::project_browser::preview_sync_project_file,
            sync::browser_edit::edit_sync_project_files,
            sync::browser_drag::drag_sync_project_files,
            sync::browser_drag::project_file_drop_modifier,
            sync::test_sync_endpoint,
            sync::replace_sync_endpoint_address,
            sync::save_sync_project,
            sync::project_icon::read_sync_project_icon,
            sync::project_files::restore_sync_local_project,
            sync::project_files::redownload_sync_local_project,
            sync::project_files::migrate_sync_local_project,
            sync::project_files::migrate_sync_remote_project,
            sync::project_files::read_sync_ignore,
            sync::project_files::save_sync_ignore,
            sync::pin_sync_project,
            sync::delete_sync_project,
            sync::run_sync_project,
            sync::stop_sync_project,
            sync::refresh_sync_project_status,
            sync::resolve_sync_missing,
            sync::poll_sync_statuses,
            sync::list_sync_logs,
            sync::get_sync_log,
            sync::get_sync_log_retention,
            sync::set_sync_log_retention,
            sync::get_sync_trash_retention,
            sync::set_sync_trash_retention,
            sync::open_sync_local_folder,
            greet,
            load_settings,
            save_settings,
            save_wallpaper,
            delete_wallpaper,
            resolve_wallpaper,
            open_settings_dir
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use my_tauri_ui_kit_core::{
        tauri_shell::{load_settings_from_store, save_settings_to_store},
        JsonConfigStore, KitErrorCode,
    };

    #[test]
    fn shell_hooks_enforce_raii_rw_exclusion_and_settings_recovery() {
        let _serial = sync::GLOBAL_LOCK_TEST_MUTEX
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let hooks = GogoSyncShellHooks;
        let dir = tempfile::tempdir().unwrap();
        let store = JsonConfigStore::new(dir.path().join("settings.json"));

        // 1. 正常保存两版配置并触发 .bak 备份
        save_settings_to_store(&store, &hooks, r#"{"theme":"dark","v":1}"#).unwrap();
        save_settings_to_store(&store, &hooks, r#"{"theme":"light","v":2}"#).unwrap();

        // 2. 模拟主文件损坏，读取自动从 .bak 恢复
        std::fs::write(store.path(), b"{broken-json").unwrap();
        let recovered = load_settings_from_store(&store, &hooks).unwrap();
        assert_eq!(recovered, r#"{"theme":"dark","v":1}"#);

        // 3. RAII 守卫与独占操作双向互斥
        let shared = hooks.acquire_mutation_guard().expect("shared guard");
        assert_eq!(
            hooks.acquire_exclusive_operation().err().unwrap().code,
            KitErrorCode::Busy
        );
        drop(shared);

        let exclusive = hooks
            .acquire_exclusive_operation()
            .expect("exclusive guard");
        assert_eq!(
            hooks.acquire_mutation_guard().err().unwrap().code,
            KitErrorCode::Busy
        );
        assert_eq!(
            save_settings_to_store(&store, &hooks, r#"{"theme":"dark","v":3}"#)
                .unwrap_err()
                .code,
            KitErrorCode::Busy
        );
        drop(exclusive);

        assert!(save_settings_to_store(&store, &hooks, r#"{"theme":"dark","v":3}"#).is_ok());

        // 4. 既有 IPC 错误边界映射：KitError 映射为纯 String 载荷而非 JSON 对象，确保前端 String(error) 可直接展示
        let busy_err = {
            let _exclusive = hooks.acquire_exclusive_operation().unwrap();
            save_settings_to_store(&store, &hooks, r#"{"theme":"dark","v":4}"#)
                .map_err(kit_err_message)
                .unwrap_err()
        };
        let serialized_err = serde_json::to_value(&busy_err).unwrap();
        assert!(serialized_err.is_string(), "expected string error payload, got {serialized_err}");
        assert_eq!(busy_err, "配置正在恢复或应用正在更新");

        let invalid_err = save_settings_to_store(&store, &hooks, "null")
            .map_err(kit_err_message)
            .unwrap_err();
        assert!(serde_json::to_value(&invalid_err).unwrap().is_string());
        assert!(!invalid_err.is_empty());
    }
}
