use super::*;
use std::collections::{HashMap, VecDeque};
use unicode_segmentation::UnicodeSegmentation;

#[cfg(test)]
pub(super) mod hooks {
    use super::*;
    use std::cell::RefCell;

    type Callback = Box<dyn FnMut(&[PathBuf], &[PathBuf], &[PathBuf]) -> io::Result<()>>;

    thread_local! {
        static AFTER_STAGE: RefCell<Option<Callback>> = const { RefCell::new(None) };
    }

    pub(crate) struct Guard;

    impl Drop for Guard {
        fn drop(&mut self) {
            AFTER_STAGE.with(|hook| {
                *hook.borrow_mut() = None;
            });
        }
    }

    pub(crate) fn on_after_stage(callback: Callback) -> Guard {
        AFTER_STAGE.with(|hook| {
            *hook.borrow_mut() = Some(callback);
        });
        Guard
    }

    pub(super) fn run_after_stage(
        sources: &[PathBuf],
        temporaries: &[PathBuf],
        targets: &[PathBuf],
    ) -> io::Result<()> {
        AFTER_STAGE.with(|hook| {
            if let Some(callback) = hook.borrow_mut().as_mut() {
                callback(sources, temporaries, targets)
            } else {
                Ok(())
            }
        })
    }
}

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "camelCase")]
pub enum Method {
    Insert {
        start: i64,
        step: i64,
        digits: usize,
        position: usize,
    },
    Number {
        start: i64,
        step: i64,
        digits: usize,
    },
    Prefix {
        text: String,
    },
    Suffix {
        text: String,
    },
    Replace {
        find: String,
        replacement: String,
    },
    Remove {
        count: usize,
        tail: bool,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rule {
    preserve_extension: bool,
    #[serde(flatten)]
    method: Method,
}

impl Rule {
    pub(super) fn validate(&self) -> Result<(), String> {
        match &self.method {
            Method::Insert { step, digits, .. } | Method::Number { step, digits, .. }
                if *step == 0 || !(1..=19).contains(digits) =>
            {
                Err("编号步长须为非零整数，位数须为 1 至 19".into())
            }
            Method::Replace { find, .. } if find.is_empty() => Err("请输入查找关键字".into()),
            Method::Remove { count: 0, .. } => Err("移除字符数须大于 0".into()),
            _ => Ok(()),
        }
    }

    fn name(&self, path: &Path, index: usize) -> Result<String, String> {
        let original = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("文件名无法用 Unicode 表示")?;
        let (subject, extension) = if self.preserve_extension {
            let stem = path
                .file_stem()
                .and_then(|name| name.to_str())
                .ok_or("无法读取文件名主体")?;
            (stem, &original[stem.len()..])
        } else {
            (original, "")
        };
        let number = |start: i64, step: i64, digits: usize| -> Result<String, String> {
            let value = step
                .checked_mul(index as i64)
                .and_then(|n| start.checked_add(n))
                .ok_or("编号超出整数范围")?;
            let width = digits + usize::from(value < 0);
            Ok(format!("{value:0width$}"))
        };
        let name = match &self.method {
            Method::Insert {
                start,
                step,
                digits,
                position,
            } => {
                let mut characters = subject.grapheme_indices(true);
                let at = if *position == 0 {
                    0
                } else {
                    let (i, character) = characters
                        .nth(position - 1)
                        .ok_or("插入位置超过文件名长度")?;
                    i + character.len()
                };
                format!(
                    "{}{}{}",
                    &subject[..at],
                    number(*start, *step, *digits)?,
                    &subject[at..]
                )
            }
            Method::Number {
                start,
                step,
                digits,
            } => number(*start, *step, *digits)?,
            Method::Prefix { text } => format!("{text}{subject}"),
            Method::Suffix { text } => format!("{subject}{text}"),
            Method::Replace { find, replacement } => subject.replace(find, replacement),
            Method::Remove { count, tail } => {
                let characters: Vec<_> = subject.graphemes(true).collect();
                let remaining = characters
                    .len()
                    .checked_sub(*count)
                    .ok_or("移除数量超过文件名长度")?;
                if *tail {
                    characters[..remaining].concat()
                } else {
                    characters[*count..].concat()
                }
            }
        };
        if name.is_empty() {
            return Err("文件名主体不能为空".into());
        }
        let name = name + extension;
        validate_name(&name)?;
        Ok(name)
    }
}

type EntryKey = ((u64, u64), NameKey);

pub(super) fn prepare(
    job: &Job,
    mut paths: Vec<PathBuf>,
    rule: Rule,
) -> Result<Vec<Vec<Entry>>, String> {
    let mut parents: HashMap<PathBuf, Result<(PathBuf, (u64, u64), DirCaseSemantics), String>> =
        HashMap::new();
    let mut parent_meta: HashMap<PathBuf, ((u64, u64), DirCaseSemantics)> = HashMap::new();
    for path in &mut paths {
        job.check_cancel().map_err(|e| e.to_string())?;
        if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
            let resolved = parents.entry(parent.to_owned()).or_insert_with(|| {
                let canonical = directory_chain(parent)
                    .and_then(|()| fs::canonicalize(parent))
                    .map_err(|error| error.to_string())?;
                let identity = directory_id(&canonical).map_err(|error| error.to_string())?;
                let semantics =
                    directory_semantics(&canonical).map_err(|error| error.to_string())?;
                Ok((canonical, identity, semantics))
            });
            if let Ok((canonical, identity, semantics)) = resolved {
                parent_meta
                    .entry(canonical.clone())
                    .or_insert((*identity, *semantics));
                *path = canonical.join(name);
            }
        }
    }
    paths.sort();
    paths.dedup();
    let mut rows = Vec::with_capacity(paths.len());
    let mut entries = Vec::with_capacity(paths.len());
    let mut source_to_row: HashMap<EntryKey, usize> = HashMap::with_capacity(paths.len());
    let mut target_to_row: HashMap<EntryKey, usize> = HashMap::with_capacity(paths.len());
    let mut dependency = vec![None; paths.len()];
    let mut dependent = vec![None; paths.len()];

    for (index, source) in paths.into_iter().enumerate() {
        job.check_cancel().map_err(|e| e.to_string())?;
        job.examined.store(index + 1, Relaxed);
        let parent_info = (|| -> Result<((u64, u64), DirCaseSemantics), String> {
            let parent = source.parent().ok_or("无法读取父目录")?;
            if let Some(Err(error)) = parents.get(parent) {
                return Err(error.clone());
            }
            parent_meta
                .get(parent)
                .copied()
                .ok_or_else(|| "无法读取父目录".into())
        })();
        let (parent_identity, semantics) = match parent_info {
            Ok(info) => info,
            Err(error) => {
                rows.push(Row::new(&source, None, None).with(Status::Failed, error));
                entries.push(None);
                continue;
            }
        };
        let Some(source_name) = source.file_name() else {
            rows.push(Row::new(&source, None, None).with(Status::Failed, "无法读取文件名"));
            entries.push(None);
            continue;
        };
        let input_key = (parent_identity, segment_key(semantics, source_name));
        let resolved_source = (|| -> Result<(PathBuf, std::ffi::OsString, Stamp), String> {
            if internal(source_name) {
                return Err("Git 或 gogoSync 内部文件不参与重命名".into());
            }
            validate_segment_os(source_name)?;
            let (stamp, canonical_name) =
                Stamp::read_source(&source).map_err(|error| error.to_string())?;
            if internal(&canonical_name) {
                return Err("Git 或 gogoSync 内部文件不参与重命名".into());
            }
            validate_segment_os(&canonical_name)?;
            let canonical_source = source.with_file_name(&canonical_name);
            Ok((canonical_source, canonical_name, stamp))
        })();
        let (canonical_source, canonical_name, stamp) = match resolved_source {
            Ok(resolved) => resolved,
            Err(error) => {
                if let Some(previous) = source_to_row.insert(input_key, index) {
                    reject(
                        &mut rows,
                        previous,
                        "选中的源路径在当前平台可能指向同一文件",
                    );
                }
                rows.push(Row::new(&source, None, None).with(Status::Failed, error));
                entries.push(None);
                continue;
            }
        };
        let source_key = (parent_identity, segment_key(semantics, &canonical_name));
        if let Some(previous) = source_to_row.insert(source_key, index) {
            reject(
                &mut rows,
                previous,
                "选中的源路径在当前平台可能指向同一文件",
            );
            rows.push(
                Row::new(&canonical_source, None, None)
                    .with(Status::Failed, "选中的源路径在当前平台可能指向同一文件"),
            );
            entries.push(None);
            continue;
        }
        match rule.name(&canonical_source, index) {
            Ok(name) => {
                let target = canonical_source.with_file_name(name);
                let row = Row::new(&canonical_source, Some(&target), Some(stamp.size));
                if canonical_source.file_name() == target.file_name() {
                    rows.push(row.with(Status::Skipped, "名称不变"));
                    entries.push(None);
                    continue;
                }
                rows.push(row);
                let target_key = (
                    parent_identity,
                    segment_key(semantics, target.file_name().unwrap()),
                );
                if let Some(previous) = target_to_row.insert(target_key, index) {
                    reject(&mut rows, previous, "多个文件生成了相同名称");
                    reject(&mut rows, index, "多个文件生成了相同名称");
                }
                entries.push(Some(Entry {
                    row: index,
                    source: canonical_source,
                    target,
                    stamp,
                    parent_identity,
                }));
            }
            Err(error) => {
                rows.push(Row::new(&canonical_source, None, None).with(Status::Failed, error));
                entries.push(None);
            }
        }
    }

    for entry in entries.iter().flatten() {
        job.check_cancel().map_err(|e| e.to_string())?;
        if rows[entry.row].status != Status::Ready {
            continue;
        }
        let semantics = parent_meta
            .get(entry.source.parent().unwrap())
            .map(|(_, semantics)| *semantics)
            .unwrap_or(DirCaseSemantics::CaseInsensitive);
        let target_key = (
            entry.parent_identity,
            segment_key(semantics, entry.target.file_name().unwrap()),
        );
        match absent(&entry.target) {
            Ok(true) => {}
            Ok(false) => match source_to_row.get(&target_key).copied() {
                Some(other) if other != entry.row => {
                    dependency[entry.row] = Some(other);
                    dependent[other] = Some(entry.row);
                }
                Some(_) if entry.stamp.verify(&entry.target).is_ok() => {}
                _ => reject(&mut rows, entry.row, "目标位置已有同名文件或目录"),
            },
            Err(error) => reject(&mut rows, entry.row, error.to_string()),
        }
    }
    let mut blocked: VecDeque<_> = (0..rows.len())
        .filter(|&i| rows[i].status != Status::Ready)
        .collect();
    while let Some(i) = blocked.pop_front() {
        if let Some(other) = dependent[i].filter(|&j| rows[j].status == Status::Ready) {
            reject(&mut rows, other, "依赖的同名源文件无法改名");
            blocked.push_back(other);
        }
    }
    let mut groups = Vec::new();
    for i in 0..entries.len() {
        if rows[i].status != Status::Ready || entries[i].is_none() {
            continue;
        }
        let mut group = Vec::new();
        let mut pending = vec![i];
        while let Some(index) = pending.pop() {
            if let Some(entry) = entries[index].take() {
                group.push(entry);
                pending.extend(dependency[index]);
                pending.extend(dependent[index]);
            }
        }
        groups.push(group);
    }
    job.append(rows);
    Ok(groups)
}

fn reject(rows: &mut [Row], index: usize, message: impl Into<String>) {
    rows[index].status = Status::Failed;
    rows[index].message = message.into();
}

pub(super) fn execute(job: &Job, groups: Vec<Vec<Entry>>, recovery: &Path) {
    for group in groups {
        if job.cancelled() {
            break;
        }
        if let Err(error) = execute_group(job, &group, recovery) {
            for entry in &group {
                if job.report.lock().unwrap().rows[entry.row].status == Status::Ready {
                    job.update(
                        entry.row,
                        if job.cancelled() {
                            Status::Cancelled
                        } else {
                            Status::Failed
                        },
                        &error,
                    );
                }
            }
        }
    }
}

fn execute_group(job: &Job, entries: &[Entry], recovery: &Path) -> Result<(), String> {
    let mut parent_dirs: HashMap<&Path, PinnedDirectory> = HashMap::new();
    for entry in entries {
        let source_name = entry.source.file_name().ok_or("无法读取源文件名")?;
        let target_name = entry.target.file_name().ok_or("无法读取目标文件名")?;
        validate_segment_os(source_name)?;
        validate_segment_os(target_name)?;
        let parent = entry.source.parent().ok_or("源文件缺少父目录")?;
        if !parent_dirs.contains_key(parent) {
            let pinned = entry.protect_source().map_err(|error| error.to_string())?;
            parent_dirs.insert(parent, pinned);
        } else if directory_id(parent).map_err(|error| error.to_string())? != entry.parent_identity
        {
            return Err("源文件夹在预览后已被替换".into());
        }
    }
    if let [entry] = entries {
        let parent = entry.source.parent().unwrap();
        let parent_dir = &parent_dirs[parent];
        let semantics = directory_semantics(parent).map_err(|error| error.to_string())?;
        if segment_key(semantics, entry.source.file_name().unwrap())
            != segment_key(semantics, entry.target.file_name().unwrap())
        {
            directory_chain(parent)
                .and_then(|()| job.check_cancel())
                .and_then(|()| {
                    entry
                        .stamp
                        .move_source_in_dir(&entry.source, parent_dir, parent_dir, &entry.target)
                })
                .map_err(|error| format!("改名未完成：{error}"))?;
            job.update(entry.row, Status::Done, "");
            return Ok(());
        }
    }
    let temporary: Vec<_> = entries
        .iter()
        .map(|entry| {
            entry
                .source
                .with_file_name(format!(".gogosync-tmp-{}", uuid::Uuid::new_v4()))
        })
        .collect();
    let records: Vec<_> = entries
        .iter()
        .zip(&temporary)
        .map(|(entry, path)| recovery::Item {
            source: &entry.source,
            temporary: Some(path),
            target: &entry.target,
            copy: None,
            source_stamp: &entry.stamp,
            copy_stamp: None,
        })
        .collect();
    job.check_cancel().map_err(|error| error.to_string())?;
    let journal = recovery::save(recovery, job, &records)
        .map_err(|error| format!("无法保存改名恢复记录：{error}"))?;
    let mut staged = 0;
    let mut published = 0;
    let result = (|| -> io::Result<()> {
        for (entry, temporary) in entries.iter().zip(&temporary) {
            job.check_cancel()?;
            let parent = entry.source.parent().unwrap();
            let parent_dir = &parent_dirs[parent];
            directory_chain(parent)?;
            entry
                .stamp
                .move_source_in_dir(&entry.source, parent_dir, parent_dir, temporary)?;
            staged += 1;
        }
        #[cfg(test)]
        {
            let sources: Vec<_> = entries.iter().map(|entry| entry.source.clone()).collect();
            let targets: Vec<_> = entries.iter().map(|entry| entry.target.clone()).collect();
            hooks::run_after_stage(&sources, &temporary, &targets)?;
        }
        job.check_cancel()?;
        // Commit this connected chain or cycle together. Cancellation resumes at the next group.
        for (entry, temporary) in entries.iter().zip(&temporary) {
            let parent_dir = &parent_dirs[entry.source.parent().unwrap()];
            entry
                .stamp
                .move_staged_in_dir(temporary, parent_dir, parent_dir, &entry.target)?;
            published += 1;
        }
        for entry in entries {
            job.update(entry.row, Status::Done, "");
        }
        Ok(())
    })();
    if let Err(error) = result {
        let mut needs_recovery = false;
        for (entry, temporary) in entries.iter().zip(&temporary).take(published) {
            let parent_dir = &parent_dirs[entry.source.parent().unwrap()];
            if let Err(rollback) =
                entry
                    .stamp
                    .move_staged_in_dir(&entry.target, parent_dir, parent_dir, temporary)
            {
                needs_recovery = true;
                job.update(
                    entry.row,
                    Status::Failed,
                    format!(
                        "无法移回已写入的目标：{rollback}。请检查 {}",
                        display_path(&entry.target)
                    ),
                );
            }
        }
        for (entry, temporary) in entries.iter().zip(&temporary).take(staged) {
            if job.report.lock().unwrap().rows[entry.row].status != Status::Ready {
                continue;
            }
            let parent_dir = &parent_dirs[entry.source.parent().unwrap()];
            if let Err(rollback) =
                entry
                    .stamp
                    .move_staged_in_dir(temporary, parent_dir, parent_dir, &entry.source)
            {
                needs_recovery = true;
                job.update(
                    entry.row,
                    Status::Failed,
                    format!(
                        "无法恢复原名：{rollback}。请检查 {}",
                        display_path(temporary)
                    ),
                );
            }
        }
        if !needs_recovery {
            let _ = fs::remove_file(journal);
        }
        return Err(format!("改名未完成：{error}"));
    }
    let _ = fs::remove_file(journal);
    Ok(())
}
