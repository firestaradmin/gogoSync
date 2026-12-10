// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // 在 Linux 上按需处理 WebKitGTK + NVIDIA 显式同步兼容问题
    // 参考: https://github.com/tauri-apps/tauri/issues/9394
    #[cfg(target_os = "linux")]
    {
        // 不无条件覆盖 GDK_BACKEND，尊重用户与桌面会话的默认后端选择（X11 / Wayland）
        if should_disable_explicit_sync() {
            // 设置环境变量，对整个进程生效
            std::env::set_var("__NV_DISABLE_EXPLICIT_SYNC", "1");
            eprintln!("[Wayland] 已禁用 NVIDIA 显式同步以兼容 WebKitGTK");
        }
    }
    gogosync_lib::run()
}

/// 检测是否需要禁用 NVIDIA 显式同步
#[cfg(target_os = "linux")]
fn should_disable_explicit_sync() -> bool {
    // 1. 检查是否在 Wayland 会话中
    let is_wayland = std::env::var("XDG_SESSION_TYPE")
        .map(|v| v == "wayland")
        .unwrap_or(false);

    // 2. 检查是否存在 NVIDIA 驱动（通过设备文件或驱动信息）
    let has_nvidia = std::path::Path::new("/proc/driver/nvidia").exists()
        || std::env::var("NVIDIA_VISIBLE_DEVICES").is_ok();

    // 3. 如果用户已经手动设置了，尊重用户的选择，不再覆盖
    let user_explicitly_set = std::env::var("__NV_DISABLE_EXPLICIT_SYNC").is_ok();

    // 4. 只有在 Wayland + NVIDIA 且用户未手动设置的情况下才启用
    is_wayland && has_nvidia && !user_explicitly_set
}
