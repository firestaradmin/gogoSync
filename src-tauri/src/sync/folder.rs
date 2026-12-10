use anyhow::{bail, Context, Result};
use std::collections::BTreeMap;
use std::fs::{self, File, Metadata};
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use super::engine::{is_internal, sha256, validate_segment, FileEntry, Version};

#[derive(Clone)]
pub struct Folder(pub PathBuf);

impl Folder {
    pub fn clear_project_files(&self, progress: Option<&mut super::progress::Progress>) -> Result<()> {
        clear_directory_contents(&self.0, &fs::symlink_metadata(&self.0)?, progress)
    }

    pub(super) fn path(&self, key: &str) -> Result<PathBuf> {
        let mut path = self.0.clone();
        for segment in key.split('/') {
            validate_segment(segment)?;
            path.push(segment);
            match fs::symlink_metadata(&path) {
                Ok(metadata) if is_link(&metadata) => bail!("路径包含链接：{key}"),
                Ok(_) => (),
                Err(err) if err.kind() == io::ErrorKind::NotFound => (),
                Err(err) => return Err(err).with_context(|| format!("无法访问 {key}")),
            }
        }
        Ok(path)
    }
    pub fn scan(&self, rules: &super::rules::Rules) -> Result<BTreeMap<String, FileEntry>> {
        self.scan_entries(rules, || Ok(()), fs::DirEntry::metadata)
    }

    pub(super) fn scan_with_checkpoint(
        &self,
        rules: &super::rules::Rules,
        checkpoint: impl Fn() -> Result<()>,
    ) -> Result<BTreeMap<String, FileEntry>> {
        self.scan_entries(rules, checkpoint, |entry| fs::symlink_metadata(entry.path()))
    }

    fn scan_entries(
        &self,
        rules: &super::rules::Rules,
        checkpoint: impl Fn() -> Result<()>,
        metadata: impl Fn(&fs::DirEntry) -> io::Result<Metadata>,
    ) -> Result<BTreeMap<String, FileEntry>> {
        let mut pending = vec![String::new()];
        let mut files = BTreeMap::new();
        while let Some(parent) = pending.pop() {
            checkpoint()?;
            let path = if parent.is_empty() {
                self.0.clone()
            } else {
                self.path(&parent)?
            };
            for item in
                fs::read_dir(&path).with_context(|| format!("无法读取目录 {}", path.display()))?
            {
                checkpoint()?;
                let item = item?;
                let name = item
                    .file_name()
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("目录中的文件名需要使用 UTF-8"))?;
                if is_internal(&name) {
                    continue;
                }
                let metadata = metadata(&item)?;
                if is_link(&metadata) {
                    continue;
                }
                validate_segment(&name)?;
                let key = if parent.is_empty() {
                    name
                } else {
                    format!("{parent}/{name}")
                };
                if rules.excludes_entry(&key, metadata.is_dir()) {
                    continue;
                }
                if metadata.is_dir() {
                    pending.push(key);
                } else if metadata.is_file() {
                    files.insert(key, attributes(&metadata));
                }
            }
        }
        Ok(files)
    }

    pub fn read(&self, key: &str) -> Result<Option<Box<dyn Read>>> {
        let path = self.path(key)?;
        match fs::metadata(&path) {
            Ok(metadata) if metadata.is_file() => match File::open(path) {
                Ok(file) => Ok(Some(Box::new(file))),
                Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
                Err(err) => Err(err.into()),
            },
            Ok(_) => bail!("目标不是普通文件：{key}"),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err.into()),
        }
    }

    pub fn attributes(&self, key: &str) -> Result<FileEntry> {
        let metadata = fs::symlink_metadata(self.path(key)?)?;
        if !metadata.is_file() || is_link(&metadata) {
            bail!("目标不是普通文件：{key}");
        }
        Ok(attributes(&metadata))
    }

    pub fn control_files(&self, dir: &str) -> Result<BTreeMap<String, FileEntry>> {
        let mut files = BTreeMap::new();
        for entry in fs::read_dir(self.path(dir)?)? {
            let entry = entry?;
            let metadata = fs::symlink_metadata(entry.path())?;
            if metadata.is_file() && !is_link(&metadata) {
                if let Ok(name) = entry.file_name().into_string() {
                    files.insert(name, attributes(&metadata));
                }
            }
        }
        Ok(files)
    }

    pub fn control_directories(&self, dir: &str) -> Result<BTreeMap<String, FileEntry>> {
        let listing = match fs::read_dir(self.path(dir)?) {
            Ok(listing) => listing,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(error) => return Err(error.into()),
        };
        let mut directories = BTreeMap::new();
        for entry in listing {
            let entry = entry?;
            let metadata = fs::symlink_metadata(entry.path())?;
            if metadata.is_dir() && !is_link(&metadata) {
                if let Ok(name) = entry.file_name().into_string() {
                    directories.insert(name, attributes(&metadata));
                }
            }
        }
        Ok(directories)
    }

    pub fn purge_control_directory(&self, key: &str) -> Result<()> {
        let path = self.path(key)?;
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_dir() && !is_link(&metadata) => {
                let root = fs::symlink_metadata(&self.0)?;
                validate_cleanup_entry(&path, &metadata, &root)?;
                clear_directory_contents(&path, &root, None)?;
                Ok(fs::remove_dir(path)?)
            }
            Ok(_) => bail!("回收批次已不再是普通目录"),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    pub fn remove_file(&self, key: &str) -> Result<()> {
        match fs::remove_file(self.path(key)?) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    pub fn move_file(&self, key: &str, target: &str, expected: &Version) -> Result<()> {
        let source = self.path(key)?;
        let destination = self.path(target)?;
        fs::create_dir_all(destination.parent().context("缺少远端目标目录")?)?;
        if !fs::symlink_metadata(&source)?.is_file() {
            bail!("源文件或远端目标路径已变化");
        }
        my_tauri_ui_kit_core::fs_ops::move_no_replace(&source, &destination).map_err(|err| {
            match err.code {
                my_tauri_ui_kit_core::KitErrorCode::Conflict
                | my_tauri_ui_kit_core::KitErrorCode::NotFound => {
                    anyhow::Error::new(err).context("源文件或远端目标路径已变化")
                }
                my_tauri_ui_kit_core::KitErrorCode::Unsupported => anyhow::Error::new(err).context(
                    "底层挂载或文件系统不支持原子防覆盖移动，已拒绝移动，请手动处理冲突或重命名",
                ),
                _ => anyhow::Error::new(err),
            }
        })?;
        let moved = self
            .read(target)
            .and_then(|file| file.map(sha256).transpose());
        if !matches!(moved, Ok(Some(ref hash)) if hash == &expected.hash) {
            // Recover without overwriting a file another program may have put back.
            if fs::hard_link(&destination, &source).is_ok() {
                let _ = fs::remove_file(&destination);
                bail!("文件在移动时发生变化，已恢复到原位置");
            }
            bail!("文件在移动时发生变化，请从 {target} 检查并恢复");
        }
        Ok(())
    }

    pub fn mkdir(&self, key: &str) -> Result<()> {
        Ok(fs::create_dir_all(self.path(key)?)?)
    }

    pub fn try_lock(&self, key: &str) -> Result<()> {
        fs::create_dir(self.path(key)?).context("无法取得 NAS 同步锁，可能已有设备正在同步")
    }

    pub fn unlock(&self, key: &str) -> Result<()> {
        Ok(fs::remove_dir(self.path(key)?)?)
    }

    pub fn write(&self, key: &str, source: File, expected: Option<&Version>) -> Result<()> {
        self.write_with_progress(key, source, expected, None)
    }

    pub(super) fn write_with_progress(
        &self,
        key: &str,
        mut source: File,
        expected: Option<&Version>,
        progress: Option<super::progress::Progress>,
    ) -> Result<()> {
        let destination = self.path(key)?;
        let parent = destination.parent().context("缺少目标的父目录")?;
        fs::create_dir_all(parent)?;
        let mut temp = tempfile::Builder::new()
            .prefix(".gogosync-tmp-")
            .tempfile_in(parent)?;
        source.rewind()?;
        if progress.is_some() {
            io::copy(
                &mut super::progress::Meter::new(source, progress),
                temp.as_file_mut(),
            )?;
        } else {
            io::copy(&mut source, temp.as_file_mut())?;
        }
        temp.flush()?;
        temp.as_file().sync_all()?;

        let current = self.read(key)?.map(sha256).transpose()?;
        if current.as_ref() != expected.map(|version| &version.hash) {
            bail!("写入前目标已变化：{key}");
        }
        if expected.is_some() {
            temp.persist(destination)?;
        } else {
            temp.persist_noclobber(destination)?;
        }
        Ok(())
    }
}

fn attributes(metadata: &Metadata) -> FileEntry {
    #[allow(unused_mut)]
    let mut entry = FileEntry {
        size: Some(metadata.len()),
        modified: metadata
            .modified()
            .ok()
            .map(|time| match time.duration_since(UNIX_EPOCH) {
                Ok(duration) => duration.as_nanos() as i128,
                Err(error) => -(error.duration().as_nanos() as i128),
            }),
        ..FileEntry::default()
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        entry.identity = Some(format!(
            "{}:{}:{}:{}",
            metadata.dev(),
            metadata.ino(),
            metadata.ctime(),
            metadata.ctime_nsec()
        ));
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        entry.identity = Some(metadata.creation_time().to_string());
    }
    entry
}

fn clear_directory_contents(
    directory: &Path,
    root: &Metadata,
    mut progress: Option<&mut super::progress::Progress>,
) -> Result<()> {
    let mut files = Vec::new();
    let mut directories = Vec::new();
    plan_cleanup(directory, root, &mut files, &mut directories)?;
    let total = files.len() + directories.len();
    for (checked, (path, is_directory)) in files.into_iter().map(|path| (path, false))
        .chain(directories.into_iter().map(|path| (path, true))).enumerate()
    {
        if let Some(progress) = progress.as_deref_mut() {
            progress.phase("deleting", checked, total, 0);
            progress.detail(&path.to_string_lossy());
        }
        let result = if is_directory { fs::remove_dir(&path) } else { fs::remove_file(&path) };
        result.with_context(|| format!("无法清理 {}", path.display()))?;
    }
    Ok(())
}

fn validate_cleanup_entry(path: &Path, metadata: &Metadata, _root: &Metadata) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.dev() != _root.dev() {
            bail!("清理范围包含挂载点：{}", path.display());
        }
    }
    if is_link(metadata) {
        bail!("清理范围包含链接或重解析点：{}", path.display());
    }
    Ok(())
}

fn plan_cleanup(
    directory: &Path,
    root: &Metadata,
    files: &mut Vec<PathBuf>,
    directories: &mut Vec<PathBuf>,
) -> Result<()> {
    for entry in fs::read_dir(directory)? {
        let entry = entry?;
        if entry.file_name().eq_ignore_ascii_case(".gogosync") {
            continue;
        }
        let path = entry.path();
        let metadata = fs::symlink_metadata(&path)?;
        validate_cleanup_entry(&path, &metadata, root)?;
        if metadata.is_dir() {
            if path.join(".gogosync").exists() {
                bail!("清理范围包含其他同步目录：{}", path.display());
            }
            plan_cleanup(&path, root, files, directories)?;
            directories.push(path);
        } else {
            files.push(path);
        }
    }
    Ok(())
}

pub(super) fn is_link(metadata: &Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Include junctions and other reparse points when walking a Windows tree.
        return metadata.file_attributes() & 0x400 != 0;
    }
    #[cfg(not(windows))]
    false
}

#[cfg(test)]
#[test]
fn move_file_atomically_refuses_to_overwrite_existing_target() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let folder = Folder(temp.path().to_path_buf());
    fs::write(temp.path().join("source.txt"), b"source-body")?;
    fs::write(temp.path().join("occupied.txt"), b"occupied-body")?;
    let expected = Version {
        hash: sha256(Box::new(File::open(temp.path().join("source.txt"))?))?,
        tag: None,
    };

    let err = folder
        .move_file("source.txt", "occupied.txt", &expected)
        .expect_err("must not overwrite existing destination");
    assert_eq!(
        err.downcast_ref::<my_tauri_ui_kit_core::KitError>()
            .map(|e| e.code),
        Some(my_tauri_ui_kit_core::KitErrorCode::Conflict)
    );
    assert_eq!(fs::read(temp.path().join("source.txt"))?, b"source-body");
    assert_eq!(
        fs::read(temp.path().join("occupied.txt"))?,
        b"occupied-body"
    );

    folder.move_file("source.txt", "nested/moved.txt", &expected)?;
    assert!(!temp.path().join("source.txt").exists());
    assert_eq!(
        fs::read(temp.path().join("nested/moved.txt"))?,
        b"source-body"
    );
    Ok(())
}
