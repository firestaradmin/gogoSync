use std::collections::BTreeMap;
use std::fs::File;
use std::io::{Read, Write};

use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::engine::{is_internal, validate_segment, FileEntry, Remote, Version};
use super::state::ProjectState;

const HEAD: &str = ".gogosync/HEAD";
const SCHEMA: u32 = 1;
const RETAINED_INDEXES: usize = 5;
const READ_ATTEMPTS: usize = 3;
const HEAD_LIMIT: u64 = 4096;
const INDEX_LIMIT: u64 = 32 * 1024 * 1024;

#[derive(Deserialize, Eq, PartialEq, Serialize)]
struct Head {
    schema: u32,
    project: Uuid,
    revision: Uuid,
    sha256: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    recent: Vec<Uuid>,
}

#[derive(Clone, Deserialize, Eq, PartialEq, Serialize)]
pub(super) struct FileRecord {
    pub hash: String,
    pub size: Option<u64>,
}

#[derive(Deserialize, Serialize)]
struct Index {
    head: Head,
    files: BTreeMap<String, FileRecord>,
}

#[derive(Default)]
pub(super) struct SharedIndex {
    index: Option<Index>,
    head_version: Option<Version>,
    repair_head: Option<Head>,
}

impl SharedIndex {
    pub fn load(
        remote: &Remote,
        project: Uuid,
        state: &ProjectState,
        repair: bool,
    ) -> Result<Self> {
        Self::load_with(project, state, repair, |path, limit| {
            read(remote, path, limit)
        })
    }

    fn load_with(
        project: Uuid,
        state: &ProjectState,
        repair: bool,
        mut read: impl FnMut(&str, u64) -> Result<Option<(Vec<u8>, Version)>>,
    ) -> Result<Self> {
        let cached = state.get("shared_index")?;
        for _ in 0..READ_ATTEMPTS {
            let Some((bytes, version)) = read(HEAD, HEAD_LIMIT)? else {
                return Ok(Self::default());
            };
            let mut shared = Self {
                head_version: Some(version),
                ..Self::default()
            };
            if repair {
                shared.repair_head = parse_head(&bytes, project).ok();
                return Ok(shared);
            }
            let head = parse_head(&bytes, project)?;
            if let Some(cached) = &cached {
                let mut index: Index = serde_json::from_str(cached)?;
                if index.head.revision == head.revision && index.head.sha256 == head.sha256 {
                    index.head = head;
                    shared.index = Some(index);
                    return Ok(shared);
                }
            }
            let Some((bytes, version)) = read(&index_path(head.revision), INDEX_LIMIT)? else {
                // A writer may have pruned the old revision since we read HEAD.
                continue;
            };
            if version.hash != head.sha256 {
                bail!("共享索引版本文件校验失败");
            }
            let files = serde_json::from_slice(&bytes).context("共享索引清单无效")?;
            validate_files(&files)?;
            let index = Index { head, files };
            state.put("shared_index", &serde_json::to_string(&index)?)?;
            shared.index = Some(index);
            return Ok(shared);
        }
        bail!("共享索引版本文件缺失，重新读取 HEAD 后仍不可用")
    }

    pub fn differs_from(
        &self,
        baseline: &BTreeMap<String, Version>,
        rules: &super::rules::Rules,
    ) -> bool {
        let Some(index) = &self.index else {
            return false;
        };
        let baseline_count = baseline
            .keys()
            .filter(|path| !rules.excludes_file(path))
            .count();
        let files = index
            .files
            .iter()
            .filter(|(path, _)| !rules.excludes_file(path));
        baseline_count != 0
            && (files.clone().count() != baseline_count
                || files.into_iter().any(|(path, record)| {
                    baseline
                        .get(path)
                        .is_none_or(|base| base.hash != record.hash)
                }))
    }

    pub fn ignored_files(&self, rules: &super::rules::Rules) -> BTreeMap<String, FileRecord> {
        self.index
            .iter()
            .flat_map(|index| &index.files)
            .filter(|(path, _)| rules.excludes_file(path))
            .map(|(path, record)| (path.clone(), record.clone()))
            .collect()
    }

    pub fn revision(&self) -> Option<Uuid> {
        self.index.as_ref().map(|index| index.head.revision)
    }

    pub fn disagrees_with(&self, path: &str, hash: &str) -> bool {
        self.index.as_ref().is_some_and(|index| {
            index
                .files
                .get(path)
                .is_none_or(|record| record.hash != hash)
        })
    }

    pub fn publish_removals(
        self,
        remote: &Remote,
        project: Uuid,
        state: &ProjectState,
        removed: &[String],
    ) -> Result<Option<String>> {
        let Some(index) = &self.index else {
            return Ok(None);
        };
        let mut files = index.files.clone();
        for path in removed {
            files.remove(path);
        }
        self.publish(remote, project, state, files)
    }

    pub fn publish(
        self,
        remote: &Remote,
        project: Uuid,
        state: &ProjectState,
        mut files: BTreeMap<String, FileRecord>,
    ) -> Result<Option<String>> {
        if let Some(current) = &self.index {
            for (path, record) in &mut files {
                if record.size.is_none() {
                    record.size = current
                        .files
                        .get(path)
                        .filter(|old| old.hash == record.hash)
                        .and_then(|old| old.size);
                }
            }
        }
        let listed = remote.control_files().context("无法列出共享索引版本")?;
        let versions = index_versions(listed);
        let previous = self
            .index
            .as_ref()
            .map(|index| &index.head)
            .or(self.repair_head.as_ref());
        let unchanged = self.index.as_ref().filter(|current| current.files == files);
        let mut folders = Default::default();
        let (revision, sha256) = if let Some(index) = unchanged {
            (index.head.revision, index.head.sha256.clone())
        } else {
            let revision = Uuid::new_v4();
            let bytes = serde_json::to_vec(&files)?;
            if bytes.len() as u64 > INDEX_LIMIT {
                bail!("共享索引版本文件超过大小限制");
            }
            remote.write(&index_path(revision), stage(&bytes)?, None, &mut folders)?;
            (revision, digest(&bytes))
        };
        let head = Head {
            schema: SCHEMA,
            project,
            revision,
            sha256,
            recent: retained_revisions(revision, previous, &versions),
        };
        if previous != Some(&head) {
            remote.publish_head(
                HEAD,
                stage(&serde_json::to_vec(&head)?)?,
                self.head_version.as_ref(),
                &mut folders,
            )?;
        }
        let cleanup_warning = prune(remote, &head, &versions)
            .err()
            .map(|error| format!("共享索引已发布，旧版本清理未完成：{error:#}"));
        state.put(
            "shared_index",
            &serde_json::to_string(&Index { head, files })?,
        )?;
        Ok(cleanup_warning)
    }
}

fn parse_head(bytes: &[u8], project: Uuid) -> Result<Head> {
    let head: Head = serde_json::from_slice(bytes).context("共享索引 HEAD 无效")?;
    if head.schema != SCHEMA || head.project != project {
        bail!("共享索引版本或项目 ID 不匹配");
    }
    Ok(head)
}

struct PublishedFile {
    modified: Option<i128>,
    tag: Option<String>,
}

fn index_versions(files: BTreeMap<String, FileEntry>) -> BTreeMap<Uuid, PublishedFile> {
    files
        .into_iter()
        .filter_map(|(name, entry)| {
            let id = Uuid::parse_str(name.strip_prefix("index-")?.strip_suffix(".json")?).ok()?;
            if id.get_version_num() != 4 || name != format!("index-{id}.json") {
                return None;
            }
            let modified = entry.modified.or_else(|| {
                let date =
                    chrono::DateTime::parse_from_rfc2822(entry.remote_modified.as_deref()?).ok()?;
                Some(
                    i128::from(date.timestamp()) * 1_000_000_000
                        + i128::from(date.timestamp_subsec_nanos()),
                )
            });
            Some((
                id,
                PublishedFile {
                    modified,
                    tag: entry.tag,
                },
            ))
        })
        .collect()
}

fn retained_revisions(
    current: Uuid,
    previous: Option<&Head>,
    versions: &BTreeMap<Uuid, PublishedFile>,
) -> Vec<Uuid> {
    let mut recent = vec![current];
    if let Some(head) = previous {
        for id in std::iter::once(&head.revision).chain(&head.recent) {
            if versions.contains_key(id) && !recent.contains(id) {
                recent.push(*id);
            }
            if recent.len() == RETAINED_INDEXES {
                return recent;
            }
        }
        if !head.recent.is_empty() {
            return recent;
        }
    }
    // Legacy HEAD only knew its current revision. Recover a best-effort order once.
    let mut legacy: Vec<_> = versions.iter().collect();
    legacy.sort_unstable_by_key(|(id, file)| std::cmp::Reverse((file.modified, **id)));
    for (id, _) in legacy {
        if !recent.contains(id) {
            recent.push(*id);
        }
        if recent.len() == RETAINED_INDEXES {
            break;
        }
    }
    recent
}

fn prune(remote: &Remote, head: &Head, versions: &BTreeMap<Uuid, PublishedFile>) -> Result<()> {
    let mut expired = versions
        .iter()
        .filter(|(id, _)| **id != head.revision && !head.recent.contains(id))
        .peekable();
    if expired.peek().is_none() {
        return Ok(());
    }
    let (bytes, _) = read(remote, HEAD, HEAD_LIMIT)?.context("发布后未读到共享索引 HEAD")?;
    if parse_head(&bytes, head.project)? != *head {
        bail!("共享索引 HEAD 已变化，跳过清理");
    }
    for (id, file) in expired {
        let path = index_path(*id);
        remote
            .remove_control_file(&path, file.tag.as_deref())
            .with_context(|| format!("无法清理旧共享索引：{path}"))?;
    }
    Ok(())
}

fn index_path(revision: Uuid) -> String {
    format!(".gogosync/index-{revision}.json")
}

fn validate_files(files: &BTreeMap<String, FileRecord>) -> Result<()> {
    for (path, record) in files {
        for segment in path.split('/') {
            validate_segment(segment)?;
            if is_internal(segment) {
                bail!("共享索引包含内部路径");
            }
        }
        if record.hash.len() != 64 || !record.hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            bail!("共享索引包含无效的 SHA-256");
        }
    }
    Ok(())
}

fn read(remote: &Remote, path: &str, limit: u64) -> Result<Option<(Vec<u8>, Version)>> {
    let Some((reader, tag)) = remote.read(path)? else {
        return Ok(None);
    };
    let mut bytes = Vec::new();
    reader.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        bail!("共享索引文件超过大小限制：{path}");
    }
    let version = Version {
        hash: digest(&bytes),
        tag,
    };
    Ok(Some((bytes, version)))
}

fn stage(bytes: &[u8]) -> Result<File> {
    let mut file = tempfile::tempfile()?;
    file.write_all(bytes)?;
    Ok(file)
}

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::{folder::Folder, RemoteKind};
    use std::{collections::VecDeque, fs};

    fn records(contents: &str) -> BTreeMap<String, FileRecord> {
        BTreeMap::from([(
            "file.txt".to_owned(),
            FileRecord {
                hash: digest(contents.as_bytes()),
                size: Some(contents.len() as u64),
            },
        )])
    }

    #[test]
    fn keeps_five_published_versions_and_only_prunes_index_files() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let control = dir.path().join(".gogosync");
        fs::create_dir(&control)?;
        let unrelated_file = control.join("index-notes.json");
        let unrelated_dir = dir.path().join(index_path(Uuid::new_v4()));
        fs::write(&unrelated_file, "notes")?;
        fs::create_dir(&unrelated_dir)?;

        let remote = Remote::Filesystem(Folder(dir.path().into()), RemoteKind::Local);
        let project = Uuid::new_v4();
        let state = ProjectState::memory()?;
        let mut revisions = VecDeque::new();
        for number in 0..8 {
            let shared = SharedIndex::load(&remote, project, &state, false)?;
            assert!(shared
                .publish(&remote, project, &state, records(&number.to_string()))?
                .is_none());
            let head = parse_head(&fs::read(dir.path().join(HEAD))?, project)?;
            revisions.push_front(head.revision);
            assert_eq!(
                head.recent,
                revisions
                    .iter()
                    .take(RETAINED_INDEXES)
                    .copied()
                    .collect::<Vec<_>>()
            );
        }
        let listed = index_versions(remote.control_files()?);
        assert_eq!(listed.len(), RETAINED_INDEXES);
        assert!(revisions
            .iter()
            .take(RETAINED_INDEXES)
            .all(|id| listed.contains_key(id)));
        assert!(unrelated_file.is_file());
        assert!(unrelated_dir.is_dir());
        let shared = SharedIndex::load(&remote, project, &state, false)?;
        let original = fs::read(dir.path().join(HEAD))?;
        assert!(shared
            .publish(&remote, project, &state, records("7"))?
            .is_none());
        assert_eq!(fs::read(dir.path().join(HEAD))?, original);
        let mut stale_head = parse_head(&fs::read(dir.path().join(HEAD))?, project)?;
        stale_head.revision = Uuid::new_v4();
        stale_head.recent.clear();
        assert!(prune(&remote, &stale_head, &listed).is_err());
        assert_eq!(
            index_versions(remote.control_files()?).len(),
            RETAINED_INDEXES
        );
        Ok(())
    }

    #[test]
    fn upgrades_legacy_head_without_republishing_current_manifest() -> Result<()> {
        let dir = tempfile::tempdir()?;
        fs::create_dir(dir.path().join(".gogosync"))?;
        let project = Uuid::new_v4();
        let current = Uuid::new_v4();
        let bytes = serde_json::to_vec(&records("unchanged"))?;
        fs::write(dir.path().join(index_path(current)), &bytes)?;
        for seconds in 1..=6 {
            let path = dir.path().join(index_path(Uuid::new_v4()));
            fs::write(&path, b"old manifest")?;
            File::options()
                .write(true)
                .open(path)?
                .set_times(fs::FileTimes::new().set_modified(
                    std::time::UNIX_EPOCH + std::time::Duration::from_secs(seconds),
                ))?;
        }
        let legacy = Head {
            schema: SCHEMA,
            project,
            revision: current,
            sha256: digest(&bytes),
            recent: vec![],
        };
        fs::write(dir.path().join(HEAD), serde_json::to_vec(&legacy)?)?;
        let remote = Remote::Filesystem(Folder(dir.path().into()), RemoteKind::Local);
        let state = ProjectState::memory()?;
        let shared = SharedIndex::load(&remote, project, &state, false)?;
        assert!(shared
            .publish(&remote, project, &state, records("unchanged"))?
            .is_none());
        let head = parse_head(&fs::read(dir.path().join(HEAD))?, project)?;
        assert_eq!(head.revision, current);
        assert_eq!(head.recent.len(), RETAINED_INDEXES);
        let listed = index_versions(remote.control_files()?);
        let older: Vec<_> = head
            .recent
            .iter()
            .skip(1)
            .map(|id| listed[id].modified.unwrap())
            .collect();
        assert_eq!(older, [6, 5, 4, 3].map(|n| n * 1_000_000_000));
        assert_eq!(listed.len(), RETAINED_INDEXES);
        Ok(())
    }

    #[test]
    fn rereads_head_when_manifest_is_pruned_during_read() -> Result<()> {
        let project = Uuid::new_v4();
        let old = Uuid::new_v4();
        let next = Uuid::new_v4();
        let bytes = serde_json::to_vec(&records("new"))?;
        let head = |revision| Head {
            schema: SCHEMA,
            project,
            revision,
            sha256: digest(&bytes),
            recent: vec![revision],
        };
        let mut responses = VecDeque::from([
            (HEAD.to_owned(), Some(serde_json::to_vec(&head(old))?)),
            (index_path(old), None),
            (HEAD.to_owned(), Some(serde_json::to_vec(&head(next))?)),
            (index_path(next), Some(bytes)),
        ]);
        let state = ProjectState::memory()?;
        let shared = SharedIndex::load_with(project, &state, false, |path, _| {
            let (expected, body) = responses.pop_front().context("too many reads")?;
            assert_eq!(path, expected);
            Ok(body.map(|body| {
                let version = Version {
                    hash: digest(&body),
                    tag: None,
                };
                (body, version)
            }))
        })?;
        assert_eq!(shared.revision(), Some(next));
        assert!(responses.is_empty());
        Ok(())
    }
}
