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
        let result = (|| -> Result<()> {
            if !copying {
                return move_new(source, &target);
            }
            let staging = tempfile::Builder::new()
                .prefix(".gogosync-tmp-copy-")
                .tempdir_in(directory)?;
            let item = staging.path().join("item");
            copy_tree(source, &item, &mut |path| {
                if let Some(progress) = progress.as_deref_mut() {
                    progress.phase(if copy { "copying" } else { "moving" }, checked.min(total), total, 0);
                    progress.detail(&path.to_string_lossy());
                }
                checked += 1;
            })?;
            if !copy {
                if let Some(progress) = progress.as_deref_mut() {
                    progress.stage("checkingCopy");
                }
            }
            if !copy && file_versions(source)? != file_versions(&item)? {
                bail!("源文件在复制期间已变化，请重试移动");
            }
            move_new(&item, &target)?;
            if !copy {
                // Complete the copy first. Keep that copy if removing the source fails.
                remove(source).context("副本已写入，但无法完全移除原文件")?;
            }
            Ok(())
        })();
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
