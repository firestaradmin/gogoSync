use anyhow::{bail, Context, Result};
use std::collections::BTreeMap;
use std::fs::{self, File, Metadata};
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};

use super::engine::{is_internal, sha256, validate_segment, FileEntry, Version};

#[derive(Clone)]
pub struct Folder(pub PathBuf);

impl Folder {
    pub fn clear_project_files(&self) -> Result<()> {
        let root = fs::symlink_metadata(&self.0)?;
        let mut files = Vec::new();
        let mut directories = Vec::new();
        plan_cleanup(&self.0, &root, &mut files, &mut directories)?;
        for path in files {
            fs::remove_file(&path).with_context(|| format!("无法清理 {}", path.display()))?;
        }
        for path in directories {
            fs::remove_dir(&path).with_context(|| format!("无法清理 {}", path.display()))?;
        }
        Ok(())
    }

    fn path(&self, key: &str) -> Result<PathBuf> {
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
    pub fn scan(&self) -> Result<BTreeMap<String, FileEntry>> {
        let mut pending = vec![String::new()];
        let mut files = BTreeMap::new();
        while let Some(parent) = pending.pop() {
            let path = if parent.is_empty() {
                self.0.clone()
            } else {
                self.path(&parent)?
            };
            for item in
                fs::read_dir(&path).with_context(|| format!("无法读取目录 {}", path.display()))?
            {
                let item = item?;
                let name = item
                    .file_name()
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("目录中的文件名需要使用 UTF-8"))?;
                if is_internal(&name) {
                    continue;
                }
                let metadata = fs::symlink_metadata(item.path())?;
                if is_link(&metadata) {
                    continue;
                }
                validate_segment(&name)?;
                let key = if parent.is_empty() {
                    name
                } else {
                    format!("{parent}/{name}")
                };
                if metadata.is_dir() {
                    pending.push(key);
                } else if metadata.is_file() {
                    files.insert(
                        key,
                        FileEntry {
                            size: Some(metadata.len()),
                            modified: metadata.modified().ok(),
                            ..FileEntry::default()
                        },
                    );
                }
            }
        }
        Ok(files)
    }

    pub fn read(&self, key: &str) -> Result<Option<Box<dyn Read>>> {
        let path = self.path(key)?;
        match fs::metadata(&path) {
            Ok(metadata) if metadata.is_file() => Ok(Some(Box::new(File::open(path)?))),
            Ok(_) => bail!("目标不是普通文件：{key}"),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err.into()),
        }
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

    pub fn write(&self, key: &str, mut source: File, expected: Option<&Version>) -> Result<()> {
        let destination = self.path(key)?;
        let parent = destination.parent().context("缺少目标的父目录")?;
        fs::create_dir_all(parent)?;
        let mut temp = tempfile::Builder::new()
            .prefix(".gogosync-tmp-")
            .tempfile_in(parent)?;
        source.rewind()?;
        io::copy(&mut source, temp.as_file_mut())?;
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

fn plan_cleanup(
    directory: &Path,
    _root: &Metadata,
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
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if metadata.dev() != _root.dev() {
                bail!("清理范围包含挂载点：{}", path.display());
            }
        }
        if is_link(&metadata) {
            bail!("清理范围包含链接或重解析点：{}", path.display());
        }
        if metadata.is_dir() {
            if path.join(".gogosync").exists() {
                bail!("清理范围包含其他同步目录：{}", path.display());
            }
            plan_cleanup(&path, _root, files, directories)?;
            directories.push(path);
        } else {
            files.push(path);
        }
    }
    Ok(())
}

fn is_link(metadata: &Metadata) -> bool {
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
