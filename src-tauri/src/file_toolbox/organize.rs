use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    io::{Read, Seek, Write},
};

#[cfg(test)]
pub(super) mod hooks {
    use super::*;
    use std::cell::RefCell;

    #[derive(Clone, Copy, PartialEq, Eq)]
    pub(crate) enum Point {
        BeforeCreateSubdir,
        BeforeCreateTempFile,
        AfterPublishBeforeVerify,
        AfterVerifyBeforeSourceCleanup,
    }

    type Callback = Box<dyn FnMut(Point, &Path, &Path) -> io::Result<()>>;

    #[derive(Default)]
    struct State {
        force_cross_volume: bool,
        callback: Option<Callback>,
    }

    thread_local! {
        static STATE: RefCell<State> = RefCell::new(State::default());
    }

    pub(crate) struct Guard;

    impl Drop for Guard {
        fn drop(&mut self) {
            STATE.with(|state| {
                let mut state = state.borrow_mut();
                state.force_cross_volume = false;
                state.callback = None;
            });
        }
    }

    pub(crate) fn install(
        force_cross_volume: bool,
        callback: Option<Callback>,
    ) -> Guard {
        STATE.with(|state| {
            let mut state = state.borrow_mut();
            state.force_cross_volume = force_cross_volume;
            state.callback = callback;
        });
        Guard
    }

    pub(super) fn force_cross_volume() -> bool {
        STATE.with(|state| state.borrow().force_cross_volume)
    }

    pub(super) fn run(point: Point, source: &Path, target: &Path) -> io::Result<()> {
        STATE.with(|state| {
            let mut state = state.borrow_mut();
            if let Some(callback) = state.callback.as_mut() {
                callback(point, source, target)
            } else {
                Ok(())
            }
        })
    }
}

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
    pub(super) entries: Vec<Entry>,
    action: Action,
    target: PathBuf,
    directories: Directories,
}

#[cfg(test)]
impl Transfer {
    pub(super) fn for_test(
        entries: Vec<Entry>,
        move_action: bool,
        target: PathBuf,
        directories: Directories,
    ) -> Self {
        Self {
            entries,
            action: if move_action {
                Action::Move
            } else {
                Action::Copy
            },
            target,
            directories,
        }
    }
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
            if let Err(reason) = validate_segment_os(&name) {
                issues.push(Row::new(&path, None, None).with(Status::Skipped, reason));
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

pub(super) fn roots_overlap(
    root: &Path,
    root_id: (u64, u64),
    target: &Path,
    target_id: (u64, u64),
) -> io::Result<bool> {
    if root_id != (0, 0) && target_id != (0, 0) {
        if root_id == target_id {
            return Ok(true);
        }
        for part in target.ancestors().skip(1).filter(|part| part.has_root()) {
            if directory_id(part)? == root_id {
                return Ok(true);
            }
        }
        for part in root.ancestors().skip(1).filter(|part| part.has_root()) {
            if directory_id(part)? == target_id {
                return Ok(true);
            }
        }
        return Ok(false);
    }
    let root_parts = path_semantic_components(root)?;
    let target_parts = path_semantic_components(target)?;
    Ok(root_parts.starts_with(&target_parts) || target_parts.starts_with(&root_parts))
}

fn path_semantic_components(path: &Path) -> io::Result<Vec<NameKey>> {
    let mut current = PathBuf::new();
    let mut keys = Vec::new();
    for component in path.components() {
        match component {
            std::path::Component::Prefix(prefix) => {
                current.push(prefix.as_os_str());
                keys.push(segment_key(
                    DirCaseSemantics::CaseInsensitive,
                    prefix.as_os_str(),
                ));
            }
            std::path::Component::RootDir => {
                current.push(component.as_os_str());
                keys.push(segment_key(
                    DirCaseSemantics::CaseSensitive,
                    component.as_os_str(),
                ));
            }
            std::path::Component::Normal(segment) => {
                let semantics = directory_semantics(&current)?;
                keys.push(segment_key(semantics, segment));
                current.push(segment);
            }
            _ => {}
        }
    }
    Ok(keys)
}

pub(super) fn prepare(job: &Job, request: Request) -> Result<Transfer, String> {
    let resolve = |path: &Path| directory_chain(path).and_then(|()| fs::canonicalize(path));
    let root = resolve(&request.source).map_err(|e| format!("无法打开源目录：{e}"))?;
    let target = resolve(&request.target).map_err(|e| format!("无法打开目标目录：{e}"))?;
    let root_id = directory_id(&root).map_err(|error| error.to_string())?;
    let target_id = directory_id(&target).map_err(|error| error.to_string())?;
    if roots_overlap(&root, root_id, &target, target_id).map_err(|error| error.to_string())? {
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
    let mut claimed: HashSet<Vec<NameKey>> = HashSet::new();
    let target_semantics = directory_semantics(&target).map_err(|error| error.to_string())?;
    let mut directories: Directories = HashMap::from([(
        Vec::new(),
        PlannedDir {
            identity: Some(target_id),
            semantics: target_semantics,
        },
    )]);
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
            validate_relative_segments(&target, &destination)?;
            let (stamp, _) = Stamp::read_source(source)?;
            if !request.matches_size(stamp.size) {
                return Err(io::Error::other("文件大小已变化，请重新扫描"));
            }
            let (key, available) = plan_destination(&target, &destination, &mut directories)?;
            if !claimed.insert(key) || !available {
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

pub(super) type DirKey = Vec<NameKey>;

#[derive(Clone, Copy)]
pub(super) struct PlannedDir {
    pub(super) identity: Option<(u64, u64)>,
    pub(super) semantics: DirCaseSemantics,
}

pub(super) type Directories = HashMap<DirKey, PlannedDir>;

fn validate_relative_segments(root: &Path, target: &Path) -> io::Result<()> {
    let relative = target.strip_prefix(root).map_err(io::Error::other)?;
    let mut count = 0;
    for component in relative.components() {
        match component {
            std::path::Component::Normal(segment) => {
                validate_segment_os(segment).map_err(io::Error::other)?;
                count += 1;
            }
            _ => return Err(io::Error::other("目标路径包含不受支持的路径分段")),
        }
    }
    if count == 0 {
        return Err(io::Error::other("目标路径无效"));
    }
    Ok(())
}

// Compute the semantic destination key and plan every ancestor directory under `root`
// using the same per-directory case-sensitivity key chain that execution uses.
pub(super) fn plan_destination(
    root: &Path,
    destination: &Path,
    directories: &mut Directories,
) -> io::Result<(Vec<NameKey>, bool)> {
    let relative = destination.strip_prefix(root).map_err(io::Error::other)?;
    let mut current_path = root.to_path_buf();
    let mut current_key: DirKey = Vec::new();
    let root_planned = *directories
        .get(&current_key)
        .ok_or_else(|| io::Error::other("目标目录缺少命名语义记录"))?;
    let mut current_semantics = root_planned.semantics;
    let mut exists = root_planned.identity.is_some();
    let mut components = relative.components().peekable();
    while let Some(component) = components.next() {
        let std::path::Component::Normal(segment) = component else {
            return Err(io::Error::other("目标路径包含不受支持的路径分段"));
        };
        current_key.push(segment_key(current_semantics, segment));
        if components.peek().is_some() {
            current_path.push(segment);
            if let Some(&planned) = directories.get(&current_key) {
                exists = planned.identity.is_some();
                current_semantics = planned.semantics;
            } else if !exists {
                // On Windows, newly created subdirectories inherit their parent's case sensitivity.
                directories.insert(
                    current_key.clone(),
                    PlannedDir {
                        identity: None,
                        semantics: current_semantics,
                    },
                );
            } else {
                match directory_id(&current_path) {
                    Ok(identity) => {
                        let resolved_semantics = directory_semantics(&current_path)?;
                        directories.insert(
                            current_key.clone(),
                            PlannedDir {
                                identity: Some(identity),
                                semantics: resolved_semantics,
                            },
                        );
                        exists = true;
                        current_semantics = resolved_semantics;
                    }
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {
                        directories.insert(
                            current_key.clone(),
                            PlannedDir {
                                identity: None,
                                semantics: current_semantics,
                            },
                        );
                        exists = false;
                    }
                    Err(error) => return Err(error),
                }
            }
        } else {
            let available = if exists { absent(destination)? } else { true };
            return Ok((current_key, available));
        }
    }
    Err(io::Error::other("目标路径无效"))
}

// Pin and verify the target root and its ancestors first, then open or create
// each subdirectory strictly relative to the verified parent handle (no-reparse
// on Windows) so an in-place ancestor junction can never redirect creation outside.
fn prepare_target_parent(
    root: &Path,
    target: &Path,
    directories: &mut Directories,
) -> io::Result<PinnedDirectory> {
    validate_relative_segments(root, target)?;
    let (mut guards, root_actual_id) = protect_directories_with_id(root)?;
    let mut current_key: DirKey = Vec::new();
    let root_planned = directories
        .get(&current_key)
        .copied()
        .ok_or_else(|| io::Error::other("目标目录缺少预览记录"))?;
    let expected_root_id = root_planned
        .identity
        .ok_or_else(|| io::Error::other("目标目录缺少预览记录"))?;
    if root_actual_id != expected_root_id {
        return Err(io::Error::other("目标文件夹在预览后已被替换"));
    }
    let mut current_semantics = root_planned.semantics;
    for path in parent_chain(root, target)?.skip(1) {
        let name = path
            .file_name()
            .ok_or_else(|| io::Error::other("目标子目录名称无效"))?;
        validate_segment_os(name).map_err(io::Error::other)?;
        current_key.push(segment_key(current_semantics, name));
        let expected = directories
            .get_mut(&current_key)
            .ok_or_else(|| io::Error::other("目标目录缺少预览记录"))?;
        if let Some(expected_id) = expected.identity {
            #[cfg(windows)]
            {
                let parent_handle = guards
                    .last()
                    .ok_or_else(|| io::Error::other("缺少已验证的父目录句柄"))?;
                let guard = windows_file::open_subdir_relative(parent_handle, name)?;
                let actual_id = validate_directory_handle(&guard)?;
                if actual_id != expected_id {
                    return Err(io::Error::other("目标文件夹在预览后已被替换"));
                }
                guards.push(guard);
            }
            #[cfg(not(windows))]
            {
                if directory_id(&path)? != expected_id {
                    return Err(io::Error::other("目标文件夹在预览后已被替换"));
                }
            }
        } else {
            #[cfg(test)]
            hooks::run(hooks::Point::BeforeCreateSubdir, &path, target)?;
            #[cfg(windows)]
            {
                let parent_handle = guards
                    .last()
                    .ok_or_else(|| io::Error::other("缺少已验证的父目录句柄"))?;
                let guard = windows_file::create_subdir_relative(parent_handle, name)
                    .map_err(|error| io::Error::other(format!("无法创建目标子目录：{error}")))?;
                let actual_id = validate_directory_handle(&guard)?;
                expected.identity = Some(actual_id);
                guards.push(guard);
            }
            #[cfg(not(windows))]
            {
                fs::create_dir(&path)
                    .map_err(|error| io::Error::other(format!("无法创建目标子目录：{error}")))?;
                expected.identity = Some(directory_id(&path)?);
            }
        }
        current_semantics = expected.semantics;
    }
    Ok(PinnedDirectory { guards })
}

fn verify_target_parent(root: &Path, target: &Path, directories: &Directories) -> io::Result<()> {
    directory_chain(root)?;
    let mut current_key: DirKey = Vec::new();
    let root_planned = directories
        .get(&current_key)
        .copied()
        .ok_or_else(|| io::Error::other("目标目录缺少已验证记录"))?;
    let expected_root_id = root_planned
        .identity
        .ok_or_else(|| io::Error::other("目标目录缺少已验证记录"))?;
    if directory_id(root)? != expected_root_id {
        return Err(io::Error::other("目标文件夹在预览后已被替换"));
    }
    let mut current_semantics = root_planned.semantics;
    for path in parent_chain(root, target)?.skip(1) {
        let name = path
            .file_name()
            .ok_or_else(|| io::Error::other("目标子目录名称无效"))?;
        current_key.push(segment_key(current_semantics, name));
        let planned = directories
            .get(&current_key)
            .copied()
            .ok_or_else(|| io::Error::other("目标目录缺少已验证记录"))?;
        let expected = planned
            .identity
            .ok_or_else(|| io::Error::other("目标目录缺少已验证记录"))?;
        if directory_id(&path)? != expected {
            return Err(io::Error::other("目标文件夹在预览后已被替换"));
        }
        current_semantics = planned.semantics;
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
    let source_name = entry
        .source
        .file_name()
        .ok_or_else(|| io::Error::other("无法读取源文件名"))?;
    validate_segment_os(source_name).map_err(io::Error::other)?;
    validate_relative_segments(root, &entry.target)?;
    let source_dir = entry.protect_source()?;
    entry.stamp.verify(&entry.source)?;
    let target_dir = prepare_target_parent(root, &entry.target, directories)?;
    job.check_cancel()?;
    #[cfg(windows)]
    let target_exists = windows_file::exists_relative(
        target_dir.handle()?,
        entry
            .target
            .file_name()
            .ok_or_else(|| io::Error::other("无法读取目标文件名"))?,
    )?;
    #[cfg(not(windows))]
    let target_exists = !absent(&entry.target)?;
    if target_exists {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "同名文件或目录",
        ));
    }
    if matches!(action, Action::Move) {
        #[cfg(test)]
        let force_copy = hooks::force_cross_volume();
        #[cfg(not(test))]
        let force_copy = false;
        if !force_copy {
            match entry
                .stamp
                .move_source_in_dir(&entry.source, &source_dir, &target_dir, &entry.target)
            {
                Ok(()) => return Ok(()),
                Err(error) if cross_device(&error) => {}
                Err(error) => return Err(error),
            }
        }
    }
    copy_file(
        job,
        entry,
        &source_dir,
        &target_dir,
        root,
        directories,
        action,
        buffer,
        recovery,
    )
}

fn hash_file(
    job: &Job,
    file: &mut fs::File,
    expected_size: u64,
    buffer: &mut [u8],
) -> io::Result<[u8; 32]> {
    file.rewind()?;
    let mut digest = Sha256::new();
    let mut bytes = 0_u64;
    loop {
        job.check_cancel()?;
        let count = file.read(buffer)?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
        bytes += count as u64;
    }
    if bytes != expected_size {
        return Err(io::Error::other(format!(
            "副本大小与源文件不一致（预期 {expected_size} 字节，实际 {bytes} 字节）"
        )));
    }
    Ok(digest.finalize().into())
}

#[cfg(windows)]
fn cross_device(error: &io::Error) -> bool {
    error.raw_os_error() == Some(17)
}

#[cfg(not(windows))]
fn cross_device(error: &io::Error) -> bool {
    error.kind() == io::ErrorKind::CrossesDevices
}

#[cfg(windows)]
struct RelativeTempFile {
    file: fs::File,
    display_path: PathBuf,
    persisted: bool,
}

#[cfg(windows)]
impl RelativeTempFile {
    fn create(parent_handle: &fs::File, parent_path: &Path) -> io::Result<Self> {
        let name = format!(".gogosync-tmp-{}", uuid::Uuid::new_v4());
        let file = windows_file::create_file_relative(parent_handle, std::ffi::OsStr::new(&name))?;
        Ok(Self {
            file,
            display_path: parent_path.join(name),
            persisted: false,
        })
    }

    fn persist_relative(
        mut self,
        target_parent: &fs::File,
        target_name: &std::ffi::OsStr,
    ) -> io::Result<()> {
        windows_file::rename_relative(&self.file, target_parent, target_name)?;
        self.persisted = true;
        Ok(())
    }
}

#[cfg(windows)]
impl Drop for RelativeTempFile {
    fn drop(&mut self) {
        if !self.persisted {
            let _ = windows_file::delete(&self.file);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn copy_file(
    job: &Job,
    entry: &Entry,
    source_dir: &PinnedDirectory,
    target_dir: &PinnedDirectory,
    root: &Path,
    directories: &mut Directories,
    action: Action,
    buffer: &mut [u8],
    recovery: &Path,
) -> io::Result<()> {
    let verify = matches!(action, Action::Move);
    #[cfg(windows)]
    let mut source = entry.stamp.open_source_relative(
        source_dir.handle()?,
        entry
            .source
            .file_name()
            .ok_or_else(|| io::Error::other("无法读取源文件名"))?,
        true,
        verify,
    )?;
    #[cfg(not(windows))]
    let mut source = {
        let _ = (source_dir, target_dir);
        entry.stamp.open_source_path(&entry.source, true, verify)?
    };
    #[cfg(windows)]
    windows_file::require_single_stream(&entry.source)?;
    let parent = entry.target.parent().unwrap();
    #[cfg(test)]
    hooks::run(
        hooks::Point::BeforeCreateTempFile,
        &entry.source,
        &entry.target,
    )?;
    #[cfg(windows)]
    let mut temporary = RelativeTempFile::create(target_dir.handle()?, parent)?;
    #[cfg(not(windows))]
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
        #[cfg(windows)]
        temporary.file.write_all(chunk)?;
        #[cfg(not(windows))]
        temporary.write_all(chunk)?;
        bytes += count as u64;
        if verify {
            digest.update(chunk);
        }
    }
    let expected_digest: [u8; 32] = digest.finalize().into();
    if bytes != entry.stamp.size {
        return Err(io::Error::other("读取大小与预览不一致"));
    }
    #[cfg(windows)]
    {
        temporary.file.set_modified(entry.stamp.modified)?;
        temporary.file.sync_all()?;
        if verify {
            let temp_digest = hash_file(job, &mut temporary.file, entry.stamp.size, buffer)?;
            if temp_digest != expected_digest {
                return Err(io::Error::other("跨卷副本校验失败，已保留源文件"));
            }
        }
    }
    #[cfg(not(windows))]
    {
        temporary.as_file().set_modified(entry.stamp.modified)?;
        temporary.as_file().sync_all()?;
        if verify {
            let mut written = temporary.reopen()?;
            let temp_digest = hash_file(job, &mut written, entry.stamp.size, buffer)?;
            if temp_digest != expected_digest {
                return Err(io::Error::other("跨卷副本校验失败，已保留源文件"));
            }
        }
    }
    entry.stamp.check(Stamp::from_file(&source)?)?;
    verify_target_parent(root, &entry.target, directories)?;
    job.check_cancel()?;
    #[cfg(windows)]
    let target_name = entry
        .target
        .file_name()
        .ok_or_else(|| io::Error::other("无法读取目标文件名"))?;
    if !verify {
        #[cfg(windows)]
        temporary.persist_relative(target_dir.handle()?, target_name)?;
        #[cfg(not(windows))]
        temporary
            .persist_noclobber(&entry.target)
            .map_err(|error| error.error)?;
        return Ok(());
    }
    #[cfg(windows)]
    let target_stamp = Stamp::from_file(&temporary.file)?;
    #[cfg(not(windows))]
    let target_stamp = Stamp::from_file(temporary.as_file())?;
    #[cfg(not(windows))]
    let staged_source = entry
        .source
        .with_file_name(format!(".gogosync-tmp-{}", uuid::Uuid::new_v4()));
    #[cfg(not(windows))]
    let staged = Some(staged_source.as_path());
    #[cfg(windows)]
    let staged = None;
    #[cfg(windows)]
    let copy_path = temporary.display_path.as_path();
    #[cfg(not(windows))]
    let copy_path = temporary.path();
    let journal = recovery::save(
        recovery,
        job,
        &[recovery::Item {
            source: &entry.source,
            temporary: staged,
            target: &entry.target,
            copy: Some(copy_path),
            source_stamp: &entry.stamp,
            copy_stamp: Some(&target_stamp),
        }],
    )?;
    #[cfg(windows)]
    if let Err(error) = temporary.persist_relative(target_dir.handle()?, target_name) {
        let _ = fs::remove_file(journal);
        return Err(error);
    }
    #[cfg(not(windows))]
    if let Err(error) = temporary.persist_noclobber(&entry.target) {
        let _ = fs::remove_file(journal);
        return Err(error.error);
    }
    let result = (|| -> io::Result<()> {
        #[cfg(test)]
        hooks::run(
            hooks::Point::AfterPublishBeforeVerify,
            &entry.source,
            &entry.target,
        )?;
        // Open the published target relative to the verified parent directory handle
        // with write/delete sharing denied, confirm it is the exact published file
        // object, re-hash all bytes directly on this protected handle, and keep the
        // handle open until source cleanup completes.
        #[cfg(windows)]
        let mut target = target_stamp.open_file_in_dir(target_dir.handle()?, target_name, true, false)?;
        #[cfg(not(windows))]
        let mut target = {
            target_stamp.verify(&entry.target)?;
            let file = fs::File::open(&entry.target)?;
            target_stamp.check(Stamp::from_file(&file)?)?;
            file
        };
        let published_digest = hash_file(job, &mut target, entry.stamp.size, buffer)?;
        if published_digest != expected_digest {
            return Err(io::Error::other("已发布目标内容校验失败，已保留源文件"));
        }
        target_stamp.check(Stamp::from_file(&target)?)?;
        #[cfg(windows)]
        validate_directory_handle(target_dir.handle()?)?;
        verify_target_parent(root, &entry.target, directories)?;
        #[cfg(test)]
        hooks::run(
            hooks::Point::AfterVerifyBeforeSourceCleanup,
            &entry.source,
            &entry.target,
        )?;
        #[cfg(windows)]
        {
            windows_file::require_single_stream(&entry.source)?;
            entry.stamp.check(Stamp::from_file(&source)?)?;
            canonical_file_name_from_handle(&source)?;
            windows_file::delete(&source)?;
            drop(source);
        }
        #[cfg(not(windows))]
        {
            entry.stamp.move_source_in_dir(&entry.source, source_dir, source_dir, &staged_source)?;
            if let Err(error) = entry
                .stamp
                .verify(&staged_source)
                .and_then(|()| target_stamp.verify(&entry.target))
                .and_then(|()| fs::remove_file(&staged_source))
            {
                move_new(&staged_source, &entry.source).map_err(|rollback| {
                    io::Error::other(format!(
                        "{error}。无法恢复源名：{rollback}。请检查 {}",
                        display_path(&staged_source)
                    ))
                })?;
                return Err(error);
            }
        }
        drop(target);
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
