use super::*;
use std::collections::{HashMap, VecDeque};
use unicode_segmentation::UnicodeSegmentation;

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
        valid_name(&name)?;
        Ok(name)
    }
}

fn valid_name(name: &str) -> Result<(), String> {
    if name.ends_with(['.', ' '])
        || name.chars().any(|c| {
            c <= '\u{1f}' || matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*')
        })
    {
        return Err("名称含有 Windows 不允许的字符，或以空格、点结尾".into());
    }
    let first = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end_matches(' ')
        .to_ascii_uppercase();
    let device = first
        .strip_prefix("COM")
        .or_else(|| first.strip_prefix("LPT"));
    if matches!(
        first.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || device.is_some_and(|n| {
        matches!(
            n,
            "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
        )
    }) {
        return Err("名称是 Windows 保留设备名".into());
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

pub(super) fn prepare(
    job: &Job,
    mut paths: Vec<PathBuf>,
    rule: Rule,
) -> Result<Vec<Vec<Entry>>, String> {
    let mut parents = HashMap::new();
    for path in &mut paths {
        job.check_cancel().map_err(|e| e.to_string())?;
        if let (Some(parent), Some(name)) = (path.parent(), path.file_name()) {
            let resolved = parents.entry(parent.to_owned()).or_insert_with(|| {
                directory_chain(parent)
                    .and_then(|()| fs::canonicalize(parent))
                    .map_err(|error| error.to_string())
            });
            if let Ok(resolved) = resolved {
                *path = resolved.join(name);
            }
        }
    }
    paths.sort();
    paths.dedup();
    let mut rows = Vec::with_capacity(paths.len());
    let mut entries = Vec::with_capacity(paths.len());
    let mut source_to_row = HashMap::with_capacity(paths.len());
    let mut target_to_row = HashMap::with_capacity(paths.len());
    let mut dependency = vec![None; paths.len()];
    let mut dependent = vec![None; paths.len()];

    for (index, source) in paths.into_iter().enumerate() {
        job.check_cancel().map_err(|e| e.to_string())?;
        job.examined.store(index + 1, Relaxed);
        let result = (|| -> Result<(PathBuf, Stamp), String> {
            let parent = source.parent().ok_or("无法读取父目录")?;
            if let Some(Err(error)) = parents.get(parent) {
                return Err(error.clone());
            }
            if source.file_name().is_some_and(internal) {
                return Err("Git 或 gogoSync 内部文件不参与重命名".into());
            }
            let name = rule.name(&source, index)?;
            let stamp = Stamp::read(&source).map_err(|e| e.to_string())?;
            Ok((source.with_file_name(name), stamp))
        })();
        let source_key = path_key(&source);
        if let Some(previous) = source_to_row.insert(source_key, index) {
            reject(
                &mut rows,
                previous,
                "选中的源路径在当前平台可能指向同一文件",
            );
            rows.push(
                Row::new(&source, None, None)
                    .with(Status::Failed, "选中的源路径在当前平台可能指向同一文件"),
            );
            entries.push(None);
            continue;
        }
        match result {
            Ok((target, stamp)) => {
                let row = Row::new(&source, Some(&target), Some(stamp.size));
                if source.file_name() == target.file_name() {
                    rows.push(row.with(Status::Skipped, "名称不变"));
                    entries.push(None);
                    continue;
                }
                rows.push(row);
                if let Some(previous) = target_to_row.insert(path_key(&target), index) {
                    reject(&mut rows, previous, "多个文件生成了相同名称");
                    reject(&mut rows, index, "多个文件生成了相同名称");
                }
                let parent_identity =
                    directory_id(source.parent().unwrap()).map_err(|error| error.to_string())?;
                entries.push(Some(Entry {
                    row: index,
                    source,
                    target,
                    stamp,
                    parent_identity,
                }));
            }
            Err(error) => {
                rows.push(Row::new(&source, None, None).with(Status::Failed, error));
                entries.push(None);
            }
        }
    }

    for entry in entries.iter().flatten() {
        job.check_cancel().map_err(|e| e.to_string())?;
        if rows[entry.row].status != Status::Ready {
            continue;
        }
        match absent(&entry.target) {
            Ok(true) => {}
            Ok(false) => match source_to_row.get(&path_key(&entry.target)).copied() {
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
    let mut guards = Vec::new();
    let mut parents = std::collections::HashSet::new();
    for entry in entries {
        if parents.insert(entry.source.parent().unwrap()) {
            guards.extend(entry.protect_source().map_err(|error| error.to_string())?);
        } else if directory_id(entry.source.parent().unwrap()).map_err(|error| error.to_string())?
            != entry.parent_identity
        {
            return Err("源文件夹在预览后已被替换".into());
        }
    }
    if let [entry] = entries {
        if path_key(&entry.source) != path_key(&entry.target) {
            directory_chain(entry.source.parent().unwrap())
                .and_then(|()| job.check_cancel())
                .and_then(|()| entry.stamp.move_to(&entry.source, &entry.target))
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
            directory_chain(entry.source.parent().unwrap())?;
            entry.stamp.move_to(&entry.source, temporary)?;
            staged += 1;
        }
        job.check_cancel()?;
        // Commit this connected chain or cycle together. Cancellation resumes at the next group.
        for (entry, temporary) in entries.iter().zip(&temporary) {
            entry.stamp.move_to(temporary, &entry.target)?;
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
            if let Err(rollback) = entry.stamp.move_to(&entry.target, temporary) {
                needs_recovery = true;
                job.update(
                    entry.row,
                    Status::Failed,
                    format!(
                        "无法移回已写入的目标：{rollback}。请检查 {}",
                        entry.target.display()
                    ),
                );
            }
        }
        for (entry, temporary) in entries.iter().zip(&temporary).take(staged) {
            if job.report.lock().unwrap().rows[entry.row].status != Status::Ready {
                continue;
            }
            if let Err(rollback) = entry.stamp.move_to(temporary, &entry.source) {
                needs_recovery = true;
                job.update(
                    entry.row,
                    Status::Failed,
                    format!("无法恢复原名：{rollback}。请检查 {}", temporary.display()),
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
