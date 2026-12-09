use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    io::{Read, Write},
};

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Action {
    Copy,
    Move,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Kind {
    All,
    Image,
    Audio,
    Video,
    Document,
    Archive,
}

impl Kind {
    fn matches(self, extension: &str) -> bool {
        match self {
            Self::All => true,
            Self::Image => matches!(
                extension,
                "png"
                    | "jpg"
                    | "jpeg"
                    | "gif"
                    | "webp"
                    | "bmp"
                    | "tif"
                    | "tiff"
                    | "svg"
                    | "ico"
                    | "heic"
                    | "avif"
            ),
            Self::Audio => matches!(
                extension,
                "mp3" | "wav" | "flac" | "aac" | "m4a" | "ogg" | "opus"
            ),
            Self::Video => matches!(
                extension,
                "mp4" | "mkv" | "mov" | "avi" | "webm" | "mpeg" | "wmv"
            ),
            Self::Document => matches!(
                extension,
                "txt"
                    | "md"
                    | "pdf"
                    | "doc"
                    | "docx"
                    | "xls"
                    | "xlsx"
                    | "ppt"
                    | "pptx"
                    | "csv"
                    | "odt"
                    | "rtf"
            ),
            Self::Archive => matches!(
                extension,
                "zip" | "7z" | "rar" | "tar" | "gz" | "bz2" | "xz" | "zst"
            ),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    source: PathBuf,
    target: PathBuf,
    action: Action,
    kind: Kind,
    extensions: String,
    minimum: Option<u64>,
    maximum: Option<u64>,
    rescan: bool,
}

impl Request {
    pub(super) fn validate(&self) -> Result<(), String> {
        if self
            .minimum
            .zip(self.maximum)
            .is_some_and(|(min, max)| min > max)
        {
            return Err("最小大小不能超过最大大小".into());
        }
        if self.extensions.len() > 1000 {
            return Err("扩展名列表过长".into());
        }
        Ok(())
    }

    fn matches_size(&self, size: u64) -> bool {
        self.minimum.is_none_or(|min| size >= min) && self.maximum.is_none_or(|max| size <= max)
    }
}

pub(super) struct Transfer {
    entries: Vec<Entry>,
    action: Action,
    target: PathBuf,
    directories: std::collections::HashMap<PathBuf, Option<(u64, u64)>>,
}

struct Inventory {
    root: PathBuf,
    files: Vec<(PathBuf, u64)>,
    issues: Vec<Row>,
    examined: usize,
}

static INVENTORY: Mutex<Option<Arc<Inventory>>> = Mutex::new(None);

fn scan(job: &Job, root: &Path) -> Result<Inventory, String> {
    let mut pending = vec![root.to_owned()];
    let mut files = Vec::new();
    let mut issues = Vec::new();
    let mut examined = 0;
    let mut visited = HashSet::new();
    while let Some(path) = pending.pop() {
        job.check_cancel().map_err(|e| e.to_string())?;
        let children = match directory_chain(&path)
            .and_then(|()| directory_id(&path))
            .and_then(|identity| {
                if visited.insert(identity) {
                    fs::read_dir(&path).map(Some)
                } else {
                    Ok(None)
                }
            }) {
            Ok(None) => {
                issues.push(Row::new(&path, None, None).with(Status::Skipped, "已扫描过此目录"));
                continue;
            }
            Ok(Some(children)) => children,
            Err(error) if path == root => return Err(format!("无法扫描源目录：{error}")),
            Err(error) => {
                issues.push(Row::new(&path, None, None).with(Status::Failed, error.to_string()));
                continue;
            }
        };
        for child in children {
            job.check_cancel().map_err(|e| e.to_string())?;
            examined += 1;
            job.examined.store(examined, Relaxed);
            if examined > LIMIT {
                return Err(format!("扫描已超过 {LIMIT} 项，请选择更小的源目录"));
            }
            let child = match child {
                Ok(child) => child,
                Err(error) => {
                    issues
                        .push(Row::new(&path, None, None).with(Status::Failed, error.to_string()));
                    continue;
                }
            };
            let path = child.path();
            let name = child.file_name();
            if internal(&name) {
                issues.push(
                    Row::new(&path, None, None).with(Status::Skipped, "Git、同步状态或临时文件"),
                );
                continue;
            }
            match fs::symlink_metadata(&path) {
                Ok(metadata) if link(&metadata) => {
                    issues
                        .push(Row::new(&path, None, None).with(Status::Skipped, "链接或重解析点"));
                }
                Ok(metadata) if metadata.is_dir() => pending.push(path),
                Ok(metadata) if metadata.is_file() => files.push((path, metadata.len())),
                Ok(_) => issues.push(Row::new(&path, None, None).with(Status::Skipped, "特殊文件")),
                Err(error) => {
                    issues.push(Row::new(&path, None, None).with(Status::Failed, error.to_string()))
                }
            }
        }
    }
    files.sort_unstable_by(|a, b| a.0.cmp(&b.0));
    Ok(Inventory {
        root: root.into(),
        files,
        issues,
        examined,
    })
}

pub(super) fn prepare(job: &Job, request: Request) -> Result<Transfer, String> {
    let resolve = |path: &Path| directory_chain(path).and_then(|()| fs::canonicalize(path));
    let root = resolve(&request.source).map_err(|e| format!("无法打开源目录：{e}"))?;
    let target = resolve(&request.target).map_err(|e| format!("无法打开目标目录：{e}"))?;
    let (root_key, target_key) = (path_key(&root), path_key(&target));
    let root_id = directory_id(&root).map_err(|error| error.to_string())?;
    let target_id = directory_id(&target).map_err(|error| error.to_string())?;
    let contains = |path: &Path, id| {
        path.ancestors()
            .filter(|part| part.has_root())
            .any(|part| directory_id(part).is_ok_and(|actual| actual == id))
    };
    if root_key.starts_with(&target_key)
        || target_key.starts_with(&root_key)
        || (root_id != (0, 0) && contains(&target, root_id))
        || (target_id != (0, 0) && contains(&root, target_id))
    {
        return Err("源目录和目标目录需要互相独立，不能相同或互为子目录".into());
    }
    let cached = INVENTORY
        .lock()
        .unwrap()
        .as_ref()
        .filter(|inventory| !request.rescan && inventory.root == root)
        .cloned();
    let inventory = match cached {
        Some(inventory) => inventory,
        None => {
            let inventory = Arc::new(scan(job, &root)?);
            *INVENTORY.lock().unwrap() = Some(Arc::clone(&inventory));
            inventory
        }
    };
    job.examined.store(inventory.examined, Relaxed);
    let mut rows = Vec::with_capacity(PAGE_SIZE);
    let mut row = 0;
    let mut entries = Vec::new();
    let mut claimed = HashSet::new();
    let mut directories = std::collections::HashMap::from([(target.clone(), Some(target_id))]);
    let extensions: HashSet<_> = request
        .extensions
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | '，' | ';' | '；'))
        .map(|ext| ext.trim_start_matches('.').to_ascii_lowercase())
        .filter(|ext| !ext.is_empty())
        .collect();
    for (source, size) in &inventory.files {
        job.check_cancel().map_err(|e| e.to_string())?;
        let extension = source
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if (!extensions.is_empty() && !extensions.contains(&extension))
            || !request.kind.matches(&extension)
            || !request.matches_size(*size)
        {
            continue;
        }
        let destination = target.join(source.strip_prefix(&root).map_err(|e| e.to_string())?);
        let item = Row::new(source, Some(&destination), Some(*size));
        let preview = (|| -> io::Result<Option<Stamp>> {
            let stamp = Stamp::read(source)?;
            if !request.matches_size(stamp.size) {
                return Err(io::Error::other("文件大小已变化，请重新扫描"));
            }
            if !claimed.insert(path_key(&destination))
                || !new_destination(&target, &destination, &mut directories)?
            {
                return Ok(None);
            }
            Ok(Some(stamp))
        })();
        rows.push(match preview {
            Ok(Some(stamp)) => {
                let mut item = item;
                item.size = Some(stamp.size);
                let parent_identity =
                    directory_id(source.parent().unwrap()).map_err(|error| error.to_string())?;
                entries.push(Entry {
                    row,
                    source: source.clone(),
                    target: destination,
                    stamp,
                    parent_identity,
                });
                item
            }
            Ok(None) => item.with(Status::Skipped, "目标位置已有同名项或被另一文件占用"),
            Err(error) => item.with(Status::Failed, error.to_string()),
        });
        row += 1;
        if rows.len() == PAGE_SIZE {
            job.append(std::mem::replace(&mut rows, Vec::with_capacity(PAGE_SIZE)));
        }
    }
    job.append(rows);
    for batch in inventory.issues.chunks(PAGE_SIZE) {
        job.check_cancel().map_err(|e| e.to_string())?;
        job.append(batch.to_vec());
    }
    Ok(Transfer {
        entries,
        action: request.action,
        target,
        directories,
    })
}

fn parent_chain(root: &Path, target: &Path) -> io::Result<impl Iterator<Item = PathBuf>> {
    let parent = target
        .parent()
        .ok_or_else(|| io::Error::other("目标缺少父目录"))?;
    parent.strip_prefix(root).map_err(io::Error::other)?;
    let mut paths = Vec::new();
    for path in parent.ancestors() {
        paths.push(path.to_owned());
        if path == root {
            break;
        }
    }
    Ok(paths.into_iter().rev())
}

type Directories = std::collections::HashMap<PathBuf, Option<(u64, u64)>>;

fn new_destination(
    root: &Path,
    destination: &Path,
    directories: &mut Directories,
) -> io::Result<bool> {
    let mut exists = true;
    for path in parent_chain(root, destination)? {
        let identity = if !exists {
            None
        } else if let Some(identity) = directories.get(&path) {
            *identity
        } else {
            match directory_id(&path) {
                Ok(identity) => Some(identity),
                Err(error) if error.kind() == io::ErrorKind::NotFound => None,
                Err(error) => return Err(error),
            }
        };
        exists = identity.is_some();
        directories.entry(path).or_insert(identity);
    }
    if exists {
        absent(destination)
    } else {
        Ok(true)
    }
}

fn ensure_parent(root: &Path, target: &Path, directories: &mut Directories) -> io::Result<()> {
    directory_chain(root)?;
    for path in parent_chain(root, target)? {
        let expected = directories
            .get_mut(&path)
            .ok_or_else(|| io::Error::other("目标目录缺少预览记录"))?;
        if let Some(identity) = *expected {
            if directory_id(&path)? != identity {
                return Err(io::Error::other("目标文件夹在预览后已被替换"));
            }
        } else {
            fs::create_dir(&path)
                .map_err(|error| io::Error::other(format!("无法创建目标子目录：{error}")))?;
            *expected = Some(directory_id(&path)?);
        }
    }
    Ok(())
}

pub(super) fn execute(job: &Job, mut transfer: Transfer, recovery: &Path) {
    *INVENTORY.lock().unwrap() = None;
    let mut buffer = vec![0; 1024 * 1024];
    for entry in transfer.entries {
        if job.cancelled() {
            break;
        }
        let (status, message) = match transfer_file(
            job,
            &entry,
            transfer.action,
            &transfer.target,
            &mut transfer.directories,
            &mut buffer,
            recovery,
        ) {
            Ok(()) => (Status::Done, String::new()),
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                (Status::Skipped, format!("目标已被占用：{error}"))
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted && job.cancelled() => {
                (Status::Cancelled, error.to_string())
            }
            Err(error) => (Status::Failed, error.to_string()),
        };
        job.update(entry.row, status, message);
    }
}

fn transfer_file(
    job: &Job,
    entry: &Entry,
    action: Action,
    root: &Path,
    directories: &mut Directories,
    buffer: &mut [u8],
    recovery: &Path,
) -> io::Result<()> {
    let _source_directories = entry.protect_source()?;
    entry.stamp.verify(&entry.source)?;
    ensure_parent(root, &entry.target, directories)?;
    let _target_directories = protect_directories(entry.target.parent().unwrap())?;
    ensure_parent(root, &entry.target, directories)?;
    job.check_cancel()?;
    if !absent(&entry.target)? {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "同名文件或目录",
        ));
    }
    if matches!(action, Action::Move) {
        match entry.stamp.move_to(&entry.source, &entry.target) {
            Ok(()) => return Ok(()),
            Err(error) if cross_device(&error) => {}
            Err(error) => return Err(error),
        }
    }
    copy_file(job, entry, root, directories, action, buffer, recovery)
}

#[cfg(windows)]
fn cross_device(error: &io::Error) -> bool {
    error.raw_os_error() == Some(17)
}

#[cfg(not(windows))]
fn cross_device(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::CrossesDevices
}

fn copy_file(
    job: &Job,
    entry: &Entry,
    root: &Path,
    directories: &mut Directories,
    action: Action,
    buffer: &mut [u8],
    recovery: &Path,
) -> io::Result<()> {
    let verify = matches!(action, Action::Move);
    let mut source = entry.stamp.file(&entry.source, true, verify)?;
    #[cfg(windows)]
    windows_file::require_single_stream(&entry.source)?;
    let parent = entry.target.parent().unwrap();
    let mut temporary = tempfile::Builder::new()
        .prefix(".gogosync-tmp-")
        .tempfile_in(parent)?;
    let mut digest = Sha256::new();
    let mut bytes = 0_u64;
    loop {
        job.check_cancel()?;
        let count = source.read(buffer)?;
        if count == 0 {
            break;
        }
        let chunk = &buffer[..count];
        temporary.write_all(chunk)?;
        bytes += count as u64;
        if verify {
            digest.update(chunk);
        }
    }
    if bytes != entry.stamp.size {
        return Err(io::Error::other("读取大小与预览不一致"));
    }
    temporary.as_file().set_modified(entry.stamp.modified)?;
    temporary.as_file().sync_all()?;
    if verify {
        let mut written = temporary.reopen()?;
        let mut check = Sha256::new();
        loop {
            job.check_cancel()?;
            let count = written.read(buffer)?;
            if count == 0 {
                break;
            }
            check.update(&buffer[..count]);
        }
        if digest.finalize() != check.finalize() {
            return Err(io::Error::other("跨卷副本校验失败，已保留源文件"));
        }
    }
    entry.stamp.check(Stamp::from_file(&source)?)?;
    ensure_parent(root, &entry.target, directories)?;
    job.check_cancel()?;
    if !verify {
        temporary
            .persist_noclobber(&entry.target)
            .map_err(|error| error.error)?;
        return Ok(());
    }
    let target_stamp = Stamp::from_file(temporary.as_file())?;
    #[cfg(not(windows))]
    let staged_source = entry
        .source
        .with_file_name(format!(".gogosync-tmp-{}", uuid::Uuid::new_v4()));
    #[cfg(not(windows))]
    let staged = Some(staged_source.as_path());
    #[cfg(windows)]
    let staged = None;
    let journal = recovery::save(
        recovery,
        job,
        &[recovery::Item {
            source: &entry.source,
            temporary: staged,
            target: &entry.target,
            copy: Some(temporary.path()),
            source_stamp: &entry.stamp,
            copy_stamp: Some(&target_stamp),
        }],
    )?;
    if let Err(error) = temporary.persist_noclobber(&entry.target) {
        let _ = fs::remove_file(journal);
        return Err(error.error);
    }
    let result = (|| -> io::Result<()> {
        let _target = target_stamp.file(&entry.target, false, false)?;
        ensure_parent(root, &entry.target, directories)?;
        #[cfg(windows)]
        {
            windows_file::require_single_stream(&entry.source)?;
            entry.stamp.check(Stamp::from_file(&source)?)?;
            windows_file::delete(&source)?;
            drop(source);
        }
        #[cfg(not(windows))]
        {
            entry.stamp.move_to(&entry.source, &staged_source)?;
            if let Err(error) = entry
                .stamp
                .verify(&staged_source)
                .and_then(|()| target_stamp.verify(&entry.target))
                .and_then(|()| fs::remove_file(&staged_source))
            {
                move_new(&staged_source, &entry.source).map_err(|rollback| {
                    io::Error::other(format!(
                        "{error}。无法恢复源名：{rollback}。请检查 {}",
                        staged_source.display()
                    ))
                })?;
                return Err(error);
            }
        }
        Ok(())
    })();
    result.map_err(|error| {
        io::Error::other(format!(
            "副本已写入，源文件未移除：{error}。恢复记录：{}",
            display_path(&journal)
        ))
    })?;
    let _ = fs::remove_file(journal);
    Ok(())
}
