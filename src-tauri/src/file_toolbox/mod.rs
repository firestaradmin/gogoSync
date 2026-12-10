mod organize;
pub mod recovery;
mod rename;
#[cfg(test)]
mod tests;
#[cfg(windows)]
mod windows_file;

use serde::{Deserialize, Serialize};
use std::{
    fs::{self, Metadata},
    io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering::Relaxed},
        Arc, Mutex,
    },
    time::SystemTime,
};

const LIMIT: usize = 200_000;
const PAGE_SIZE: usize = 80;
static RENAME: Slot = Slot::new();
static ORGANIZE: Slot = Slot::new();

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Tool {
    Rename,
    Organize,
}

impl Tool {
    fn slot(self) -> &'static Slot {
        match self {
            Self::Rename => &RENAME,
            Self::Organize => &ORGANIZE,
        }
    }
}

#[derive(Clone, Copy, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Preparing,
    Ready,
    Running,
    Finished,
    Cancelled,
    Failed,
}

impl Phase {
    fn busy(self) -> bool {
        matches!(self, Self::Preparing | Self::Running)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Ready,
    Skipped,
    Failed,
    Done,
    Cancelled,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    source: String,
    target: String,
    size: Option<u64>,
    status: Status,
    message: String,
}

impl Row {
    fn new(source: &Path, target: Option<&Path>, size: Option<u64>) -> Self {
        Self {
            source: display_path(source),
            target: target.map_or_else(String::new, display_path),
            size,
            status: Status::Ready,
            message: String::new(),
        }
    }

    fn with(mut self, status: Status, message: impl Into<String>) -> Self {
        self.status = status;
        self.message = message.into();
        self
    }
}

#[derive(Default, Clone, Copy, Serialize)]
struct Counts {
    ready: usize,
    skipped: usize,
    failed: usize,
    done: usize,
    cancelled: usize,
}

impl Counts {
    fn count(&mut self, status: Status) -> &mut usize {
        match status {
            Status::Ready => &mut self.ready,
            Status::Skipped => &mut self.skipped,
            Status::Failed => &mut self.failed,
            Status::Done => &mut self.done,
            Status::Cancelled => &mut self.cancelled,
        }
    }
}

enum Plan {
    Rename(Vec<Vec<Entry>>),
    Organize(organize::Transfer),
}

struct Entry {
    row: usize,
    source: PathBuf,
    target: PathBuf,
    stamp: Stamp,
    parent_identity: (u64, u64),
}

struct PinnedDirectory {
    #[allow(dead_code)]
    guards: Vec<fs::File>,
}

impl PinnedDirectory {
    #[cfg(windows)]
    fn handle(&self) -> io::Result<&fs::File> {
        self.guards
            .last()
            .ok_or_else(|| io::Error::other("缺少已固定的目录句柄"))
    }
}

impl Entry {
    fn protect_source(&self) -> io::Result<PinnedDirectory> {
        let parent = self
            .source
            .parent()
            .ok_or_else(|| io::Error::other("源文件缺少父目录"))?;
        let (guards, actual_id) = protect_directories_with_id(parent)?;
        if actual_id != self.parent_identity {
            return Err(io::Error::other("源文件夹在预览后已被替换"));
        }
        Ok(PinnedDirectory { guards })
    }
}

struct Report {
    phase: Phase,
    error: String,
    rows: Vec<Row>,
    counts: Counts,
    plan: Option<Plan>,
}

struct Job {
    id: String,
    cancel: AtomicBool,
    examined: AtomicUsize,
    report: Mutex<Report>,
}

impl Job {
    fn new() -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            cancel: AtomicBool::new(false),
            examined: AtomicUsize::new(0),
            report: Mutex::new(Report {
                phase: Phase::Preparing,
                error: String::new(),
                rows: Vec::new(),
                counts: Counts::default(),
                plan: None,
            }),
        }
    }

    fn cancelled(&self) -> bool {
        self.cancel.load(Relaxed)
    }

    fn check_cancel(&self) -> io::Result<()> {
        if self.cancelled() {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "已取消"));
        }
        Ok(())
    }

    fn append(&self, rows: Vec<Row>) {
        let mut report = self.report.lock().unwrap();
        for row in &rows {
            *report.counts.count(row.status) += 1;
        }
        report.rows.extend(rows);
    }

    fn update(&self, index: usize, status: Status, message: impl Into<String>) {
        let mut report = self.report.lock().unwrap();
        let previous = report.rows[index].status;
        *report.counts.count(previous) -= 1;
        *report.counts.count(status) += 1;
        let row = &mut report.rows[index];
        row.status = status;
        row.message = message.into();
    }

    fn finish(&self, result: Result<Option<Plan>, String>) {
        let mut report = self.report.lock().unwrap();
        let pending = if self.cancelled() {
            report.phase = Phase::Cancelled;
            Some((Status::Cancelled, "取消前尚未执行"))
        } else {
            match result {
                Ok(Some(plan)) => {
                    report.plan = Some(plan);
                    report.phase = Phase::Ready;
                    None
                }
                Ok(None) => {
                    report.phase = Phase::Finished;
                    None
                }
                Err(error) => {
                    report.error = error;
                    report.phase = Phase::Failed;
                    Some((Status::Skipped, "任务结束，尚未执行"))
                }
            }
        };
        if let Some((status, message)) = pending {
            for row in &mut report.rows {
                if row.status == Status::Ready {
                    row.status = status;
                    row.message = message.into();
                }
            }
            let ready = std::mem::take(&mut report.counts.ready);
            *report.counts.count(status) += ready;
        }
    }
}

struct Slot(Mutex<Option<Arc<Job>>>);

impl Slot {
    const fn new() -> Self {
        Self(Mutex::new(None))
    }

    fn start(&self) -> Result<Arc<Job>, String> {
        let mut slot = self.0.lock().unwrap();
        if slot
            .as_ref()
            .is_some_and(|job| job.report.lock().unwrap().phase.busy())
        {
            return Err("上一项任务仍在运行".into());
        }
        let job = Arc::new(Job::new());
        *slot = Some(Arc::clone(&job));
        Ok(job)
    }

    fn get(&self, id: &str) -> Result<Arc<Job>, String> {
        self.0
            .lock()
            .unwrap()
            .as_ref()
            .filter(|job| job.id == id)
            .cloned()
            .ok_or_else(|| "此预览已失效，请重新预览".into())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    phase: Phase,
    cancelling: bool,
    examined: usize,
    total: usize,
    visible: usize,
    counts: Counts,
    error: String,
    rows: Vec<Row>,
}

#[tauri::command]
pub fn file_toolbox_page(
    tool: Tool,
    id: String,
    offset: usize,
    filter: Option<Status>,
) -> Result<Page, String> {
    let job = tool.slot().get(&id)?;
    let report = job.report.lock().unwrap();
    let mut counts = report.counts;
    let (visible, rows) = match filter {
        Some(status) => (
            *counts.count(status),
            report
                .rows
                .iter()
                .filter(|row| row.status == status)
                .skip(offset)
                .take(PAGE_SIZE)
                .cloned()
                .collect(),
        ),
        None => {
            let start = offset.min(report.rows.len());
            let end = (start + PAGE_SIZE).min(report.rows.len());
            (report.rows.len(), report.rows[start..end].to_vec())
        }
    };
    Ok(Page {
        phase: report.phase,
        cancelling: job.cancelled() && report.phase.busy(),
        examined: job.examined.load(Relaxed),
        total: report.rows.len(),
        visible,
        counts: report.counts,
        error: report.error.clone(),
        rows,
    })
}

#[tauri::command]
pub fn file_toolbox_cancel(tool: Tool, id: String) -> Result<(), String> {
    let job = tool.slot().get(&id)?;
    let report = job.report.lock().unwrap();
    if report.phase.busy() {
        job.cancel.store(true, Relaxed);
    }
    Ok(())
}

fn start(
    tool: Tool,
    work: impl FnOnce(&Job) -> Result<Plan, String> + Send + 'static,
) -> Result<String, String> {
    let job = tool.slot().start()?;
    let id = job.id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = work(&job).map(Some);
        job.finish(result);
    });
    Ok(id)
}

#[tauri::command]
pub fn file_toolbox_rename(paths: Vec<PathBuf>, rule: rename::Rule) -> Result<String, String> {
    if paths.is_empty() || paths.len() > LIMIT {
        return Err(format!("请选择 1 至 {LIMIT} 个文件"));
    }
    rule.validate()?;
    start(Tool::Rename, move |job| {
        rename::prepare(job, paths, rule).map(Plan::Rename)
    })
}

#[tauri::command]
pub fn file_toolbox_organize(request: organize::Request) -> Result<String, String> {
    request.validate()?;
    start(Tool::Organize, move |job| {
        organize::prepare(job, request).map(Plan::Organize)
    })
}

#[tauri::command]
pub fn file_toolbox_execute(app: tauri::AppHandle, tool: Tool, id: String) -> Result<(), String> {
    let directory = recovery::root(&app)?;
    let slot = tool.slot().0.lock().unwrap();
    let job = slot
        .as_ref()
        .filter(|job| job.id == id)
        .cloned()
        .ok_or_else(|| "此预览已失效，请重新预览".to_string())?;
    let mut report = job.report.lock().unwrap();
    if report.phase != Phase::Ready || report.counts.ready == 0 {
        return Err("没有可执行的预览".into());
    }
    let operation = crate::sync::PROJECT_OPERATIONS
        .try_write()
        .map_err(|_| "同步、配置或另一项批量操作正在进行，请稍后重试")?;
    let plan = report.plan.take().ok_or("请重新预览")?;
    report.phase = Phase::Running;
    drop(report);
    drop(slot);
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = operation;
        match plan {
            Plan::Rename(groups) => rename::execute(&job, groups, &directory),
            Plan::Organize(transfer) => organize::execute(&job, transfer, &directory),
        }
        job.finish(Ok(None));
    });
    Ok(())
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
struct Stamp {
    size: u64,
    modified: SystemTime,
    created: Option<SystemTime>,
    identity: (u64, u64),
}

impl Stamp {
    fn read(path: &Path) -> io::Result<Self> {
        #[cfg(windows)]
        return Self::from_file(&windows_file::open(path, false, false, false)?);
        #[cfg(not(windows))]
        {
            let metadata = fs::symlink_metadata(path)?;
            let identity = file_identity(&metadata);
            Self::from_metadata(&metadata, identity)
        }
    }

    fn from_file(file: &fs::File) -> io::Result<Self> {
        let metadata = file.metadata()?;
        #[cfg(windows)]
        let identity = windows_file::identity(file)?;
        #[cfg(not(windows))]
        let identity = file_identity(&metadata);
        Self::from_metadata(&metadata, identity)
    }

    fn from_metadata(metadata: &Metadata, identity: (u64, u64)) -> io::Result<Self> {
        if link(metadata) || !metadata.is_file() {
            return Err(io::Error::other("只处理普通文件，已跳过链接或特殊文件"));
        }
        Ok(Self {
            size: metadata.len(),
            modified: metadata.modified()?,
            created: metadata.created().ok(),
            identity,
        })
    }

    fn read_source(path: &Path) -> io::Result<(Self, std::ffi::OsString)> {
        #[cfg(windows)]
        {
            let file = windows_file::open(path, false, false, false)?;
            let stamp = Self::from_file(&file)?;
            let name = canonical_file_name_from_handle(&file)?;
            Ok((stamp, name))
        }
        #[cfg(not(windows))]
        {
            let name = path
                .file_name()
                .ok_or_else(|| io::Error::other("无法读取文件名"))?;
            validate_segment_os(name).map_err(io::Error::other)?;
            Ok((Self::read(path)?, name.to_os_string()))
        }
    }

    fn verify(&self, path: &Path) -> io::Result<()> {
        self.check(Self::read(path)?)
    }

    fn check(&self, actual: Self) -> io::Result<()> {
        // NTFS name tunneling may replace creation time when publishing into a
        // recently vacated name. Volume/file identity still identifies the object.
        if actual.size != self.size
            || actual.modified != self.modified
            || actual.identity != self.identity
            || (!cfg!(windows) && actual.created != self.created)
        {
            return Err(io::Error::other("文件在预览后已变化"));
        }
        Ok(())
    }

    #[cfg(test)]
    fn file(&self, path: &Path, read: bool, delete: bool) -> io::Result<fs::File> {
        #[cfg(windows)]
        // Attribute-only handles do not enforce sharing exclusions. A published
        // cross-volume copy must stay readable and undeletable until source commit.
        let file = windows_file::open(path, read || !delete, delete, true)?;
        #[cfg(not(windows))]
        let file = {
            let _ = (read, delete);
            self.verify(path)?;
            fs::File::open(path)?
        };
        self.check(Self::from_file(&file)?)?;
        Ok(file)
    }

    #[cfg(windows)]
    fn open_source_relative(
        &self,
        parent: &fs::File,
        name: &std::ffi::OsStr,
        read: bool,
        delete: bool,
    ) -> io::Result<fs::File> {
        let file = windows_file::open_file_relative(parent, name, read || !delete, delete, true)?;
        self.check(Self::from_file(&file)?)?;
        canonical_file_name_from_handle(&file)?;
        Ok(file)
    }

    #[cfg(windows)]
    fn open_file_in_dir(
        &self,
        parent: &fs::File,
        name: &std::ffi::OsStr,
        read: bool,
        delete: bool,
    ) -> io::Result<fs::File> {
        let file = windows_file::open_file_relative(parent, name, read || !delete, delete, true)?;
        self.check(Self::from_file(&file)?)?;
        Ok(file)
    }

    #[cfg(not(windows))]
    fn open_source_path(&self, path: &Path, read: bool, delete: bool) -> io::Result<fs::File> {
        let _ = (read, delete);
        let name = path
            .file_name()
            .ok_or_else(|| io::Error::other("无法读取文件名"))?;
        validate_segment_os(name).map_err(io::Error::other)?;
        self.verify(path)?;
        let file = fs::File::open(path)?;
        self.check(Self::from_file(&file)?)?;
        Ok(file)
    }

    fn move_source_in_dir(
        &self,
        source: &Path,
        source_parent: &PinnedDirectory,
        target_parent: &PinnedDirectory,
        target: &Path,
    ) -> io::Result<()> {
        #[cfg(windows)]
        {
            let source_name = source
                .file_name()
                .ok_or_else(|| io::Error::other("无法读取源文件名"))?;
            let target_name = target
                .file_name()
                .ok_or_else(|| io::Error::other("无法读取目标文件名"))?;
            let file = self.open_source_relative(source_parent.handle()?, source_name, false, true)?;
            windows_file::rename_relative(&file, target_parent.handle()?, target_name)
        }
        #[cfg(not(windows))]
        {
            let _ = (source_parent, target_parent);
            let source_name = source
                .file_name()
                .ok_or_else(|| io::Error::other("无法读取源文件名"))?;
            validate_segment_os(source_name).map_err(io::Error::other)?;
            self.verify(source)?;
            move_new(source, target)
        }
    }

    fn move_staged_in_dir(
        &self,
        source: &Path,
        source_parent: &PinnedDirectory,
        target_parent: &PinnedDirectory,
        target: &Path,
    ) -> io::Result<()> {
        #[cfg(windows)]
        {
            let source_name = source
                .file_name()
                .ok_or_else(|| io::Error::other("无法读取源文件名"))?;
            let target_name = target
                .file_name()
                .ok_or_else(|| io::Error::other("无法读取目标文件名"))?;
            let file = self.open_file_in_dir(source_parent.handle()?, source_name, false, true)?;
            windows_file::rename_relative(&file, target_parent.handle()?, target_name)
        }
        #[cfg(not(windows))]
        {
            let _ = (source_parent, target_parent);
            self.verify(source)?;
            move_new(source, target)
        }
    }

    #[cfg(test)]
    fn move_to(&self, source: &Path, target: &Path) -> io::Result<()> {
        let source_parent = source
            .parent()
            .ok_or_else(|| io::Error::other("源文件缺少父目录"))?;
        let target_parent = target
            .parent()
            .ok_or_else(|| io::Error::other("目标文件缺少父目录"))?;
        let (src_guards, _) = protect_directories_with_id(source_parent)?;
        let (dst_guards, _) = protect_directories_with_id(target_parent)?;
        self.move_staged_in_dir(
            source,
            &PinnedDirectory { guards: src_guards },
            &PinnedDirectory { guards: dst_guards },
            target,
        )
    }
}

#[cfg(not(windows))]
fn file_identity(metadata: &Metadata) -> (u64, u64) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (metadata.dev(), metadata.ino())
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        (0, 0)
    }
}

fn directory_id(path: &Path) -> io::Result<(u64, u64)> {
    directory(path)?;
    #[cfg(windows)]
    {
        let file = windows_file::open(path, false, false, false)?;
        validate_directory_handle(&file)
    }
    #[cfg(not(windows))]
    Ok(file_identity(&fs::symlink_metadata(path)?))
}

fn link(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return true;
        }
    }
    metadata.is_symlink()
}

fn internal(name: &std::ffi::OsStr) -> bool {
    crate::sync::project_browser::is_protected_name(&name.to_string_lossy())
}

fn validate_name(name: &str) -> Result<(), String> {
    if crate::sync::project_browser::is_protected_name(name) {
        return Err("名称属于 Git 或 gogoSync 内部保留名称".into());
    }
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || name.chars().any(|c| {
            c.is_control() || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
    {
        return Err("名称含有 Windows 不允许的字符，或以空格、点结尾".into());
    }
    if crate::backup_webdav::validate_segment(name).is_err() {
        return Err("名称是 Windows 保留设备名".into());
    }
    if !crate::sync::project_browser::visible_name(name) {
        return Err("名称属于保留名或不受支持的路径分段".into());
    }
    let length = if cfg!(windows) {
        name.encode_utf16().count()
    } else {
        name.len()
    };
    if length > 255 {
        return Err("文件名过长".into());
    }
    Ok(())
}

fn validate_segment_os(name: &std::ffi::OsStr) -> Result<(), String> {
    let text = name.to_str().ok_or("文件名无法用 Unicode 表示")?;
    validate_name(text)
}

fn directory(path: &Path) -> io::Result<()> {
    let metadata = fs::symlink_metadata(path)?;
    if link(&metadata) || !metadata.is_dir() {
        return Err(io::Error::other("路径包含链接或非目录项"));
    }
    Ok(())
}

fn directory_chain(path: &Path) -> io::Result<()> {
    if !path.is_absolute()
        || path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return Err(io::Error::other("请选择绝对路径"));
    }
    for part in path
        .ancestors()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .filter(|part| part.has_root())
    {
        if part.file_name().is_some_and(internal) {
            return Err(io::Error::other("文件夹是 Git 或 gogoSync 内部目录"));
        }
        directory(part)?;
    }
    Ok(())
}

#[cfg(windows)]
fn validate_directory_handle(file: &fs::File) -> io::Result<(u64, u64)> {
    let metadata = file.metadata()?;
    if link(&metadata) || !metadata.is_dir() {
        return Err(io::Error::other("目录已被替换为链接或非目录项"));
    }
    let normalized = windows_file::normalized_path(file)?;
    for component in Path::new(&normalized).components() {
        if let std::path::Component::Normal(segment) = component {
            if internal(segment) {
                return Err(io::Error::other("文件夹是 Git 或 gogoSync 内部目录"));
            }
        }
    }
    windows_file::identity(file)
}

#[cfg(windows)]
fn canonical_file_name_from_handle(file: &fs::File) -> io::Result<std::ffi::OsString> {
    let normalized = windows_file::normalized_path(file)?;
    let mut last_name = None;
    for component in Path::new(&normalized).components() {
        if let std::path::Component::Normal(segment) = component {
            if internal(segment) {
                return Err(io::Error::other("Git 或 gogoSync 内部文件不参与操作"));
            }
            last_name = Some(segment);
        }
    }
    let final_name = last_name.ok_or_else(|| io::Error::other("无法确认文件的规范长名称"))?;
    validate_segment_os(final_name).map_err(io::Error::other)?;
    Ok(final_name.to_os_string())
}

#[cfg(windows)]
fn pin_directory_checked(path: &Path) -> io::Result<(fs::File, (u64, u64))> {
    if path.file_name().is_some_and(internal) {
        return Err(io::Error::other("文件夹是 Git 或 gogoSync 内部目录"));
    }
    // Attribute-only handles do not participate in Windows sharing checks.
    let file = windows_file::pin_directory(path)?;
    let identity = validate_directory_handle(&file)?;
    Ok((file, identity))
}

// Keep ancestor directory objects from being renamed/replaced while a Windows
// operation uses an absolute destination. Opening each child happens after its
// parent is pinned, so junction replacement cannot redirect a later publication.
fn protect_directories_with_id(path: &Path) -> io::Result<(Vec<fs::File>, (u64, u64))> {
    directory_chain(path)?;
    #[cfg(windows)]
    {
        let mut guards = Vec::new();
        let mut last_id = None;
        for part in path
            .ancestors()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .filter(|part| part.has_root())
        {
            let (file, identity) = pin_directory_checked(part)?;
            guards.push(file);
            last_id = Some(identity);
        }
        let identity = last_id.ok_or_else(|| io::Error::other("无法确认目录身份"))?;
        Ok((guards, identity))
    }
    #[cfg(not(windows))]
    {
        Ok((Vec::new(), directory_id(path)?))
    }
}

#[cfg(test)]
fn protect_directories(path: &Path) -> io::Result<Vec<fs::File>> {
    protect_directories_with_id(path).map(|(guards, _)| guards)
}

fn absent(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(false),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(true),
        Err(error) => Err(error),
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum DirCaseSemantics {
    CaseSensitive,
    CaseInsensitive,
}

#[cfg(windows)]
#[derive(Clone, Debug)]
struct NameKey {
    semantics: DirCaseSemantics,
    wide: Vec<u16>,
    folded: Vec<u16>,
}

#[cfg(windows)]
impl PartialEq for NameKey {
    fn eq(&self, other: &Self) -> bool {
        match (self.semantics, other.semantics) {
            (DirCaseSemantics::CaseSensitive, DirCaseSemantics::CaseSensitive) => {
                self.wide == other.wide
            }
            (DirCaseSemantics::CaseInsensitive, DirCaseSemantics::CaseInsensitive) => {
                windows_file::ordinal_eq_ignore_case(&self.wide, &other.wide)
            }
            _ => false,
        }
    }
}

#[cfg(windows)]
impl Eq for NameKey {}

#[cfg(windows)]
impl std::hash::Hash for NameKey {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        std::mem::discriminant(&self.semantics).hash(state);
        self.folded.hash(state);
    }
}

#[cfg(not(windows))]
#[derive(Clone, PartialEq, Eq, Hash, Debug)]
struct NameKey(std::ffi::OsString);

fn directory_semantics(path: &Path) -> io::Result<DirCaseSemantics> {
    #[cfg(windows)]
    {
        if windows_file::directory_case_sensitive(path)? {
            Ok(DirCaseSemantics::CaseSensitive)
        } else {
            Ok(DirCaseSemantics::CaseInsensitive)
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = path;
        Ok(DirCaseSemantics::CaseInsensitive)
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = path;
        Ok(DirCaseSemantics::CaseSensitive)
    }
}

fn segment_key(semantics: DirCaseSemantics, name: &std::ffi::OsStr) -> NameKey {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        let wide: Vec<u16> = name.encode_wide().collect();
        let folded = match semantics {
            DirCaseSemantics::CaseSensitive => wide.clone(),
            DirCaseSemantics::CaseInsensitive => windows_file::fold_ordinal_wide(&wide),
        };
        NameKey {
            semantics,
            wide,
            folded,
        }
    }
    #[cfg(not(windows))]
    {
        match semantics {
            DirCaseSemantics::CaseSensitive => NameKey(name.to_os_string()),
            DirCaseSemantics::CaseInsensitive => {
                // Single-codepoint uppercase mapping avoids multi-char expansions like ß -> SS.
                let mapped: String = name
                    .to_string_lossy()
                    .chars()
                    .map(|c| {
                        let mut upper = c.to_uppercase();
                        match (upper.next(), upper.next()) {
                            (Some(single), None) => single,
                            _ => c,
                        }
                    })
                    .collect();
                NameKey(std::ffi::OsString::from(mapped))
            }
        }
    }
}

fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(network) = text.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{network}");
        }
        if let Some(local) = text.strip_prefix(r"\\?\") {
            return local.into();
        }
    }
    text.into_owned()
}

#[cfg(not(windows))]
fn move_new(source: &Path, target: &Path) -> io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "android"))]
    {
        use rustix::fs::{renameat_with, RenameFlags, CWD};
        renameat_with(CWD, source, CWD, target, RenameFlags::NOREPLACE).map_err(Into::into)
    }
    #[cfg(not(any(
        windows,
        target_os = "linux",
        target_os = "macos",
        target_os = "android"
    )))]
    {
        let _ = (source, target);
        Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "此平台没有可用的防覆盖移动方式",
        ))
    }
}
