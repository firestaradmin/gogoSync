use super::*;

#[cfg(windows)]
pub(super) fn wide(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

#[cfg(windows)]
fn volume(path: &Path) -> Option<Vec<u16>> {
    use windows::{core::PCWSTR, Win32::Storage::FileSystem::GetVolumePathNameW};
    let path = wide(path);
    let mut buffer = vec![0; 32768];
    unsafe {
        GetVolumePathNameW(PCWSTR(path.as_ptr()), &mut buffer).ok()?;
    }
    buffer.truncate(buffer.iter().position(|value| *value == 0)?);
    Some(buffer)
}

#[cfg(windows)]
pub(super) fn same_volume(source: &Path, target: &Path) -> bool {
    volume(source)
        .zip(volume(target))
        .is_some_and(|(left, right)| {
            String::from_utf16_lossy(&left).eq_ignore_ascii_case(&String::from_utf16_lossy(&right))
        })
}

#[tauri::command]
pub fn project_file_drop_modifier() -> browser_edit::TransferMode {
    #[cfg(windows)]
    {
        use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_CONTROL, VK_SHIFT};
        if unsafe { GetAsyncKeyState(VK_CONTROL.0.into()) } < 0 {
            return browser_edit::TransferMode::Copy;
        }
        if unsafe { GetAsyncKeyState(VK_SHIFT.0.into()) } < 0 {
            return browser_edit::TransferMode::Move;
        }
    }
    browser_edit::TransferMode::Auto
}

#[cfg(windows)]
fn with_shell_data(
    paths: &[PathBuf],
    use_data: impl FnOnce(&windows::Win32::System::Com::IDataObject) -> Result<()>,
) -> Result<()> {
    use std::ptr::null_mut;
    use windows::core::PCWSTR;
    use windows::Win32::System::{
        Com::{CoTaskMemFree, IDataObject},
        Ole::{OleInitialize, OleUninitialize},
    };
    use windows::Win32::UI::Shell::{
        Common::ITEMIDLIST, ILFindLastID, SHCreateDataObject, SHParseDisplayName,
    };

    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe {
                OleUninitialize();
            }
        }
    }
    struct Pidl(*mut ITEMIDLIST);
    impl Drop for Pidl {
        fn drop(&mut self) {
            unsafe {
                CoTaskMemFree(Some(self.0.cast()));
            }
        }
    }
    fn parse(path: &Path) -> Result<Pidl> {
        let display = path.to_string_lossy();
        let shell_path = if let Some(unc) = display.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{unc}")
        } else {
            display.strip_prefix(r"\\?\").unwrap_or(&display).to_owned()
        };
        let encoded = wide(Path::new(&shell_path));
        let mut pidl = null_mut();
        unsafe {
            SHParseDisplayName(PCWSTR(encoded.as_ptr()), None, &mut pidl, 0, None)?;
        }
        Ok(Pidl(pidl))
    }

    let parent = paths
        .first()
        .and_then(|path| path.parent())
        .context("文件没有共同的上级目录")?;
    if paths.iter().any(|path| path.parent() != Some(parent)) {
        bail!("请选择同一目录里的文件");
    }
    unsafe {
        OleInitialize(None)?;
    }
    let _apartment = Apartment;
    let folder = parse(parent)?;
    let items = paths
        .iter()
        .map(|path| parse(path))
        .collect::<Result<Vec<_>>>()?;
    let children: Vec<*const ITEMIDLIST> = items
        .iter()
        .map(|item| unsafe { ILFindLastID(item.0).cast_const() })
        .collect();
    let data: IDataObject =
        unsafe { SHCreateDataObject(Some(folder.0), Some(&children), None::<&IDataObject>)? };
    use_data(&data)
}

#[cfg(windows)]
pub(super) fn drag(window: &tauri::WebviewWindow, paths: &[PathBuf]) -> Result<()> {
    use windows::Win32::System::Ole::{IDropSource, DROPEFFECT_COPY, DROPEFFECT_MOVE};
    use windows::Win32::UI::{
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON},
        Shell::SHDoDragDrop,
    };
    if unsafe { GetAsyncKeyState(VK_LBUTTON.0.into()) } >= 0 {
        return Ok(());
    }
    let handle = window.hwnd()?;
    with_shell_data(paths, |data| {
        unsafe {
            SHDoDragDrop(
                Some(handle),
                data,
                None::<&IDropSource>,
                DROPEFFECT_COPY | DROPEFFECT_MOVE,
            )?;
        }
        Ok(())
    })
}

#[tauri::command]
pub async fn drag_sync_project_files(
    window: tauri::WebviewWindow,
    id: String,
    paths: Vec<Vec<String>>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let app = window.app_handle().clone();
        background(move || {
            let store = app.state::<SyncStore>();
            let guard = store.claim(&id)?;
            let project = SyncStore::get(&store.connect()?, &id)?;
            let paths = browser_edit::sources(&verified_local(&project)?.0, &paths)?;
            for path in &paths {
                browser_edit::check_contents(path)?;
            }
            let (sender, receiver) = std::sync::mpsc::sync_channel(1);
            let source = window.clone();
            window.run_on_main_thread(move || {
                let _ = sender.send(drag(&source, &paths));
            })?;
            let result = receiver.recv().context("Windows 拖放未完成")?;
            store.clear_file_check(&id);
            drop(guard);
            notify(&app);
            result
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = (window, id, paths);
        Err("拖出到系统文件管理器目前仅支持 Windows".into())
    }
}

#[cfg(all(test, windows))]
#[test]
fn shell_drag_exposes_windows_file_drop_data() -> Result<()> {
    use windows::Win32::System::{
        Com::{DVASPECT_CONTENT, FORMATETC, TYMED_HGLOBAL},
        Ole::CF_HDROP,
    };
    let temp = tempfile::tempdir()?;
    let folder = fs::canonicalize(temp.path())?;
    let file = folder.join("文件.txt");
    let directory = folder.join("目录");
    fs::write(&file, b"example")?;
    fs::create_dir(&directory)?;
    with_shell_data(&[file, directory], |data| {
        let format = FORMATETC {
            cfFormat: CF_HDROP.0,
            ptd: std::ptr::null_mut(),
            dwAspect: DVASPECT_CONTENT.0,
            lindex: -1,
            tymed: TYMED_HGLOBAL.0 as u32,
        };
        unsafe {
            data.QueryGetData(&format).ok()?;
        }
        Ok(())
    })
}
