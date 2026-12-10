mod file_inspection;
mod file_toolbox;
mod sync;
mod tool_images;
use sync::git_projects;
#[cfg(desktop)]
#[path = "../../my-tauri-ui-kit/templates/window-tray/tray.rs"]
mod tray;
use sync::PROJECT_OPERATIONS;
use sync::backup as backup_profile;
#[path = "../../my-tauri-ui-kit/templates/config-backup/backup.rs"]
mod config_backup;
#[path = "../../my-tauri-ui-kit/templates/config-backup/webdav.rs"]
mod backup_webdav;
#[path = "../../my-tauri-ui-kit/templates/windows-startup/startup.rs"]
mod startup;
#[cfg(windows)]
#[path = "../../my-tauri-ui-kit/templates/github-release/updater.rs"]
mod updates;

use std::fs;
use tauri::Manager;
use tauri_plugin_window_state::StateFlags;

const SETTINGS_FILE: &str = "settings.json";

fn settings_path(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to get app data dir: {e}"))?;
    fs::create_dir_all(&dir).map_err(|e| format!("failed to create app data dir: {e}"))?;
    Ok(dir.join(SETTINGS_FILE))
}

#[tauri::command]
fn load_settings(app: tauri::AppHandle) -> Result<String, String> {
    let path = settings_path(&app)?;
    match fs::read_to_string(&path) {
        Ok(content) => Ok(content),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("failed to read settings: {e}")),
    }
}

#[tauri::command]
fn save_settings(app: tauri::AppHandle, settings: String) -> Result<(), String> {
    let _operation = sync::PROJECT_OPERATIONS
        .try_read()
        .map_err(|_| "配置正在恢复或应用正在更新")?;
    let path = settings_path(&app)?;
    serde_json::from_str::<serde_json::Value>(&settings)
        .map_err(|e| format!("settings is not valid JSON: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    let backup = path.with_extension("json.bak");
    fs::write(&tmp, settings).map_err(|e| format!("failed to write temporary settings: {e}"))?;
    if path.exists() {
        let _ = fs::remove_file(&backup);
        fs::rename(&path, &backup).map_err(|e| format!("failed to stage settings backup: {e}"))?;
    }
    if let Err(err) = fs::rename(&tmp, &path) {
        let _ = fs::rename(&backup, &path);
        return Err(format!("failed to replace settings: {err}"));
    }
    let _ = fs::remove_file(&backup);
    crate::config_backup::changed(&app);
    Ok(())
}

#[tauri::command]
fn save_wallpaper(
    app: tauri::AppHandle,
    data: Vec<u8>,
    extension: String,
    old_name: Option<String>,
) -> Result<String, String> {
    let _operation = sync::PROJECT_OPERATIONS
        .try_read()
        .map_err(|_| "配置正在恢复或应用正在更新")?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to get app data dir: {e}"))?
        .join("wallpapers");
    fs::create_dir_all(&dir).map_err(|e| format!("failed to create wallpaper dir: {e}"))?;
    let ext = extension
        .trim_start_matches('.')
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect::<String>();
    let ext = if ext.is_empty() {
        "img".to_string()
    } else {
        ext
    };
    let name = format!(
        "wallpaper-{}.{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis(),
        ext
    );
    fs::write(dir.join(&name), data).map_err(|e| format!("failed to save wallpaper: {e}"))?;
    if let Some(old) =
        old_name.filter(|name| !name.is_empty() && !name.contains('/') && !name.contains('\\'))
    {
        if old != name {
            let _ = fs::remove_file(dir.join(old));
        }
    }
    Ok(name)
}

#[tauri::command]
fn delete_wallpaper(app: tauri::AppHandle, name: String) -> Result<(), String> {
    let _operation = sync::PROJECT_OPERATIONS
        .try_read()
        .map_err(|_| "配置正在恢复或应用正在更新")?;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to get app data dir: {e}"))?
        .join("wallpapers");
    if !name.contains('/') && !name.contains('\\') {
        let _ = fs::remove_file(dir.join(name));
    }
    Ok(())
}

#[tauri::command]
fn resolve_wallpaper(app: tauri::AppHandle, name: String) -> Result<String, String> {
    if name.contains('/') || name.contains('\\') {
        return Err("invalid wallpaper name".into());
    }
    let path = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("failed to get app data dir: {e}"))?
        .join("wallpapers")
        .join(name);
    if !path.is_file() {
        return Err("wallpaper not found".into());
    }
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
fn greet(name: &str) -> String {
    format!("Hello, {}! You've been greeted from Rust!", name)
}

/// 在系统文件管理器中显示 settings.json 所在目录
#[tauri::command]
fn open_settings_dir(app: tauri::AppHandle) -> Result<(), String> {
    let path = settings_path(&app)?;
    let dir = path
        .parent()
        .ok_or_else(|| "failed to get settings dir".to_string())?;
    tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|error| error.to_string())
}

#[tauri::command]
fn is_debug_build() -> bool {
    cfg!(debug_assertions) || tauri::is_dev()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if cfg!(windows) && args.iter().skip(1).any(|arg| arg == startup::STARTUP_ARGUMENT) {
                return;
            }
            if let Err(error) = tray::reveal_main_window(app.clone()) {
                eprintln!("[single-instance] {error}");
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .on_window_event(tray::keep_main_window);
    #[cfg(windows)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::UpdateState::default());
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(file_inspection::DiskUsageState::default())
        // 仅恢复/保存窗口位置，不保存尺寸与装饰状态：
        // - 尺寸：由下方 setup 每次强制为默认值，避免历史尺寸越变越大
        // - 装饰：始终跟随 tauri.conf.json 的 decorations:false（自定义标题栏），
        //   避免恢复出原生标题栏
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::POSITION)
                .with_denylist(&["tray-popup"])
                .build(),
        )
        .setup(|app| {
            let store = sync::SyncStore::new(&app.path().app_data_dir()?)
                .map_err(|error| std::io::Error::other(format!("{error:#}")))?;
            app.manage(store);
            app.manage(config_backup::BackupState::default());
            config_backup::start(app.handle().clone())?;
            sync::start_scheduler(app.handle().clone())
                .map_err(|error| std::io::Error::other(format!("{error:#}")))?;
            git_projects::sync_state::start_scheduler(app.handle().clone())
                .map_err(|error| std::io::Error::other(format!("{error:#}")))?;
            // 所有平台均使用自定义标题栏（tauri.conf.json 中 decorations: false）。
            // Linux 下由组件自研拖拽（startDragging）移动窗口，与 clash-verge-rev 方案一致，
            // 避免 Tauri 在 Wayland 上原生标题栏的兼容问题。
            //
            // Windows：补回 Aero Snap 所需窗口样式（拖到屏幕顶/边触发系统半屏/最大化）
            #[cfg(target_os = "windows")]
            enable_window_snap(app.handle());
            #[cfg(desktop)]
            {
                let tray_ready = match tray::setup(
                    app.handle(),
                    &[("tray-sync-all-requested", "同步所有项目")],
                    Some("tray-popup.html"),
                ) {
                    Ok(()) => true,
                    Err(error) => {
                        eprintln!("[tray] 无法创建系统托盘：{error}");
                        false
                    }
                };
                if !tray_ready
                    || !startup::should_start_silently(|| load_settings(app.handle().clone()))
                {
                    tray::reveal_main_window(app.handle().clone())?;
                }
            }
            #[cfg(not(desktop))]
            if let Some(window) = app.get_webview_window("main") {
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
            is_debug_build,
            config_backup::get_backup_settings,
            config_backup::save_backup_settings,
            config_backup::list_config_backups,
            config_backup::create_config_backup,
            config_backup::restore_config_backup,
            config_backup::export_config_backup,
            config_backup::import_config_backup,
            config_backup::pick_config_backup_directory,
            startup::get_startup_enabled,
            #[cfg(desktop)]
            tray::tray_available,
            #[cfg(desktop)]
            tray::hide_main_window,
            #[cfg(desktop)]
            tray::reveal_main_window,
            #[cfg(desktop)]
            tray::hide_tray_popup,
            #[cfg(desktop)]
            quit_application,
            #[cfg(desktop)]
            notify_tray_sync_result,
            #[cfg(windows)]
            startup::set_startup_enabled,
            updates_supported,
            #[cfg(windows)]
            updates::check_update,
            #[cfg(windows)]
            updates::download_update,
            #[cfg(windows)]
            updates::install_update,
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

#[cfg(desktop)]
#[tauri::command]
fn quit_application(app: tauri::AppHandle) -> Result<(), String> {
    tray::quit_when_idle(app, &PROJECT_OPERATIONS)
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
    return updates::configured(&app);
    #[cfg(not(windows))]
    {
        let _ = app;
        false
    }
}

/// Windows：为无边框窗口补回 Aero Snap 所需的窗口样式。
///
/// `decorations: false` 会剥掉 `WS_THICKFRAME`/`WS_MAXIMIZEBOX`，而系统 Snap
/// （拖到屏幕顶=最大化、左右缘=半屏、Win+方向键）在原生移动循环里是按这些
/// 样式门控的——不补样式则 `startDragging()` 只能移动窗口、不会触发 snap
/// （见 tauri#2665）。补回样式后，前端组件自研拖拽（utils/window-drag.js →
/// startDragging → WM_NCLBUTTONDOWN/HTCAPTION 模态循环）自动获得完整 snap。
/// 拖拽区仍是 WebView 客户区，不引入非客户区吞事件问题。
///
/// 注：若实测窗口外缘出现 DWM 1px 边框线（Win10 上 WS_THICKFRAME 的副作用），
/// 可再加 `DwmSetWindowAttribute(DWMWA_NCRENDERING_POLICY, DWMNCRP_DISABLED)`
/// 隐藏（需补 `Win32_Graphics_Dwm` feature）。
#[cfg(target_os = "windows")]
fn enable_window_snap(app: &tauri::AppHandle) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_STYLE, SWP_FRAMECHANGED,
        SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_MAXIMIZEBOX, WS_MINIMIZEBOX, WS_THICKFRAME,
    };
    let Some(win) = app.get_webview_window("main") else {
        return;
    };
    let Ok(hwnd) = win.hwnd() else {
        return;
    };
    let hwnd = hwnd.0 as _; // tauri HWND → windows-sys HWND（适配 isize/*mut c_void 差异）
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE);
        SetWindowLongPtrW(
            hwnd,
            GWL_STYLE,
            style | ((WS_THICKFRAME | WS_MAXIMIZEBOX | WS_MINIMIZEBOX) as isize),
        );
        // 通知系统窗口样式已变更（否则样式修改不生效）
        SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            0,
            0,
            0,
            0,
            SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
        );
    }
}
