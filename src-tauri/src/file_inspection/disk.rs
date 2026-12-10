use super::Job;
use serde::Serialize;
use std::{
    ffi::OsString,
    fs::{self, Metadata, ReadDir},
    path::PathBuf,
};
use uuid::Uuid;

#[cfg(test)]
#[path = "disk_tests.rs"]
mod tests;

const PAGE_SIZE: usize = 40;
const CHART_LIMIT: usize = 8;
const ISSUE_LIMIT: usize = 5;

#[derive(Default)]
struct Directory {
    name: OsString,
    parent: Option<usize>,
    children: Vec<usize>,
    direct_bytes: u64,
    direct_files: u64,
    usage: Usage,
}

#[derive(Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Usage {
    bytes: u64,
    files: u64,
    directories: u64,
    errors: u64,
    skipped: u64,
}

impl Usage {
    fn include(&mut self, other: Self) {
        self.bytes += other.bytes;
        self.files += other.files;
        self.directories += other.directories + 1;
        self.errors += other.errors;
        self.skipped += other.skipped;
    }
}

pub(super) struct Snapshot {
    pub(super) id: Uuid,
    root: PathBuf,
    directories: Vec<Directory>,
    issues: Vec<ScanIssue>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskPage {
    scan_id: Uuid,
    directory_id: usize,
    parent_id: Option<usize>,
    path: String,
    usage: Usage,
    direct_bytes: u64,
    direct_files: u64,
    child_count: usize,
    offset: usize,
    previous_offset: Option<usize>,
    next_offset: Option<usize>,
    children: Vec<Child>,
    chart: Vec<Child>,
    issues: Vec<ScanIssue>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Child {
    id: usize,
    rank: usize,
    name: String,
    usage: Usage,
}

#[derive(Clone, Serialize)]
struct ScanIssue {
    path: String,
    message: String,
}

impl Snapshot {
    pub(super) fn page(&self, scan_id: Uuid, id: usize, offset: usize) -> Result<DiskPage, String> {
        let dir = self.directories.get(id).ok_or("目录不存在，请刷新。")?;
        let children = &dir.children;
        let offset = offset.min(children.len().saturating_sub(1)) / PAGE_SIZE * PAGE_SIZE;
        let end = children.len().min(offset + PAGE_SIZE);
        let row = |rank, child: &usize| Child {
            id: *child,
            rank,
            name: self.directories[*child].name.to_string_lossy().into_owned(),
            usage: self.directories[*child].usage,
        };
        let chart = children
            .iter()
            .enumerate()
            .take(CHART_LIMIT)
            .take_while(|(_, child)| {
                let bytes = self.directories[**child].usage.bytes;
                bytes > 0 && bytes >= dir.usage.bytes.div_ceil(50)
            })
            .map(|(rank, child)| row(rank, child))
            .collect();
        let mut segments = Vec::new();
        let mut current = dir;
        while let Some(parent) = current.parent {
            segments.push(&current.name);
            current = &self.directories[parent];
        }
        let mut path = self.root.clone();
        path.extend(segments.into_iter().rev());
        Ok(DiskPage {
            scan_id,
            directory_id: id,
            parent_id: dir.parent,
            path: path.to_string_lossy().into_owned(),
            usage: dir.usage,
            direct_bytes: dir.direct_bytes,
            direct_files: dir.direct_files,
            child_count: children.len(),
            offset,
            previous_offset: offset.checked_sub(PAGE_SIZE),
            next_offset: (end < children.len()).then_some(end),
            children: children[offset..end]
                .iter()
                .enumerate()
                .map(|(index, child)| row(offset + index, child))
                .collect(),
            chart,
            issues: if id == 0 {
                self.issues.clone()
            } else {
                Vec::new()
            },
        })
    }

    fn record_error(&mut self, id: usize, path: PathBuf, error: std::io::Error, job: &mut Job) {
        self.directories[id].usage.errors += 1;
        job.progress.errors += 1;
        if self.issues.len() < ISSUE_LIMIT {
            self.issues.push(ScanIssue {
                path: path.to_string_lossy().into_owned(),
                message: error.to_string(),
            });
        }
        job.tick();
    }

    fn finish_directory(&mut self, id: usize) {
        let mut children = std::mem::take(&mut self.directories[id].children);
        children.sort_unstable_by(|&left, &right| {
            let left = &self.directories[left];
            let right = &self.directories[right];
            right
                .usage
                .bytes
                .cmp(&left.usage.bytes)
                .then_with(|| left.name.cmp(&right.name))
        });
        self.directories[id].children = children;
        if let Some(parent) = self.directories[id].parent {
            let usage = self.directories[id].usage;
            self.directories[parent].usage.include(usage);
        }
    }
}

struct Frame {
    directory: usize,
    path: PathBuf,
    entries: ReadDir,
}

pub(super) fn scan(root: PathBuf, job: &mut Job) -> Result<Snapshot, String> {
    if !root.is_absolute() {
        return Err("请选择有效的目录。".into());
    }
    job.checkpoint().map_err(|error| error.to_string())?;
    let entries = fs::read_dir(&root).map_err(|error| format!("无法打开所选目录：{error}"))?;
    let mut snapshot = Snapshot {
        id: job.id,
        root: root.clone(),
        directories: vec![Directory::default()],
        issues: Vec::new(),
    };
    let mut stack = vec![Frame {
        directory: 0,
        path: root,
        entries,
    }];
    while let Some(frame) = stack.last_mut() {
        job.checkpoint().map_err(|error| error.to_string())?;
        let id = frame.directory;
        let Some(entry) = frame.entries.next() else {
            snapshot.finish_directory(id);
            stack.pop();
            continue;
        };
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) => {
                snapshot.record_error(id, frame.path.clone(), error, job);
                continue;
            }
        };
        let metadata = match entry.metadata() {
            Ok(metadata) => metadata,
            Err(error) => {
                snapshot.record_error(id, entry.path(), error, job);
                continue;
            }
        };
        let current = &mut snapshot.directories[id];
        if is_link_or_reparse(&metadata) {
            current.usage.skipped += 1;
        } else if metadata.is_file() {
            let bytes = metadata.len();
            current.direct_bytes += bytes;
            current.direct_files += 1;
            current.usage.bytes += bytes;
            current.usage.files += 1;
            job.progress.files += 1;
            job.progress.bytes += bytes;
        } else if metadata.is_dir() {
            let child = snapshot.directories.len();
            let path = entry.path();
            snapshot.directories[id].children.push(child);
            snapshot.directories.push(Directory {
                name: entry.file_name(),
                parent: Some(id),
                ..Directory::default()
            });
            job.progress.directories += 1;
            match open_child(&path) {
                Ok(Some(entries)) => stack.push(Frame {
                    directory: child,
                    path,
                    entries,
                }),
                Ok(None) => {
                    snapshot.directories.pop();
                    snapshot.directories[id].children.pop();
                    snapshot.directories[id].usage.skipped += 1;
                    job.progress.directories -= 1;
                }
                Err(error) => {
                    snapshot.record_error(child, path, error, job);
                    snapshot.finish_directory(child);
                }
            }
        } else {
            current.usage.skipped += 1;
        }
        job.tick();
    }
    job.checkpoint().map_err(|error| error.to_string())?;
    Ok(snapshot)
}

fn open_child(path: &std::path::Path) -> std::io::Result<Option<ReadDir>> {
    // Recheck before descending in case an entry changed after enumeration.
    if is_link_or_reparse(&fs::symlink_metadata(path)?) {
        return Ok(None);
    }
    fs::read_dir(path).map(Some)
}

fn is_link_or_reparse(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0
    }
    #[cfg(not(windows))]
    metadata.file_type().is_symlink()
}
