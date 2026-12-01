use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::Path;
use std::sync::{mpsc, LazyLock, Mutex};
use std::time::{Duration, SystemTime};
use uuid::Uuid;

use super::status::Snapshot;
use super::{folder::Folder, webdav::WebDav, Endpoint, Project, RemoteKind};

const CONTROL: &str = ".gogosync";
const MARKER: &str = ".gogosync/project.json";
const LOCK: &str = ".gogosync/run-lock";
static PROBES: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

#[derive(Default, PartialEq, Eq)]
pub struct FileEntry {
    pub tag: Option<String>,
    pub size: Option<u64>,
    pub modified: Option<SystemTime>,
    pub remote_modified: Option<String>,
}

#[derive(Clone)]
pub struct Version {
    pub hash: String,
    pub tag: Option<String>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub protocol: &'static str,
    pub endpoint: String,
    pub uploaded: usize,
    pub downloaded: usize,
    pub conflicts: usize,
    pub skipped: usize,
    pub items: Vec<Item>,
    pub fallback: Option<String>,
    #[serde(skip)]
    pub(super) snapshot: Option<Snapshot>,
}

#[derive(Serialize)]
pub struct Item {
    pub path: String,
    pub action: &'static str,
}

#[derive(Deserialize, Serialize)]
struct Marker {
    id: Uuid,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalMarker {
    pub local_id: Uuid,
    pub remote_id: Uuid,
}

impl LocalMarker {
    pub fn read(folder: &Folder) -> Result<Option<Self>> {
        folder
            .read(MARKER)?
            .map(|reader| read_marker(reader).context("本地项目标识无效"))
            .transpose()
    }

    pub fn ensure(&self, folder: &Folder) -> Result<()> {
        match Self::read(folder)? {
            Some(marker) if marker == *self => return Ok(()),
            Some(_) => bail!("本地目录已绑定到其他同步项目"),
            None => (),
        }
        let mut file = tempfile::tempfile()?;
        serde_json::to_writer(&mut file, self)?;
        let result = folder.write(MARKER, file, None);
        if Self::read(folder)?.as_ref() == Some(self) {
            return Ok(());
        }
        result.context("无法保存本地项目标识")?;
        bail!("无法读回本地项目标识")
    }
}

enum Remote {
    Smb(Folder),
    Dav(WebDav),
}

impl Remote {
    fn label(&self) -> &'static str {
        match self {
            Self::Smb(_) => "SMB",
            Self::Dav(_) => "WebDAV",
        }
    }

    fn marker(&self) -> Result<Option<Uuid>> {
        let reader = match self {
            Self::Smb(root) => root.read(MARKER)?,
            Self::Dav(dav) => dav.marker(MARKER)?,
        };
        reader
            .map(|reader| read_marker::<Marker>(reader).map(|marker| marker.id))
            .transpose()
            .context("NAS 项目标识无效")
    }

    fn scan(&self) -> Result<BTreeMap<String, FileEntry>> {
        match self {
            Self::Smb(root) => root.scan(),
            Self::Dav(dav) => dav.scan(),
        }
    }

    fn read(&self, path: &str) -> Result<Option<(Box<dyn Read>, Option<String>)>> {
        Ok(match self {
            Self::Smb(root) => root.read(path)?.map(|file| (file, None)),
            Self::Dav(dav) => dav
                .get(path)?
                .map(|(file, tag)| (Box::new(file) as Box<dyn Read>, tag)),
        })
    }

    fn write(
        &self,
        path: &str,
        file: File,
        version: Option<&Version>,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        match self {
            Self::Smb(root) => root.write(path, file, version),
            Self::Dav(dav) => dav.write(path, file, version, folders),
        }
    }

    fn init_marker(&self) -> Result<Uuid> {
        let id = Uuid::new_v4();
        match self {
            Self::Smb(root) => root.mkdir(CONTROL)?,
            Self::Dav(dav) => dav.mkdir(CONTROL)?,
        }
        let mut file = tempfile::tempfile()?;
        serde_json::to_writer(&mut file, &Marker { id })?;
        let result = self.write(
            MARKER,
            file,
            None,
            &mut BTreeSet::from([CONTROL.to_owned()]),
        );
        // A second device may have initialized the same directory first.
        match self.marker()? {
            Some(found) => Ok(found),
            None => {
                result?;
                bail!("NAS 未返回刚保存的项目标识");
            }
        }
    }

    fn lock(&self) -> Result<RemoteLock<'_>> {
        match self {
            Self::Smb(root) => root.try_lock(LOCK)?,
            Self::Dav(dav) => dav.try_lock(LOCK)?,
        }
        Ok(RemoteLock {
            remote: self,
            active: true,
        })
    }
}

struct RemoteLock<'a> {
    remote: &'a Remote,
    active: bool,
}

impl RemoteLock<'_> {
    fn release(mut self) -> Result<()> {
        // After an ambiguous DELETE result the directory may have been acquired by another device.
        self.active = false;
        self.unlock()
    }

    fn unlock(&self) -> Result<()> {
        match self.remote {
            Remote::Smb(root) => root.unlock(LOCK),
            Remote::Dav(dav) => dav.unlock(LOCK),
        }
    }
}

impl Drop for RemoteLock<'_> {
    fn drop(&mut self) {
        if self.active {
            let _ = self.unlock();
        }
    }
}

fn read_marker<T: serde::de::DeserializeOwned>(reader: Box<dyn Read>) -> Result<T> {
    let mut bytes = Vec::new();
    reader.take(4097).read_to_end(&mut bytes)?;
    if bytes.len() > 4096 {
        bail!("项目标识文件过大");
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn probe_smb(local: Option<&Path>, path: &str) -> Result<(Remote, Option<Uuid>)> {
    let mut probes = PROBES.lock().map_err(|_| anyhow!("SMB 连接状态不可用"))?;
    if !probes.insert(path.to_owned()) {
        bail!("SMB 连接仍在等待系统响应");
    }
    drop(probes);
    let address = path.to_owned();
    let local = local.map(Path::to_owned);
    let (tx, rx) = mpsc::sync_channel(1);
    let spawn = std::thread::Builder::new()
        .name("gogosync-smb-probe".into())
        .spawn(move || {
            let result = (|| {
                let root =
                    fs::canonicalize(&address).context("SMB 目录不可访问，请先在系统里连接共享")?;
                if !root.is_dir() {
                    bail!("SMB 路径需要指向共享目录");
                }
                if local
                    .as_ref()
                    .is_some_and(|local| root.starts_with(local) || local.starts_with(&root))
                {
                    bail!("本地目录与 SMB 目录不能重叠");
                }
                let remote = Remote::Smb(Folder(root));
                let id = remote.marker()?;
                Ok((remote, id))
            })();
            if let Ok(mut probes) = PROBES.lock() {
                probes.remove(&address);
            }
            let _ = tx.send(result);
        });
    if let Err(err) = spawn {
        if let Ok(mut probes) = PROBES.lock() {
            probes.remove(path);
        }
        return Err(err.into());
    }
    rx.recv_timeout(Duration::from_secs(4))
        .context("SMB 连接超时")?
}

fn probe(
    endpoint: &Endpoint,
    local: Option<&Folder>,
    password: Option<String>,
) -> Result<(Remote, Option<Uuid>)> {
    match endpoint.kind {
        RemoteKind::Smb => probe_smb(local.map(|folder| folder.0.as_path()), &endpoint.address),
        RemoteKind::WebDav => {
            let dav = WebDav::new(&endpoint.address, endpoint.username.clone(), password)?;
            let remote = Remote::Dav(dav);
            let id = remote.marker()?;
            if id.is_none() {
                if let Remote::Dav(dav) = &remote {
                    dav.check_root()?;
                }
            }
            Ok((remote, id))
        }
    }
}

pub(super) fn test_endpoint(
    endpoint: &Endpoint,
    local: Option<&Folder>,
    password: Option<String>,
    expected: Option<Uuid>,
) -> Result<&'static str> {
    let (_, id) = probe(endpoint, local, password)?;
    if let Some(expected) = expected {
        if id != Some(expected) {
            bail!("该目录的项目标识与当前项目不符");
        }
    }
    Ok(if id.is_some() {
        "连接成功，已读取项目标识"
    } else {
        "连接成功，保存时验证或创建项目标识"
    })
}

pub(super) fn verify_endpoints<'a>(
    local: &Folder,
    expected: Option<Uuid>,
    candidates: impl Iterator<Item = (&'a Endpoint, Result<Option<String>>)>,
) -> Result<Uuid> {
    let remotes = candidates
        .map(|(endpoint, password)| {
            (|| probe(endpoint, Some(local), password?))().with_context(|| {
                format!(
                    "无法验证 {} 入口 {}",
                    endpoint.kind.label(),
                    endpoint.address
                )
            })
        })
        .collect::<Result<Vec<_>>>()?;
    if let Some(id) = expected {
        if remotes.iter().any(|(_, found)| *found != Some(id)) {
            bail!("有远端地址指向其他项目或缺少项目标识，请确认所有入口指向同一目录");
        }
        return Ok(id);
    }
    let (first, initial) = remotes.first().context("请添加至少一个远端路径")?;
    if remotes.iter().any(|(_, found)| found != initial) {
        bail!("远端项目标识不同，请确认所有入口指向同一目录");
    }
    if let Some(id) = initial {
        return Ok(*id);
    }
    let id = first.init_marker()?;
    for (remote, _) in &remotes {
        if remote.marker()? != Some(id) {
            bail!("无法通过所有入口读回同一个项目标识，请检查 NAS 目录映射");
        }
    }
    Ok(id)
}

pub fn local_path(address: &str) -> Result<Folder> {
    let path = Path::new(address);
    if !path.is_absolute() {
        bail!("本地目录需要使用绝对路径");
    }
    let root = fs::canonicalize(path).context("本地目录不可访问")?;
    if !root.is_dir() {
        bail!("本地路径需要指向目录");
    }
    Ok(Folder(root))
}

fn select<'a>(
    project: &'a Project,
    local: &Folder,
    chosen: Option<&str>,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
) -> Result<(Remote, &'a Endpoint, Option<String>)> {
    let expected = project.remote_id.context("项目尚未验证")?;
    let entries = &project.endpoints;
    let candidates = if let Some(id) = chosen {
        let entry = entries
            .iter()
            .find(|entry| entry.id == id)
            .context("所选远端路径已不存在")?;
        std::slice::from_ref(entry)
    } else {
        entries
    };
    let mut failures = Vec::new();
    for entry in candidates {
        let result = (|| probe(entry, Some(local), password(entry)?))();
        let reason = match result {
            Ok((remote, Some(id))) if id == expected => {
                let fallback = (!failures.is_empty()).then(|| failures.join("\n"));
                return Ok((remote, entry, fallback));
            }
            Ok(_) => "项目标识不符".to_owned(),
            Err(error) => format!("{error:#}"),
        };
        failures.push(format!(
            "{} {}：{reason}",
            entry.kind.label(),
            entry.address
        ));
    }
    if failures.is_empty() {
        bail!("请添加至少一个远端路径");
    }
    bail!("无法连接远端路径\n{}", failures.join("\n"))
}

pub(super) fn scan_status(
    project: &Project,
    local: &Folder,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
) -> Result<Snapshot> {
    let (remote, endpoint, _) = select(project, local, None, password)?;
    let local_files = local.scan()?;
    let remote_files = remote.scan()?;
    check_case(&local_files.keys().chain(remote_files.keys()).collect())?;
    Ok(Snapshot {
        endpoint_id: endpoint.id.clone(),
        local: local_files,
        remote: remote_files,
    })
}

#[derive(PartialEq, Eq, Debug)]
enum Action {
    Equal,
    Upload,
    Download,
    Conflict,
    Missing,
}

fn compare(local: Option<&Version>, remote: Option<&Version>, base: Option<&Version>) -> Action {
    match (local, remote) {
        (Some(l), Some(r)) if l.hash == r.hash => Action::Equal,
        (Some(l), Some(_)) if base.is_some_and(|b| b.hash == l.hash) => Action::Download,
        (Some(_), Some(r)) if base.is_some_and(|b| b.hash == r.hash) => Action::Upload,
        (Some(_), Some(_)) => Action::Conflict,
        (Some(_), None) if base.is_none() => Action::Upload,
        (None, Some(_)) if base.is_none() => Action::Download,
        _ => Action::Missing,
    }
}

pub(super) fn run(
    project: &Project,
    chosen: Option<&str>,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
    baseline: &BTreeMap<String, Version>,
    preview: bool,
    mut record: impl FnMut(&str, &Version) -> Result<()>,
) -> Result<Report> {
    let local = local_path(&project.local_path)?;
    let (remote, endpoint, fallback) = select(project, &local, chosen, password)?;
    let cache_prefix = format!("{}:", endpoint.id);
    // ETags are only comparable within the same access path. Keep raw tags for conditional writes.
    let mut record = |path: &str, version: &Version| {
        let tag = version
            .tag
            .as_ref()
            .map(|tag| format!("{cache_prefix}{tag}"));
        record(
            path,
            &Version {
                hash: version.hash.clone(),
                tag,
            },
        )
    };
    let lock = if preview { None } else { Some(remote.lock()?) };
    let local_files = local.scan()?;
    let remote_files = remote.scan()?;
    let paths = local_files
        .keys()
        .chain(remote_files.keys())
        .collect::<BTreeSet<_>>();
    check_case(&paths)?;
    let mut folders = BTreeSet::new();
    let mut report = Report {
        protocol: remote.label(),
        endpoint: endpoint.address.clone(),
        fallback,
        ..Report::default()
    };
    for key in paths {
        let base = baseline.get(key);
        let local_version = if local_files.contains_key(key) {
            Some(Version {
                hash: sha256(local.read(key)?.context("本地文件在扫描后移除")?)?,
                tag: None,
            })
        } else {
            None
        };
        let remote_version = if let Some(entry) = remote_files.get(key) {
            match base {
                Some(base)
                    if entry.tag.is_some()
                        && base
                            .tag
                            .as_deref()
                            .and_then(|tag| tag.strip_prefix(&cache_prefix))
                            == entry.tag.as_deref() =>
                {
                    Some(Version {
                        hash: base.hash.clone(),
                        tag: entry.tag.clone(),
                    })
                }
                _ => Some(remote_version(&remote, key)?),
            }
        } else {
            None
        };
        let action = compare(local_version.as_ref(), remote_version.as_ref(), base);
        let name = match action {
            Action::Equal => {
                if !preview {
                    record(key, remote_version.as_ref().context("缺少远端版本")?)?;
                }
                continue;
            }
            Action::Upload => {
                if !preview {
                    let source = local.read(key)?.context("上传前本地文件已移除")?;
                    let version = local_version.as_ref().context("缺少本地版本")?;
                    let file = stage(source, version, key)?;
                    remote.write(key, file, remote_version.as_ref(), &mut folders)?;
                    let saved = remote_version_after_write(&remote, key, version)?;
                    record(key, &saved)?;
                }
                report.uploaded += 1;
                "upload"
            }
            Action::Download => {
                if !preview {
                    let (source, _) = remote.read(key)?.context("下载前 NAS 文件已移除")?;
                    let version = remote_version.as_ref().context("缺少远端版本")?;
                    let file = stage(source, version, key)?;
                    local.write(key, file, local_version.as_ref())?;
                    record(key, version)?;
                }
                report.downloaded += 1;
                "download"
            }
            Action::Conflict => {
                report.conflicts += 1;
                "conflict"
            }
            Action::Missing => {
                report.skipped += 1;
                "missing"
            }
        };
        report.items.push(Item {
            path: key.clone(),
            action: name,
        });
    }
    if let Some(lock) = lock {
        lock.release()
            .context("文件同步已结束，NAS 同步锁释放失败")?;
    }
    if preview {
        report.snapshot = Some(Snapshot {
            endpoint_id: endpoint.id.clone(),
            local: local_files,
            remote: remote_files,
        });
    }
    Ok(report)
}

fn remote_version(remote: &Remote, key: &str) -> Result<Version> {
    let (reader, tag) = remote.read(key)?.context("远端文件在扫描后移除")?;
    Ok(Version {
        hash: sha256(reader)?,
        tag,
    })
}

fn remote_version_after_write(remote: &Remote, key: &str, expected: &Version) -> Result<Version> {
    let version = remote_version(remote, key)?;
    if version.hash != expected.hash {
        bail!("上传后的远端文件验证失败：{key}");
    }
    Ok(version)
}

fn stage(mut read: Box<dyn Read>, version: &Version, key: &str) -> Result<File> {
    let mut file = tempfile::tempfile()?;
    io::copy(&mut read, &mut file)?;
    file.flush()?;
    let mut cloned = file.try_clone()?;
    std::io::Seek::rewind(&mut cloned)?;
    if sha256(Box::new(cloned))? != version.hash {
        bail!("传输前源文件已变化：{key}");
    }
    Ok(file)
}

pub fn sha256(input: Box<dyn Read>) -> Result<String> {
    let mut hasher = Sha256::new();
    io::copy(&mut io::BufReader::new(input), &mut hasher)?;
    Ok(format!("{:x}", hasher.finalize()))
}

pub fn is_internal(name: &str) -> bool {
    name.eq_ignore_ascii_case(CONTROL) || name.to_ascii_lowercase().starts_with(".gogosync-tmp-")
}

pub fn validate_segment(name: &str) -> Result<()> {
    let prefix = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    let reserved = matches!(
        prefix.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || prefix
        .strip_prefix("COM")
        .or_else(|| prefix.strip_prefix("LPT"))
        .is_some_and(|n| {
            matches!(
                n,
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        });
    if name.is_empty()
        || name.ends_with(['.', ' '])
        || reserved
        || name.chars().any(|c| {
            c.is_control() || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
    {
        bail!("文件名无法在 Windows 上安全同步：{name}");
    }
    Ok(())
}

fn check_case(paths: &BTreeSet<&String>) -> Result<()> {
    let mut names = BTreeMap::new();
    let mut files = BTreeSet::new();
    let mut directories = BTreeSet::new();
    for path in paths {
        let mut remaining = path.as_str();
        let mut is_file = true;
        loop {
            let folded = remaining.to_lowercase();
            match names.insert(folded.clone(), remaining) {
                Some(existing) if existing != remaining => {
                    bail!("文件或目录名称仅大小写不同：{existing} / {remaining}")
                }
                _ => (),
            }
            if is_file {
                files.insert(folded);
            } else {
                directories.insert(folded);
            }
            let Some((parent, _)) = remaining.rsplit_once('/') else {
                break;
            };
            remaining = parent;
            is_file = false;
        }
    }
    if let Some(path) = files.intersection(&directories).next() {
        bail!("同一路径分别是文件和目录：{path}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(dir: &Path, remote: &Path) -> Project {
        Project {
            id: Uuid::new_v4().to_string(),
            name: "test".to_owned(),
            local_path: dir.to_str().unwrap().to_owned(),
            endpoints: vec![Endpoint {
                id: Uuid::new_v4().to_string(),
                name: "smb".to_owned(),
                kind: RemoteKind::Smb,
                address: remote.to_str().unwrap().to_owned(),
                username: None,
            }],
            remote_id: None,
            local_id: None,
            interval_minutes: 0,
        }
    }

    fn sync(project: &Project, saved: &mut BTreeMap<String, Version>) -> Report {
        run(
            project,
            None,
            |_| Ok(None),
            &saved.clone(),
            false,
            |key, version| {
                saved.insert(key.to_owned(), version.clone());
                Ok(())
            },
        )
        .unwrap()
    }

    #[test]
    fn two_devices_share_files_and_keep_conflicts() {
        let sample = tempfile::tempdir().unwrap();
        let a = sample.path().join("a");
        let b = sample.path().join("b");
        let nas = sample.path().join("nas");
        for dir in [&a, &b, &nas] {
            fs::create_dir(dir).unwrap();
        }
        fs::create_dir_all(a.join("资料")).unwrap();
        let file = "资料/计划.txt";
        let mut first = project(&a, &nas);
        let mut second = project(&b, &nas);
        let local = local_path(&first.local_path).unwrap();
        assert!(test_endpoint(&first.endpoints[0], Some(&local), None, None).is_ok());
        assert!(!nas.join(CONTROL).exists());
        first.remote_id = Some(
            verify_endpoints(
                &local,
                None,
                first.endpoints.iter().map(|entry| (entry, Ok(None))),
            )
            .unwrap(),
        );
        second.remote_id = Some(
            verify_endpoints(
                &local_path(&second.local_path).unwrap(),
                None,
                second.endpoints.iter().map(|entry| (entry, Ok(None))),
            )
            .unwrap(),
        );
        assert_eq!(first.remote_id, second.remote_id);
        let binding = LocalMarker {
            local_id: Uuid::new_v4(),
            remote_id: first.remote_id.unwrap(),
        };
        binding.ensure(&local).unwrap();
        assert_eq!(LocalMarker::read(&local).unwrap(), Some(binding));
        fs::create_dir(a.join("资料/.gogosync")).unwrap();
        fs::write(a.join("资料/.gogosync/project.json"), b"nested marker").unwrap();
        fs::write(a.join(file), b"v1").unwrap();
        let mut a_base = BTreeMap::new();
        let mut b_base = BTreeMap::new();
        let preview = run(
            &first,
            None,
            |_| Ok(None),
            &a_base,
            true,
            |_, _| panic!("preview wrote a baseline"),
        )
        .unwrap();
        assert_eq!(preview.uploaded, 1);
        assert!(!nas.join(file).exists());
        assert_eq!(sync(&first, &mut a_base).uploaded, 1);
        assert_eq!(sync(&second, &mut b_base).downloaded, 1);
        fs::write(b.join(file), b"v2").unwrap();
        assert_eq!(sync(&second, &mut b_base).uploaded, 1);
        assert_eq!(sync(&first, &mut a_base).downloaded, 1);
        assert_eq!(fs::read(a.join(file)).unwrap(), b"v2");

        fs::write(a.join(file), b"home").unwrap();
        fs::write(b.join(file), b"away").unwrap();
        assert_eq!(sync(&first, &mut a_base).uploaded, 1);
        let conflict = sync(&second, &mut b_base);
        assert_eq!(conflict.conflicts, 1);
        assert_eq!(fs::read(nas.join(file)).unwrap(), b"home");
        assert_eq!(fs::read(b.join(file)).unwrap(), b"away");

        fs::remove_file(a.join(file)).unwrap();
        assert_eq!(sync(&first, &mut a_base).skipped, 1);
        assert!(nas.join(file).is_file());

        fs::create_dir(nas.join(LOCK)).unwrap();
        let locked = run(&first, None, |_| Ok(None), &a_base, false, |_, _| Ok(()));
        assert!(locked.is_err());
        assert!(nas.join(LOCK).is_dir());
    }

    #[test]
    fn remote_order_and_explicit_selection() {
        let sample = tempfile::tempdir().unwrap();
        let local = sample.path().join("local");
        let nas = sample.path().join("nas");
        fs::create_dir(&local).unwrap();
        fs::create_dir(&nas).unwrap();
        let mut project = project(&local, &nas);
        let folder = local_path(&project.local_path).unwrap();
        project.remote_id = Some(
            verify_endpoints(
                &folder,
                None,
                project.endpoints.iter().map(|entry| (entry, Ok(None))),
            )
            .unwrap(),
        );
        let mut alias = project.endpoints[0].clone();
        alias.id = Uuid::new_v4().to_string();
        alias.address = nas.join(".").display().to_string();
        project.endpoints.push(alias);
        let preview = |chosen| {
            run(
                &project,
                chosen,
                |_| Ok(None),
                &BTreeMap::new(),
                true,
                |_, _| Ok(()),
            )
        };
        assert_eq!(
            preview(None).unwrap().endpoint,
            project.endpoints[0].address
        );
        assert_eq!(
            preview(Some(&project.endpoints[1].id)).unwrap().endpoint,
            project.endpoints[1].address
        );
        project.endpoints[0].address = sample.path().join("offline").display().to_string();
        let report = run(
            &project,
            None,
            |_| Ok(None),
            &BTreeMap::new(),
            true,
            |_, _| Ok(()),
        )
        .unwrap();
        assert_eq!(report.endpoint, project.endpoints[1].address);
        assert!(report.fallback.is_some());
        assert!(run(
            &project,
            Some(&project.endpoints[0].id),
            |_| Ok(None),
            &BTreeMap::new(),
            true,
            |_, _| Ok(())
        )
        .is_err());
    }
}
