use super::*;
use std::io::ErrorKind;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Edit {
    Create {
        directory: Vec<String>,
        name: String,
    },
    Rename {
        path: Vec<String>,
        name: String,
    },
    Transfer {
        sources: Vec<Vec<String>>,
        directory: Vec<String>,
        copy: bool,
    },
    Import {
        paths: Vec<PathBuf>,
        directory: Vec<String>,
        mode: TransferMode,
    },
    Delete {
        sources: Vec<Vec<String>>,
    },
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TransferMode {
    Auto,
    Copy,
    Move,
}

fn named_path(parent: &Path, name: &str) -> Result<PathBuf> {
    if !project_browser::visible_name(name) {
        bail!("名称无效或属于同步内部文件");
    }
    Ok(parent.join(name))
}

pub(super) fn sources(root: &folder::Folder, paths: &[Vec<String>]) -> Result<Vec<PathBuf>> {
    if paths.is_empty() || paths.iter().any(Vec::is_empty) {
        bail!("请选择项目内的文件或文件夹");
    }
    paths
        .iter()
        .map(|path| project_browser::resolve(root, path))
        .collect()
}

fn check_tree(path: &Path) -> Result<bool> {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .context("文件名必须是有效的 Unicode")?;
    if !project_browser::visible_name(name) {
        bail!("无法处理内部路径或不受支持的文件名：{name}");
    }
    let metadata = fs::symlink_metadata(path)?;
    if folder::is_link(&metadata) || !(metadata.is_dir() || metadata.is_file()) {
        bail!("无法操作链接或特殊文件：{name}");
    }
    Ok(metadata.is_dir())
}

pub(super) fn check_contents(path: &Path) -> Result<()> {
    count_contents(path).map(|_| ())
}

fn count_contents(path: &Path) -> Result<usize> {
    let mut count = 1;
    if check_tree(path)? {
        for entry in fs::read_dir(path)? {
            count += count_contents(&entry?.path())?;
        }
    }
    Ok(count)
}

fn copy_tree(source: &Path, target: &Path, on_entry: &mut impl FnMut(&Path)) -> Result<()> {
    on_entry(source);
    if check_tree(source)? {
        fs::create_dir(target)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            copy_tree(&entry.path(), &target.join(entry.file_name()), on_entry)?;
        }
    } else {
        fs::copy(source, target)?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn file_versions(root: &Path) -> Result<std::collections::BTreeMap<PathBuf, Option<String>>> {
    let mut files = std::collections::BTreeMap::new();
    let mut pending = vec![root.to_owned()];
    while let Some(path) = pending.pop() {
        let directory = check_tree(&path)?;
        let version = if directory {
            for entry in fs::read_dir(&path)? {
                pending.push(entry?.path());
            }
            None
        } else {
            Some(engine::sha256(Box::new(fs::File::open(&path)?))?)
        };
        files.insert(path.strip_prefix(root)?.to_owned(), version);
    }
    Ok(files)
}

#[cfg(windows)]
struct PinnedSourceTree {
    files: Vec<fs::File>,
    dirs_postorder: Vec<PathBuf>,
}

#[cfg(windows)]
fn open_pinned_source_file(path: &Path) -> std::io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows::Win32::Foundation::GENERIC_READ;
    use windows::Win32::Storage::FileSystem::{
        DELETE, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES,
        FILE_SHARE_READ,
    };
    // 仅允许只读共享（拒绝并发写与并发删），把复制、校验与按句柄删除绑定到同一不可变源对象。
    fs::OpenOptions::new()
        .access_mode(GENERIC_READ.0 | DELETE.0 | FILE_READ_ATTRIBUTES.0)
        .share_mode(FILE_SHARE_READ.0)
        .custom_flags((FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).0)
        .open(path)
}

#[cfg(windows)]
fn delete_pinned_file_handle(file: &fs::File) -> std::io::Result<()> {
    use std::os::windows::io::AsRawHandle;
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Storage::FileSystem::{
        FileDispositionInfo, SetFileInformationByHandle, FILE_DISPOSITION_INFO,
    };
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    unsafe {
        SetFileInformationByHandle(
            HANDLE(file.as_raw_handle()),
            FileDispositionInfo,
            std::ptr::from_ref(&info).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    }
    .map_err(|error| std::io::Error::from_raw_os_error(error.code().0 & 0xffff))
}

#[cfg(windows)]
fn copy_from_pinned_handle(source: &mut fs::File, target: &Path) -> Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::{Read, Write};
    let mut staged = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(target)?;
    let mut digest = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let count = source.read(&mut buf)?;
        if count == 0 {
            break;
        }
        digest.update(&buf[..count]);
        staged.write_all(&buf[..count])?;
    }
    staged.flush()?;
    staged.sync_all()?;
    Ok(format!("{:x}", digest.finalize()))
}

#[cfg(windows)]
fn require_no_named_streams_on_handle(file: &fs::File) -> Result<()> {
    use std::ffi::OsString;
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    use windows::Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{FileStreamInfo, GetFileInformationByHandleEx, FILE_STREAM_INFO},
    };

    const ERROR_HANDLE_EOF: i32 = 38;
    const ERROR_MORE_DATA: i32 = 234;

    let name_offset = std::mem::offset_of!(FILE_STREAM_INFO, StreamName);
    let mut capacity_bytes = 4096usize;
    let buffer = loop {
        let mut buf = vec![0u64; capacity_bytes.div_ceil(size_of::<u64>())];
        let byte_len = buf.len() * size_of::<u64>();
        let result = unsafe {
            GetFileInformationByHandleEx(
                HANDLE(file.as_raw_handle()),
                FileStreamInfo,
                buf.as_mut_ptr().cast(),
                byte_len as u32,
            )
        };
        match result {
            Ok(()) => break buf,
            Err(error) => {
                let code = error.code().0 & 0xffff;
                if code == ERROR_HANDLE_EOF {
                    return Ok(());
                }
                if code == ERROR_MORE_DATA && capacity_bytes < 1024 * 1024 {
                    capacity_bytes *= 2;
                    continue;
                }
                bail!(
                    "无法确认源文件是否包含 NTFS 命名数据流（Alternate Data Streams），已保留源文件以防数据丢失：{error}"
                );
            }
        }
    };

    let raw_bytes: &[u8] = unsafe {
        std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>(), buffer.len() * size_of::<u64>())
    };
    let mut offset = 0usize;
    loop {
        if offset + size_of::<FILE_STREAM_INFO>() > raw_bytes.len() {
            bail!("无法完整解析源文件 NTFS 数据流信息，已保留源文件以防数据丢失");
        }
        let info = unsafe { &*raw_bytes.as_ptr().add(offset).cast::<FILE_STREAM_INFO>() };
        let stream_name_bytes = info.StreamNameLength as usize;
        if stream_name_bytes == 0 && info.NextEntryOffset == 0 {
            break;
        }
        if stream_name_bytes % size_of::<u16>() != 0
            || offset + name_offset + stream_name_bytes > raw_bytes.len()
        {
            bail!("无法完整解析源文件 NTFS 数据流名称，已保留源文件以防数据丢失");
        }
        let units = stream_name_bytes / size_of::<u16>();
        let wide = unsafe {
            std::slice::from_raw_parts(
                raw_bytes.as_ptr().add(offset + name_offset).cast::<u16>(),
                units,
            )
        };
        let name = OsString::from_wide(wide).to_string_lossy().into_owned();
        if !name.eq_ignore_ascii_case("::$DATA") {
            bail!(
                "源文件含有 NTFS 命名数据流（{name}），当前跨卷移动仅复制默认流，已保留源文件以避免数据丢失"
            );
        }
        if info.NextEntryOffset == 0 {
            break;
        }
        let step = info.NextEntryOffset as usize;
        if step == 0 || offset.checked_add(step).is_none_or(|next| next >= raw_bytes.len()) {
            bail!("无法完整遍历源文件 NTFS 数据流列表，已保留源文件以防数据丢失");
        }
        offset += step;
    }
    Ok(())
}

#[cfg(windows)]
fn pin_and_copy_tree(
    source: &Path,
    target: &Path,
    pinned: &mut PinnedSourceTree,
    on_entry: &mut impl FnMut(&Path),
) -> Result<()> {
    on_entry(source);
    if check_tree(source)? {
        fs::create_dir(target)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            pin_and_copy_tree(
                &entry.path(),
                &target.join(entry.file_name()),
                pinned,
                on_entry,
            )?;
        }
        pinned.dirs_postorder.push(source.to_path_buf());
    } else {
        let mut handle = open_pinned_source_file(source)
            .with_context(|| format!("无法锁定源文件 {}（可能正在被其他程序写入）", source.display()))?;
        let meta = handle.metadata()?;
        if folder::is_link(&meta) || !meta.is_file() {
            bail!("无法操作链接或特殊文件：{}", source.display());
        }
        // 在复制与删源前核验句柄不存在非默认 NTFS 命名流（Alternate Data Streams），防止静默丢流。
        require_no_named_streams_on_handle(&handle)?;
        let expected_hash = copy_from_pinned_handle(&mut handle, target)?;
        let actual_hash = engine::sha256(Box::new(fs::File::open(target)?))?;
        if actual_hash != expected_hash {
            bail!("暂存副本校验不一致，已取消跨卷移动");
        }
        pinned.files.push(handle);
    }
    Ok(())
}

#[cfg(windows)]
fn remove_pinned_source_tree(pinned: PinnedSourceTree) -> Result<()> {
    for handle in pinned.files {
        // 删源前再次复核句柄无新增 NTFS 命名流，确保绝不静默删除带命名流的源文件。
        require_no_named_streams_on_handle(&handle)?;
        delete_pinned_file_handle(&handle)?;
        drop(handle);
    }
    for dir in pinned.dirs_postorder {
        // 仅删除已清空的目录（不使用 remove_dir_all），若移动期间目录中出现新文件则保留并报错。
        fs::remove_dir(&dir).with_context(|| {
            format!(
                "源目录 {} 中出现未包含在本次移动中的新文件或剩余项，已保留以避免数据丢失",
                dir.display()
            )
        })?;
    }
    Ok(())
}

enum TransferEvent<'a> {
    Entry(&'a Path),
    CheckingCopy,
}

fn transfer_item(
    source: &Path,
    target: &Path,
    directory: &Path,
    copy: bool,
    copying: bool,
    on_event: &mut impl FnMut(TransferEvent<'_>),
) -> Result<()> {
    if !copying {
        return move_new(source, target);
    }
    let staging = tempfile::Builder::new()
        .prefix(".gogosync-tmp-copy-")
        .tempdir_in(directory)?;
    let item = staging.path().join("item");
    if copy {
        copy_tree(source, &item, &mut |path| on_event(TransferEvent::Entry(path)))?;
        move_new(&item, target)?;
        return Ok(());
    }

    // 跨卷强制移动（!copy && copying）：禁止无绑定按路径删除可能已更新的源文件。
    #[cfg(windows)]
    {
        let mut pinned = PinnedSourceTree {
            files: Vec::new(),
            dirs_postorder: Vec::new(),
        };
        pin_and_copy_tree(source, &item, &mut pinned, &mut |path| {
            on_event(TransferEvent::Entry(path))
        })?;
        on_event(TransferEvent::CheckingCopy);
        move_new(&item, target)?;
        // 仅按已锁定且通过校验的文件句柄执行删除，彻底消除核验与删除之间的覆盖窗口。
        remove_pinned_source_tree(pinned).context("副本已写入，但无法完全移除原文件")?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        copy_tree(source, &item, &mut |path| on_event(TransferEvent::Entry(path)))?;
        on_event(TransferEvent::CheckingCopy);
        if file_versions(source)? != file_versions(&item)? {
            bail!("源文件在复制期间已变化，请重试移动");
        }
        move_new(&item, target)?;
        // 非 Windows 平台无法通过强制共享锁将已核验源文件身份绑定到按路径 unlink；
        // 保留源文件并返回明确提示，防止误删核验后被其他程序更新的新版本。
        bail!("副本已安全写入目标位置，但当前平台无法在跨卷移动时原子绑定源文件核验与删除；为保护可能更新的源文件，已保留原文件，请核对后手动清理");
    }
}

pub(super) fn move_new(source: &Path, target: &Path) -> Result<()> {
    my_tauri_ui_kit_core::fs_ops::move_no_replace(source, target).map_err(|err| match err.code {
        my_tauri_ui_kit_core::KitErrorCode::Conflict => anyhow::Error::new(err).context(format!(
            "目标位置已有同名文件或文件夹：{}",
            target.file_name().unwrap_or_default().to_string_lossy()
        )),
        my_tauri_ui_kit_core::KitErrorCode::Unsupported => anyhow::Error::new(err).context(
            "底层挂载或文件系统不支持原子防覆盖移动，已拒绝可能覆盖目标的移动操作",
        ),
        _ => anyhow::Error::new(err),
    })
}

fn require_new(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => bail!(
            "目标位置已有同名文件或文件夹：{}",
            path.file_name().unwrap_or_default().to_string_lossy()
        ),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error.into()),
    }
}

fn same_volume(source: &Path, target: &Path) -> bool {
    #[cfg(windows)]
    {
        super::browser_drag::same_volume(source, target)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        fs::metadata(source)
            .ok()
            .zip(fs::metadata(target).ok())
            .is_some_and(|(source, target)| source.dev() == target.dev())
    }
}

fn transfer(sources: &[PathBuf], directory: &Path, mode: TransferMode, mut progress: Option<&mut progress::Progress>) -> Result<()> {
    let mut jobs = Vec::with_capacity(sources.len());
    let mut destinations = HashSet::new();
    let copy = match mode {
        TransferMode::Auto => !sources.iter().all(|source| same_volume(source, directory)),
        TransferMode::Copy => true,
        TransferMode::Move => false,
    };
    for source in sources {
        let count = count_contents(source)?;
        if directory.starts_with(source) {
            bail!("不能把文件夹放进自身或其子目录");
        }
        let name = source.file_name().context("无效的源文件名")?;
        let mut target = directory.join(name);
        if target == *source {
            if !copy {
                continue;
            }
            let name = name.to_string_lossy();
            let (base, extension) = if source.is_file() {
                name.rsplit_once('.')
                    .filter(|(base, _)| !base.is_empty())
                    .map_or((name.as_ref(), String::new()), |(base, ext)| {
                        (base, format!(".{ext}"))
                    })
            } else {
                (name.as_ref(), String::new())
            };
            let mut number = 1;
            loop {
                let suffix = if number == 1 {
                    " - 副本".to_owned()
                } else {
                    format!(" - 副本 ({number})")
                };
                target = directory.join(format!("{base}{suffix}{extension}"));
                if fs::symlink_metadata(&target)
                    .is_err_and(|error| error.kind() == ErrorKind::NotFound)
                {
                    break;
                }
                if number == 1000 {
                    bail!("无法为副本找到可用名称");
                }
                number += 1;
            }
        }
        require_new(&target)?;
        if !destinations.insert(target.to_string_lossy().to_lowercase()) {
            bail!("有多项文件使用相同名称");
        }
        let copying = copy || !same_volume(source, directory);
        jobs.push((source, target, copying, if copying { count } else { 1 }));
    }
    let total = jobs.iter().map(|(_, _, _, count)| *count).sum();
    let mut checked = 0;
    for (source, target, copying, expected) in jobs {
        let completed = checked;
        if let Some(progress) = progress.as_deref_mut() {
            progress.phase(if copy { "copying" } else { "moving" }, checked, total, 0);
            progress.detail(&source.to_string_lossy());
        }
        let result = transfer_item(source, &target, directory, copy, copying, &mut |event| {
            match event {
                TransferEvent::Entry(path) => {
                    if let Some(progress) = progress.as_deref_mut() {
                        progress.phase(
                            if copy { "copying" } else { "moving" },
                            checked.min(total),
                            total,
                            0,
                        );
                        progress.detail(&path.to_string_lossy());
                    }
                    checked += 1;
                }
                TransferEvent::CheckingCopy => {
                    if let Some(progress) = progress.as_deref_mut() {
                        progress.stage("checkingCopy");
                    }
                }
            }
        });
        result.with_context(|| format!("无法处理 {}，此前已完成的项目保留", source.display()))?;
        checked = completed + expected;
    }
    Ok(())
}

fn remove(path: &Path) -> Result<()> {
    if check_tree(path)? {
        fs::remove_dir_all(path)?;
    } else {
        fs::remove_file(path)?;
    }
    Ok(())
}

pub(super) fn apply(root: &folder::Folder, edit: Edit, mut progress: Option<&mut progress::Progress>) -> Result<()> {
    use project_browser::resolve;
    match edit {
        Edit::Create { directory, name } => {
            fs::create_dir(named_path(&resolve(root, &directory)?, &name)?)?
        }
        Edit::Rename { path, name } => {
            let items = sources(root, &[path])?;
            let source = &items[0];
            check_contents(source)?;
            let target = named_path(source.parent().context("没有上级目录")?, &name)?;
            if source != &target {
                move_new(source, &target)?;
            }
        }
        Edit::Transfer {
            sources: paths,
            directory,
            copy,
        } => {
            transfer(
                &sources(root, &paths)?,
                &resolve(root, &directory)?,
                if copy {
                    TransferMode::Copy
                } else {
                    TransferMode::Move
                },
                progress,
            )?;
        }
        Edit::Import {
            paths,
            directory,
            mode,
        } => {
            let directory = resolve(root, &directory)?;
            let paths = paths
                .into_iter()
                .map(|path| {
                    if !path.is_absolute() {
                        bail!("拖入的路径必须为绝对路径");
                    }
                    check_tree(&path)?;
                    let path = fs::canonicalize(path)?;
                    if root.0.starts_with(&path) {
                        bail!("不能拖入项目根目录或其上级目录");
                    }
                    Ok(path)
                })
                .collect::<Result<Vec<_>>>()?;
            transfer(&paths, &directory, mode, progress)?;
        }
        Edit::Delete { sources: paths } => {
            let paths = sources(root, &paths)?;
            for path in &paths {
                check_contents(path)?;
            }
            let total = paths.len();
            for (checked, path) in paths.into_iter().enumerate() {
                if let Some(progress) = progress.as_deref_mut() {
                    progress.phase("deleting", checked, total, 0);
                    progress.detail(&path.to_string_lossy());
                }
                remove(&path)?;
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn edit_sync_project_files(app: AppHandle, id: String, edit: Edit) -> Result<(), String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let guard = store.claim(&id)?;
        let project = SyncStore::get(&store.connect()?, &id)?;
        let has_progress = !matches!(&edit, Edit::Create { .. });
        let local = verified_local(&project)?.0;
        let result = if has_progress {
            operation_progress(&app, &id, "preparing", None, |progress| apply(&local, edit, Some(progress)))
        } else {
            apply(&local, edit, None)
        };
        store.clear_file_check(&id);
        drop(guard);
        notify(&app);
        result
    })
    .await
}

#[cfg(test)]
#[test]
fn edits_and_transfers_without_overwriting_or_leaving_the_project() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let project = temp.path().join("project");
    fs::create_dir(&project)?;
    let root = engine::local_path(project.to_str().unwrap())?;
    let apply = |root: &folder::Folder, edit| apply(root, edit, None);
    assert!(apply(
        &root,
        Edit::Create {
            directory: vec!["..".into()],
            name: "outside".into()
        }
    )
    .is_err());
    apply(
        &root,
        Edit::Create {
            directory: vec![],
            name: "target".into(),
        },
    )?;
    fs::write(project.join("a.txt"), "A")?;
    fs::write(project.join("b.txt"), "B")?;
    let move_batch = || Edit::Transfer {
        sources: vec![vec!["a.txt".into()], vec!["b.txt".into()]],
        directory: vec!["target".into()],
        copy: false,
    };
    fs::write(project.join("target/b.txt"), "existing")?;
    assert!(apply(&root, move_batch()).is_err());
    assert!(project.join("a.txt").exists());
    assert_eq!(
        fs::read_to_string(project.join("target/b.txt"))?,
        "existing"
    );
    fs::remove_file(project.join("target/b.txt"))?;
    apply(&root, move_batch())?;
    apply(
        &root,
        Edit::Rename {
            path: vec!["target".into(), "b.txt".into()],
            name: "named.txt".into(),
        },
    )?;
    apply(
        &root,
        Edit::Transfer {
            sources: vec![vec!["target".into(), "named.txt".into()]],
            directory: vec!["target".into()],
            copy: true,
        },
    )?;
    assert_eq!(
        fs::read_to_string(project.join("target/named - 副本.txt"))?,
        "B"
    );
    let external = temp.path().join("external.txt");
    fs::write(&external, "external")?;
    apply(
        &root,
        Edit::Import {
            paths: vec![external.clone()],
            directory: vec![],
            mode: TransferMode::Auto,
        },
    )?;
    assert!(!external.exists());
    assert_eq!(
        fs::read_to_string(project.join("external.txt"))?,
        "external"
    );
    apply(
        &root,
        Edit::Delete {
            sources: vec![vec!["target".into()]],
        },
    )?;
    assert!(!project.join("target").exists());
    Ok(())
}

#[cfg(test)]
#[test]
fn move_new_atomically_refuses_to_overwrite_existing_target() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let src = temp.path().join("src.txt");
    let dst = temp.path().join("dst.txt");
    fs::write(&src, "incoming")?;
    fs::write(&dst, "existing")?;

    let err = move_new(&src, &dst).expect_err("must refuse overwriting existing destination");
    assert_eq!(
        err.downcast_ref::<my_tauri_ui_kit_core::KitError>()
            .map(|e| e.code),
        Some(my_tauri_ui_kit_core::KitErrorCode::Conflict)
    );
    assert_eq!(fs::read_to_string(&src)?, "incoming");
    assert_eq!(fs::read_to_string(&dst)?, "existing");

    let fresh = temp.path().join("fresh.txt");
    move_new(&src, &fresh)?;
    assert!(!src.exists());
    assert_eq!(fs::read_to_string(&fresh)?, "incoming");
    Ok(())
}

#[cfg(all(test, windows))]
#[test]
fn cross_volume_move_pins_source_handle_blocks_concurrent_writer_and_keeps_late_dir_files()
-> Result<()> {
    let temp = tempfile::tempdir()?;
    let dst_dir = temp.path().join("dst");
    fs::create_dir(&dst_dir)?;

    // 1. 正常跨卷移动单个文件：通过受保护句柄复制、校验、原子发布并按句柄删除源
    let src_file = temp.path().join("doc.txt");
    fs::write(&src_file, "v1-content")?;
    let dst_file = dst_dir.join("doc.txt");
    transfer_item(&src_file, &dst_file, &dst_dir, false, true, &mut |event| {
        if matches!(event, TransferEvent::CheckingCopy) {
            // 在句柄锁定期间尝试外部改写或删除源文件，Windows 共享模式必须拒绝，防止核验后覆盖窗口
            assert!(fs::write(&src_file, "concurrent-v2").is_err());
            assert!(fs::remove_file(&src_file).is_err());
        }
    })?;
    assert!(!src_file.exists());
    assert_eq!(fs::read_to_string(&dst_file)?, "v1-content");

    // 2. 外部编辑器正以写模式打开源文件时：跨卷移动直接拒绝，保留源且不产生目标副本
    let locked_src = temp.path().join("editing.txt");
    fs::write(&locked_src, "old")?;
    let editor_handle = fs::OpenOptions::new().write(true).open(&locked_src)?;
    let locked_dst = dst_dir.join("editing.txt");
    let err = transfer_item(
        &locked_src,
        &locked_dst,
        &dst_dir,
        false,
        true,
        &mut |_| {},
    )
    .expect_err("must reject source currently open for write");
    assert!(err.to_string().contains("无法锁定源文件"), "{err:#}");
    assert!(!locked_dst.exists());
    drop(editor_handle);
    assert_eq!(fs::read_to_string(&locked_src)?, "old");

    // 3. 跨卷移动目录期间有新文件落入源目录：按句柄删除已复制文件，但拒绝 remove_dir_all，保留新文件
    let src_folder = temp.path().join("folder");
    fs::create_dir(&src_folder)?;
    fs::write(src_folder.join("copied.txt"), "copied")?;
    let late_file = src_folder.join("late-new.txt");
    let dst_folder = dst_dir.join("folder");
    let dir_err = transfer_item(
        &src_folder,
        &dst_folder,
        &dst_dir,
        false,
        true,
        &mut |event| {
            if matches!(event, TransferEvent::CheckingCopy) {
                fs::write(&late_file, "brand-new").unwrap();
            }
        },
    )
    .expect_err("must not delete directory containing late-created file");
    assert!(dir_err.to_string().contains("无法完全移除原文件"), "{dir_err:#}");
    assert_eq!(fs::read_to_string(dst_folder.join("copied.txt"))?, "copied");
    assert!(!src_folder.join("copied.txt").exists());
    assert_eq!(fs::read_to_string(&late_file)?, "brand-new");
    Ok(())
}

#[cfg(all(test, windows))]
#[test]
fn cross_volume_move_preserves_source_with_ntfs_alternate_data_stream() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let dst_dir = temp.path().join("dst");
    fs::create_dir(&dst_dir)?;

    let src_file = temp.path().join("with-ads.txt");
    fs::write(&src_file, "main-stream-body")?;
    let mut ads_path = src_file.as_os_str().to_os_string();
    ads_path.push(":extra:$DATA");
    let ads_path = PathBuf::from(ads_path);
    fs::write(&ads_path, "audit-named-stream-bytes")?;

    let dst_file = dst_dir.join("with-ads.txt");
    let err = transfer_item(&src_file, &dst_file, &dst_dir, false, true, &mut |_| {})
        .expect_err("must refuse cross-volume move when source has NTFS named stream");
    assert!(
        err.to_string().contains("NTFS 命名数据流") && err.to_string().contains(":extra:$DATA"),
        "expected ADS rejection error, got: {err:#}"
    );
    // 目标未产生不完整副本，源文件主数据流与命名数据流均完整保留
    assert!(!dst_file.exists());
    assert_eq!(fs::read_to_string(&src_file)?, "main-stream-body");
    assert_eq!(fs::read_to_string(&ads_path)?, "audit-named-stream-bytes");

    // 即使在复制之后、删源之前有人向源文件追加命名流，删源前复核也必须保留源且拒绝删源
    let late_src = temp.path().join("late-ads.txt");
    fs::write(&late_src, "late-main")?;
    let mut late_ads = late_src.as_os_str().to_os_string();
    late_ads.push(":extra:$DATA");
    let late_ads = PathBuf::from(late_ads);
    let late_dst = dst_dir.join("late-ads.txt");
    let late_err = transfer_item(
        &late_src,
        &late_dst,
        &dst_dir,
        false,
        true,
        &mut |event| {
            if matches!(event, TransferEvent::CheckingCopy) {
                fs::write(&late_ads, "late-named-stream").unwrap();
            }
        },
    )
    .expect_err("must refuse deleting source when NTFS named stream appears before deletion");
    assert!(
        late_err.to_string().contains("无法完全移除原文件"),
        "expected post-copy deletion guard error, got: {late_err:#}"
    );
    assert_eq!(fs::read_to_string(&late_src)?, "late-main");
    assert_eq!(fs::read_to_string(&late_ads)?, "late-named-stream");
    Ok(())
}
