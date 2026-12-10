use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Seek, Write};
use std::path::Path;
use std::sync::{mpsc, LazyLock, Mutex};
use std::time::Duration;
use uuid::Uuid;

use super::index::{FileRecord, SharedIndex};
use super::progress::{Meter, Progress};
use super::rules::{self, Rules};
use super::state::{HashCache, ProjectState};
use super::status::Snapshot;
use super::{folder::Folder, webdav::WebDav, Endpoint, Project, RemoteKind};

const CONTROL: &str = ".gogosync";
const TRASH: &str = ".gogosync/trash";
const MARKER: &str = ".gogosync/project.json";
const LOCK: &str = ".gogosync/run-lock";
static PROBES: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(|| Mutex::new(HashSet::new()));

#[derive(Clone, Default, Deserialize, PartialEq, Eq, Serialize)]
pub struct FileEntry {
    pub tag: Option<String>,
    pub size: Option<u64>,
    pub modified: Option<i128>,
    pub remote_modified: Option<String>,
    #[serde(default)]
    pub identity: Option<String>,
}

impl FileEntry {
    pub(super) fn matches(&self, other: &Self) -> bool {
        if self.tag.is_some() || other.tag.is_some() {
            return self.tag.is_some() && self.tag == other.tag;
        }
        self.size.is_some()
            && (self.modified.is_some() || self.remote_modified.is_some())
            && self == other
    }
}

#[derive(Clone)]
pub struct Version {
    pub hash: String,
    pub tag: Option<String>,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub cancelled: bool,
    pub protocol: &'static str,
    pub endpoint: String,
    pub endpoint_id: String,
    pub uploaded: usize,
    pub downloaded: usize,
    #[serde(skip_serializing_if = "is_zero")]
    pub moved: usize,
    pub conflicts: usize,
    pub skipped: usize,
    #[serde(skip_serializing_if = "is_zero")]
    pub deleted: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub local_missing: Vec<MissingFile>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub resolution_errors: Vec<ResolutionError>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trash_path: Option<String>,
    pub items: Vec<Item>,
    pub fallback: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index_warning: Option<String>,
    #[serde(skip)]
    pub(super) snapshot: Option<Snapshot>,
}

fn is_zero(value: &usize) -> bool {
    *value == 0
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MissingFile {
    path: String,
    hash: String,
    #[serde(default)]
    can_delete: bool,
}

#[derive(Serialize)]
pub struct ResolutionError {
    path: String,
    error: String,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MissingAction {
    Restore,
    Delete,
}

#[derive(Serialize)]
pub struct Item {
    pub path: String,
    pub action: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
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

pub(super) enum Remote {
    Filesystem(Folder, RemoteKind),
    Dav(WebDav),
}

impl Remote {
    fn label(&self) -> &'static str {
        match self {
            Self::Filesystem(_, kind) => kind.label(),
            Self::Dav(_) => "WebDAV",
        }
    }

    fn marker(&self) -> Result<Option<Uuid>> {
        let reader = match self {
            Self::Filesystem(root, _) => root.read(MARKER)?,
            Self::Dav(dav) => dav.marker(MARKER)?,
        };
        reader
            .map(|reader| read_marker::<Marker>(reader).map(|marker| marker.id))
            .transpose()
            .context("NAS 项目标识无效")
    }

    fn scan(&self, rules: &super::rules::Rules) -> Result<BTreeMap<String, FileEntry>> {
        match self {
            Self::Filesystem(root, _) => root.scan(rules),
            Self::Dav(dav) => dav.scan(|path, directory| rules.excludes_entry(path, directory), || Ok(())),
        }
    }

    fn scan_with_checkpoint(
        &self,
        rules: &super::rules::Rules,
        checkpoint: impl Fn() -> Result<()>,
    ) -> Result<BTreeMap<String, FileEntry>> {
        match self {
            Self::Filesystem(root, _) => root.scan_with_checkpoint(rules, checkpoint),
            Self::Dav(dav) => dav.scan(|path, directory| rules.excludes_entry(path, directory), checkpoint),
        }
    }

    pub(super) fn read(&self, path: &str) -> Result<Option<(Box<dyn Read>, Option<String>)>> {
        Ok(match self {
            Self::Filesystem(root, _) => root.read(path)?.map(|file| (file, None)),
            Self::Dav(dav) => dav
                .get(path)?
                .map(|(file, tag)| (Box::new(file) as Box<dyn Read>, tag)),
        })
    }

    pub(super) fn write(
        &self,
        path: &str,
        file: File,
        version: Option<&Version>,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        match self {
            Self::Filesystem(root, _) => root.write(path, file, version),
            Self::Dav(dav) => dav.write(path, file, version, folders),
        }
    }

    pub(super) fn control_files(&self) -> Result<BTreeMap<String, FileEntry>> {
        match self {
            Self::Filesystem(root, _) => root.control_files(CONTROL),
            Self::Dav(dav) => dav.control_files(CONTROL),
        }
    }

    fn trash_batches(&self) -> Result<BTreeMap<String, FileEntry>> {
        match self {
            Self::Filesystem(root, _) => root.control_directories(TRASH),
            Self::Dav(dav) => dav.trash_batches(CONTROL, TRASH),
        }
    }

    fn purge_trash_batch(&self, batch: &str) -> Result<()> {
        let key = format!("{TRASH}/{batch}");
        match self {
            Self::Filesystem(root, _) => root.purge_control_directory(&key),
            Self::Dav(dav) => dav.purge_control_directory(&key),
        }
    }

    pub(super) fn remove_control_file(&self, path: &str, tag: Option<&str>) -> Result<()> {
        match self {
            Self::Filesystem(root, _) => root.remove_file(path),
            Self::Dav(dav) => dav.remove_file(path, tag),
        }
    }

    pub(super) fn publish_head(
        &self,
        key: &str,
        file: File,
        expected: Option<&Version>,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        match self {
            Self::Dav(dav) if expected.is_some_and(|version| version.tag.is_none()) => {
                dav.replace_index_head(key, file, folders)
            }
            _ => self.write(key, file, expected, folders),
        }
    }

    fn inspect(&self, key: &str, keep: bool) -> Result<Inspection> {
        self.inspect_with_progress(key, keep, None)
    }

    fn inspect_with_progress(
        &self,
        key: &str,
        keep: bool,
        progress: Option<Progress>,
    ) -> Result<Inspection> {
        match self {
            Self::Filesystem(folder, _) => inspect_folder_with_progress(folder, key, keep, progress),
            Self::Dav(dav) => {
                let (response, tag) = dav.get(key)?.context("远端文件在扫描后移除")?;
                let attributes = WebDav::response_attributes(&response, tag.clone());
                let meter = progress.map(|progress| progress.with_size(attributes.size));
                let (hash, staged) = hash_file(measured(Box::new(response), meter), keep)?;
                Ok(Inspection {
                    version: Version { hash, tag },
                    attributes: Some(attributes),
                    staged,
                })
            }
        }
    }

    fn move_file(
        &self,
        key: &str,
        target: &str,
        version: &Version,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        match self {
            Self::Filesystem(root, _) => root.move_file(key, target, version),
            Self::Dav(dav) => dav.move_file(key, target, version, folders),
        }
    }

    fn relocation_target(&self, endpoint: &Endpoint, local: &Folder, password: Option<String>) -> Result<Self> {
        match self {
            Self::Filesystem(source, kind) => {
                let requested = Path::new(&endpoint.address);
                let parent = requested.parent().and_then(Path::to_str).context("缺少远端目标父目录")?;
                let name = requested.file_name().and_then(|name| name.to_str()).context("远端目标目录名称无效")?;
                validate_segment(name)?;
                if is_internal(name) {
                    bail!("不能使用 gogoSync 的内部目录名称");
                }
                let target = local_path(parent)?.0.join(name);
                if target.starts_with(&source.0) || source.0.starts_with(&target) {
                    bail!("远端源目录与目标目录不能重叠");
                }
                if target.starts_with(&local.0) || local.0.starts_with(&target) {
                    bail!("远端目标目录与本地项目目录不能重叠");
                }
                match fs::symlink_metadata(&target) {
                    Ok(_) => bail!("远端目标位置已存在"),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => return Err(error).context("无法检查远端目标路径"),
                }
                Ok(Self::Filesystem(Folder(target), *kind))
            }
            Self::Dav(source) => {
                let old_url = source.url("", true)?;
                let new_url = WebDav::parse_address(&endpoint.address)?;
                if old_url.origin() != new_url.origin() {
                    bail!("WebDAV 目录只能在同一个服务器内移动");
                }
                fn segments(url: &reqwest::Url) -> Result<Vec<String>> {
                    url.path().trim_matches('/').split('/').filter(|segment| !segment.is_empty()).map(|segment| {
                        let decoded = percent_encoding::percent_decode_str(segment).decode_utf8()?;
                        validate_segment(&decoded)?;
                        Ok(decoded.into_owned())
                    }).collect()
                }
                let old_path = segments(&old_url)?;
                let new_path = segments(&new_url)?;
                if old_path.starts_with(&new_path) || new_path.starts_with(&old_path) {
                    bail!("远端源目录与目标目录不能重叠");
                }
                if new_path.last().is_some_and(|name| is_internal(name)) {
                    bail!("不能使用 gogoSync 的内部目录名称");
                }
                Ok(Self::Dav(WebDav::new(&endpoint.address, endpoint.username.clone(), password)?))
            }
        }
    }

    fn root_missing(&self) -> bool {
        match self {
            Self::Filesystem(root, _) => fs::symlink_metadata(&root.0)
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound),
            Self::Dav(dav) => dav.check_root().is_err_and(|error| {
                error.downcast_ref::<super::webdav_client::WebDavStatus>()
                    .is_some_and(|response| response.status == reqwest::StatusCode::NOT_FOUND)
            }),
        }
    }

    fn move_root_to(&self, target: &Self) -> Result<()> {
        match (self, target) {
            (Self::Filesystem(source, _), Self::Filesystem(target, _)) => {
                let metadata = fs::symlink_metadata(&source.0)?;
                if !metadata.is_dir() || super::folder::is_link(&metadata) {
                    bail!("只能移动普通目录");
                }
                super::browser_edit::move_new(&source.0, &target.0)
            }
            (Self::Dav(source), Self::Dav(target)) => source.move_root(target),
            _ => bail!("源目录与目标目录的访问方式不一致"),
        }
    }

    fn init_marker(&self) -> Result<Uuid> {
        let id = Uuid::new_v4();
        match self {
            Self::Filesystem(root, _) => root.mkdir(CONTROL)?,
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
            Self::Filesystem(root, _) => root.try_lock(LOCK)?,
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
            Remote::Filesystem(root, _) => root.unlock(LOCK),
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

#[derive(Debug)]
struct RemotePathMissing;

impl std::fmt::Display for RemotePathMissing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("目录不存在")
    }
}

impl std::error::Error for RemotePathMissing {}

pub(super) const MISSING_REMOTE_DIRECTORY: &str = "找不到远端项目目录";

#[derive(Debug)]
pub(super) struct RemoteDirectoryMissing(String);

impl std::fmt::Display for RemoteDirectoryMissing {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{MISSING_REMOTE_DIRECTORY}\n{}", self.0)
    }
}

impl std::error::Error for RemoteDirectoryMissing {}

fn probe_folder(
    local: Option<&Path>,
    path: &str,
    kind: RemoteKind,
) -> Result<(Remote, Option<Uuid>)> {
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
                let root = fs::canonicalize(&address).map_err(|error| {
                    if error.kind() == std::io::ErrorKind::NotFound {
                        anyhow::Error::from(error).context(RemotePathMissing)
                    } else {
                        anyhow::Error::from(error).context(format!("{}目录不可访问", kind.label()))
                    }
                })?;
                if !root.is_dir() {
                    bail!("远端路径需要指向目录");
                }
                if local
                    .as_ref()
                    .is_some_and(|local| root.starts_with(local) || local.starts_with(&root))
                {
                    bail!("本地目录与远端目录不能重叠");
                }
                let remote = Remote::Filesystem(Folder(root), kind);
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
        RemoteKind::Smb | RemoteKind::Local => probe_folder(
            local.map(|folder| folder.0.as_path()),
            &endpoint.address,
            endpoint.kind,
        ),
        RemoteKind::WebDav => {
            let dav = WebDav::new(&endpoint.address, endpoint.username.clone(), password)?;
            let remote = Remote::Dav(dav);
            let id = remote.marker()?;
            if id.is_none() {
                if let Remote::Dav(dav) = &remote {
                    dav.check_root().map_err(|error| {
                        if error.downcast_ref::<super::webdav_client::WebDavStatus>()
                            .is_some_and(|response| response.status == reqwest::StatusCode::NOT_FOUND)
                        {
                            error.context(RemotePathMissing)
                        } else {
                            error
                        }
                    })?;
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
    require_existing: bool,
) -> Result<&'static str> {
    let (_, id) = probe(endpoint, local, password)?;
    if let Some(expected) = expected {
        if id != Some(expected) {
            bail!("该目录的项目标识与当前项目不符");
        }
    }
    if require_existing && id.is_none() {
        bail!("连接成功，但远端目录没有 gogoSync 项目标识");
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
    require_existing: bool,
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
    if require_existing {
        bail!("远端目录没有 gogoSync 项目标识，请核对目录或使用「添加项目」初始化");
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

pub(super) fn select<'a>(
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
    let mut missing_path = false;
    for entry in candidates {
        let result = (|| probe(entry, Some(local), password(entry)?))();
        let reason = match result {
            Ok((remote, Some(id))) if id == expected => {
                let fallback = (!failures.is_empty()).then(|| failures.join("\n"));
                return Ok((remote, entry, fallback));
            }
            Ok(_) => "项目标识不符".to_owned(),
            Err(error) => {
                missing_path |= error.is::<RemotePathMissing>();
                format!("{error:#}")
            }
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
    if missing_path {
        return Err(RemoteDirectoryMissing(failures.join("\n")).into());
    }
    bail!("无法连接远端路径\n{}", failures.join("\n"))
}

pub(super) fn relocate_remote(
    project: &Project,
    local: &Folder,
    chosen: &str,
    destination: &Endpoint,
    password: Option<String>,
    verify_and_save: impl FnOnce() -> Result<()>,
) -> Result<Option<String>> {
    let expected = project.remote_id.context("项目尚未验证")?;
    let (source, original, _) = select(project, local, Some(chosen), |_| Ok(password.clone()))?;
    if let Remote::Filesystem(_, _) = source {
        if super::folder::is_link(&fs::symlink_metadata(&original.address)?) {
            bail!("远端路径是链接，请使用真实目录执行移动");
        }
    }
    let target = source.relocation_target(destination, local, password)?;
    let mut lock = source.lock()?;
    if source.marker()? != Some(expected) {
        bail!("远端源目录已变化，请重新打开移动窗口");
    }
    if let Err(error) = source.move_root_to(&target) {
        // An interrupted MOVE can have succeeded before its response reached the client.
        if !(error.is::<reqwest::Error>() && source.root_missing()
            && target.marker().is_ok_and(|marker| marker == Some(expected)))
        {
            if matches!(source, Remote::Dav(_)) && error.is::<reqwest::Error>() {
                lock.active = false;
                return Err(error.context("移动结果未确认。请检查原路径和目标路径下的项目目录及同步锁"));
            }
            return Err(error.context("远端目录移动失败，请检查目标权限及同名目录"));
        }
    }
    if !target.marker().is_ok_and(|marker| marker == Some(expected)) {
        lock.active = false;
        bail!("无法在新路径读回原项目标识。请检查原路径和目标路径，再重新关联");
    }
    lock.remote = &target;
    let saved = (|| -> Result<()> {
        if !source.root_missing() {
            bail!("无法确认原目录已经移走");
        }
        verify_and_save()
    })();
    if let Err(error) = saved {
        if source.root_missing() && target.marker().is_ok_and(|marker| marker == Some(expected))
            && target.move_root_to(&source).is_ok()
        {
            lock.remote = &source;
            return Err(error.context("新路径验证或保存失败，远端目录已移回原位置"));
        }
        return Err(error.context(format!(
            "无法自动恢复原目录。请先检查 {} 和 {}，再用「更换远端路径」重新关联",
            original.address, destination.address
        )));
    }
    Ok(lock.release().err().map(|error| format!("远端目录已移动，但同步锁释放失败：{error:#}")))
}

pub(super) fn scan_status(
    project: &Project,
    local: &Folder,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
    state: &ProjectState,
) -> Result<Snapshot> {
    let (remote, endpoint, _) = select(project, local, None, password)?;
    let rules = super::rules::Rules::load(local)?;
    let (local_files, remote_files) = std::thread::scope(|scope| -> Result<_> {
        let scan_local = scope.spawn(|| local.scan(&rules));
        let remote_files = remote.scan(&rules);
        let local_files = scan_local
            .join()
            .map_err(|_| anyhow::anyhow!("本地目录扫描异常终止"))??;
        Ok((local_files, remote_files?))
    })?;
    check_case(&local_files.keys().chain(remote_files.keys()).collect())?;
    let shared = SharedIndex::load(
        &remote,
        project.remote_id.context("项目尚未验证")?,
        state,
        false,
    )?;
    Ok(Snapshot {
        endpoint_id: endpoint.id.clone(),
        local: local_files,
        remote: remote_files,
        shared_change: shared.differs_from(&state.baseline()?, &rules),
        rules_revision: rules.revision,
        content_equal: false,
    })
}

pub(super) fn download_project(
    project: &Project,
    destination: &Folder,
    staging: &Folder,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
    mut progress: Option<&mut Progress>,
) -> Result<(Report, BTreeMap<String, Version>)> {
    let (remote, endpoint, fallback) = select(project, destination, None, password)?;
    let plan = plan_rules(staging, &remote, None)?.context("无法确定远端忽略规则")?;
    let mut listing = remote.scan_with_checkpoint(&plan.rules, || Ok(()))?;
    check_case(&listing.keys().collect())?;
    let rule = listing.remove(rules::FILE);
    if rule.is_some() != plan.remote.is_some() {
        bail!("远端 .ggsignore 在扫描期间已变化，请重试");
    }
    let mut report = Report {
        protocol: remote.label(),
        endpoint: endpoint.address.clone(),
        endpoint_id: endpoint.id.clone(),
        fallback,
        ..Report::default()
    };
    let mut versions = BTreeMap::new();
    let files = listing.len() + usize::from(rule.is_some());
    for (checked, (path, entry)) in rule
        .into_iter()
        .map(|entry| (rules::FILE.to_owned(), entry))
        .chain(listing)
        .enumerate()
    {
        let meter = progress.as_deref_mut().map(|progress| {
            progress.phase("restoring", checked, files, checked);
            progress.file("download", &path, entry.size)
        });
        let inspection = remote.inspect_with_progress(&path, true, meter)?;
        let mut version = inspection.version;
        if (entry.tag.is_some() && entry.tag != version.tag)
            || (path == rules::FILE
                && plan
                    .remote
                    .as_ref()
                    .is_none_or(|rule| rule.hash != version.hash))
        {
            bail!("远端文件在下载前已变化：{path}");
        }
        staging.write(
            &path,
            inspection.staged.context("缺少已核对的下载文件")?,
            None,
        )?;
        version.tag = version.tag.map(|tag| format!("{}:{tag}", endpoint.id));
        versions.insert(path.clone(), version);
        report.items.push(Item {
            path,
            action: "download",
            from: None,
        });
    }
    report.downloaded = versions.len();
    Ok((report, versions))
}

fn find_local_moves<'a>(
    baseline: &'a BTreeMap<String, Version>,
    local_files: &'a BTreeMap<String, FileEntry>,
    remote_files: &BTreeMap<String, FileEntry>,
    inspect: impl Fn(&str, &FileEntry) -> Result<Version>,
    remote: &Remote,
    checkpoint: impl Fn() -> Result<()>,
) -> Result<BTreeMap<&'a str, (&'a str, Version)>> {
    let mut old_paths: HashMap<&str, Vec<&str>> = HashMap::new();
    for (path, version) in baseline {
        checkpoint()?;
        if path == rules::FILE || local_files.contains_key(path) || !remote_files.contains_key(path)
        {
            continue;
        }
        old_paths
            .entry(version.hash.as_str())
            .or_default()
            .push(path);
    }
    if old_paths.is_empty() {
        return Ok(BTreeMap::new());
    }
    let mut new_paths: HashMap<String, Vec<&str>> = HashMap::new();
    for (path, entry) in local_files {
        checkpoint()?;
        if path == rules::FILE || remote_files.contains_key(path) || baseline.contains_key(path) {
            continue;
        }
        let version = inspect(path, entry)?;
        if old_paths.contains_key(version.hash.as_str()) {
            new_paths.entry(version.hash).or_default().push(path);
        }
    }
    let unique_names = |paths: Vec<&'a str>| {
        let mut names = HashMap::new();
        for path in paths {
            let name = path.rsplit('/').next().unwrap_or(path);
            names
                .entry(name)
                .and_modify(|candidate| *candidate = None)
                .or_insert(Some(path));
        }
        names
    };
    let mut pairs = Vec::new();
    for (hash, new) in new_paths {
        let old = old_paths.remove(hash.as_str()).unwrap_or_default();
        match (old.as_slice(), new.as_slice()) {
            ([old], [new]) => pairs.push((*old, *new)),
            // A batch of identical files can still be paired by unique original names.
            _ if old.len() == new.len() => {
                let old_names = unique_names(old);
                for (name, new) in unique_names(new) {
                    if let (Some(Some(old)), Some(new)) = (old_names.get(name), new) {
                        pairs.push((*old, new));
                    }
                }
            }
            _ => {}
        }
    }
    let mut moves = BTreeMap::new();
    for (old, new) in pairs {
        checkpoint()?;
        let version = remote.inspect(old, false)?.version;
        if version.hash == baseline[old].hash
            && (!matches!(remote, Remote::Dav(_)) || version.tag.is_some())
        {
            moves.insert(new, (old, version));
        }
    }
    Ok(moves)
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

struct RulePlan {
    rules: Rules,
    local: Option<Version>,
    remote: Option<Version>,
}

fn plan_rules(local: &Folder, remote: &Remote, base: Option<&Version>) -> Result<Option<RulePlan>> {
    let local_text = rules::read(local).context("无法读取本地 .ggsignore")?;
    let remote_text = remote
        .read(rules::FILE)?
        .map(|(reader, _)| rules::read_text(reader))
        .transpose()
        .context("无法读取远端 .ggsignore")?;
    let version = |text: &str| Version {
        hash: rules::hash(text),
        tag: None,
    };
    let local = local_text.as_deref().map(version);
    let remote = remote_text.as_deref().map(version);
    let text = match compare(local.as_ref(), remote.as_ref(), base) {
        Action::Conflict => return Ok(None),
        Action::Download => remote_text.as_deref(),
        _ => local_text.as_deref().or(remote_text.as_deref()),
    };
    let rules = Rules::parse(text.unwrap_or_default())?;
    Ok(Some(RulePlan {
        rules,
        local,
        remote,
    }))
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RunMode {
    Preview,
    Verify,
    Sync,
    Repair,
}

impl RunMode {
    pub(super) fn transfers(self) -> bool {
        self == Self::Sync
    }
    fn full(self) -> bool {
        matches!(self, Self::Verify | Self::Repair)
    }
}

#[cfg(test)]
pub(super) fn run(
    project: &Project,
    chosen: Option<&str>,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
    state: &ProjectState,
    mode: RunMode,
) -> Result<Report> {
    run_with_progress(project, chosen, password, state, mode, None)
}

pub(super) fn run_with_progress(
    project: &Project,
    chosen: Option<&str>,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
    state: &ProjectState,
    mode: RunMode,
    mut progress: Option<&mut Progress>,
) -> Result<Report> {
    let control = progress.as_deref().map(|progress| progress.control.clone());
    let checkpoint = || control.as_ref().map_or(Ok(()), |control| control.checkpoint());
    let stopping = || control.as_ref().is_some_and(|control| control.is_stopping());
    checkpoint()?;
    let local = local_path(&project.local_path)?;
    let (remote, endpoint, fallback) = select(project, &local, chosen, password)?;
    checkpoint()?;
    let remote_scope = format!("remote:{}", endpoint.id);
    let cache_prefix = format!("{}:", endpoint.id);
    let baseline = state.baseline()?;
    // ETags are only comparable within the same access path. Keep raw tags for conditional writes.
    let record = |path: &str, version: &Version| {
        let tag = version
            .tag
            .as_ref()
            .map(|tag| format!("{cache_prefix}{tag}"));
        state.record(
            path,
            &Version {
                hash: version.hash.clone(),
                tag,
            },
        )
    };
    let publish = mode.transfers() || mode == RunMode::Repair;
    let lock = if publish { Some(remote.lock()?) } else { None };
    checkpoint()?;
    let mut report = Report {
        protocol: remote.label(),
        endpoint: endpoint.address.clone(),
        endpoint_id: endpoint.id.clone(),
        fallback,
        ..Report::default()
    };
    let Some(RulePlan {
        rules,
        local: local_rule,
        remote: remote_rule,
    }) = plan_rules(&local, &remote, baseline.get(rules::FILE))?
    else {
        report.conflicts = 1;
        report.items.push(Item {
            path: rules::FILE.to_owned(),
            action: "conflict",
            from: None,
        });
        return Ok(report);
    };
    let project_id = project.remote_id.context("项目尚未验证")?;
    let shared = SharedIndex::load(&remote, project_id, state, false).or_else(|error| {
        if mode == RunMode::Repair {
            SharedIndex::load(&remote, project_id, state, true)
        } else {
            Err(error)
        }
    });
    let revision = shared
        .as_ref()
        .ok()
        .and_then(SharedIndex::revision)
        .map(|id| id.to_string());
    let revision_key = format!("cache-revision:{remote_scope}");
    let new_revision = revision.is_some() && revision != state.get(&revision_key)?;
    let mut local_files = local.scan_with_checkpoint(&rules, checkpoint)?;
    let mut remote_files = remote.scan_with_checkpoint(&rules, checkpoint)?;
    checkpoint()?;
    if local_files.contains_key(rules::FILE) != local_rule.is_some()
        || remote_files.contains_key(rules::FILE) != remote_rule.is_some()
    {
        bail!(".ggsignore 在扫描期间已变化，请重试");
    }
    let paths = local_files
        .keys()
        .chain(remote_files.keys())
        .collect::<BTreeSet<_>>();
    check_case(&paths)?;
    let mut folders = BTreeSet::new();
    let local_cache = state.cache("local")?;
    let remote_cache = state.cache(&remote_scope)?;
    let moves = if mode == RunMode::Repair {
        BTreeMap::new()
    } else {
        find_local_moves(
            &baseline,
            &local_files,
            &remote_files,
            |path, entry| {
                if !mode.full() {
                    if let Some((_, version)) = local_cache
                        .get(path)
                        .filter(|(cached, _)| entry.matches(cached))
                    {
                        return Ok(version.clone());
                    }
                }
                Ok(inspect_folder(&local, path, false)?.version)
            },
            &remote,
            checkpoint,
        )?
    };
    let moved_from: HashSet<_> = moves.values().map(|(path, _)| *path).collect();
    let mut observed_local = HashCache::new();
    let mut observed_remote = HashCache::new();
    let mut manifest = if publish {
        shared
            .as_ref()
            .map(|index| index.ignored_files(&rules))
            .unwrap_or_default()
    } else {
        BTreeMap::new()
    };
    let rule_path = paths
        .iter()
        .copied()
        .find(|key| key.as_str() == rules::FILE);
    let files = paths.len();
    for (checked, key) in rule_path
        .into_iter()
        .chain(paths.into_iter().filter(|key| key.as_str() != rules::FILE))
        .enumerate()
    {
        if stopping() {
            report.cancelled = true;
            break;
        }
        if let Some(progress) = progress.as_deref_mut() {
            progress.phase("checking", checked, files, report.uploaded + report.downloaded);
        }
        if moved_from.contains(key.as_str()) {
            continue;
        }
        if let Some((old, expected)) = moves.get(key.as_str()) {
            if mode.transfers() {
                let local_new = inspect_folder(&local, key, false)?;
                if local_new.version.hash != expected.hash || local.read(old)?.is_some() {
                    bail!("本地移动内容已变化，请重新同步：{old} → {key}");
                }
                remote.move_file(old, key, expected, &mut folders)?;
                let saved = remote.inspect(key, false)?;
                if saved.version.hash != expected.hash {
                    bail!("远端移动后的文件校验失败：{key}");
                }
                manifest.insert(
                    key.clone(),
                    FileRecord {
                        hash: saved.version.hash.clone(),
                        size: saved.attributes.as_ref().and_then(|entry| entry.size),
                    },
                );
                remember(key, &mut observed_local, &local_new);
                remember(key, &mut observed_remote, &saved);
                let version = Version {
                    hash: saved.version.hash,
                    tag: saved.version.tag.map(|tag| format!("{cache_prefix}{tag}")),
                };
                state.record_move(old, key, &version)?;
            }
            report.moved += 1;
            report.items.push(Item {
                path: key.clone(),
                action: "move_remote",
                from: Some((*old).to_owned()),
            });
            continue;
        }
        let is_rule = key == rules::FILE;
        // If one copy of the rule file disappears, restore it from the other side.
        let base = baseline
            .get(key)
            .filter(|_| !is_rule || (local_rule.is_some() && remote_rule.is_some()));
        let inspection_mode = if is_rule { RunMode::Verify } else { mode };
        let local_version = inspected(
            key,
            local_files.get(key),
            &local_cache,
            &mut observed_local,
            inspection_mode,
            || {
                let meter = progress.as_deref().map(|progress| {
                    progress.file("readingLocal", key, local_files.get(key).and_then(|entry| entry.size))
                });
                inspect_folder_with_progress(&local, key, false, meter)
            },
        )?
        .map(|result| result.version);
        let keep = mode.transfers()
            && match (&local_version, base) {
                (None, None) => true,
                (Some(local), Some(base)) => local.hash == base.hash,
                _ => false,
            };
        let shared_disagrees = |version: &Version| {
            new_revision
                && shared
                    .as_ref()
                    .is_ok_and(|index| index.disagrees_with(key, &version.hash))
        };
        let recheck_remote = remote_cache
            .get(key)
            .is_some_and(|(_, version)| shared_disagrees(version));
        let mut remote_inspection = inspected(
            key,
            remote_files.get(key),
            &remote_cache,
            &mut observed_remote,
            if recheck_remote {
                RunMode::Verify
            } else {
                inspection_mode
            },
            || {
                if !inspection_mode.full() {
                    if let (Some(base), Some(entry)) = (
                        base.filter(|version| !shared_disagrees(version)),
                        remote_files.get(key),
                    ) {
                        let tag = base
                            .tag
                            .as_deref()
                            .and_then(|tag| tag.strip_prefix(&cache_prefix));
                        if tag.is_some() && tag == entry.tag.as_deref() {
                            return Ok(Inspection {
                                version: Version {
                                    hash: base.hash.clone(),
                                    tag: entry.tag.clone(),
                                },
                                attributes: Some(entry.clone()),
                                staged: None,
                            });
                        }
                    }
                }
                let meter = progress.as_deref().map(|progress| {
                    let phase = if local_version.is_none() && base.is_none() {
                        "download"
                    } else {
                        "readingRemote"
                    };
                    progress.file(phase, key, remote_files.get(key).and_then(|entry| entry.size))
                });
                remote.inspect_with_progress(key, keep, meter)
            },
        )?;
        let remote_version = remote_inspection.as_ref().map(|result| &result.version);
        if is_rule
            && (local_version.as_ref().map(|v| &v.hash) != local_rule.as_ref().map(|v| &v.hash)
                || remote_version.map(|v| &v.hash) != remote_rule.as_ref().map(|v| &v.hash))
        {
            bail!(".ggsignore 在扫描期间已变化，请重试");
        }
        if publish {
            if let Some(version) = remote_version {
                manifest.insert(
                    key.clone(),
                    FileRecord {
                        hash: version.hash.clone(),
                        size: remote_inspection
                            .as_ref()
                            .and_then(|result| result.attributes.as_ref())
                            .and_then(|entry| entry.size),
                    },
                );
            }
        }
        if stopping() {
            report.cancelled = true;
            break;
        }
        let action = compare(local_version.as_ref(), remote_version, base);
        let name = match action {
            Action::Equal => {
                if mode.transfers() {
                    record(key, remote_version.context("缺少远端版本")?)?;
                }
                continue;
            }
            Action::Upload => {
                if mode.transfers() {
                    let source = local.read(key)?.context("上传前本地文件已移除")?;
                    let version = local_version.as_ref().context("缺少本地版本")?;
                    let mut file = stage(source, version, key)?;
                    let size = file.metadata()?.len();
                    if let Some(progress) = progress.as_deref() {
                        let meter = Some(progress.file("upload", key, Some(size)));
                        match &remote {
                            Remote::Filesystem(folder, _) => {
                                folder.write_with_progress(key, file, remote_version, meter)?;
                            }
                            Remote::Dav(dav) => {
                                file.rewind()?;
                                let body = reqwest::blocking::Body::sized(Meter::new(file, meter), size);
                                dav.write_body(
                                    key,
                                    body,
                                    remote_version.map(|version| version.tag.as_deref()),
                                    &mut folders,
                                )?;
                            }
                        }
                    } else {
                        remote.write(key, file, remote_version, &mut folders)?;
                    }
                    let saved = remote.inspect(key, false)?;
                    if saved.version.hash != version.hash {
                        bail!("上传后的远端文件验证失败：{key}");
                    }
                    manifest.insert(
                        key.clone(),
                        FileRecord {
                            hash: saved.version.hash.clone(),
                            size: Some(size),
                        },
                    );
                    remember(key, &mut observed_remote, &saved);
                    record(key, &saved.version)?;
                }
                report.uploaded += 1;
                "upload"
            }
            Action::Download => {
                if mode.transfers() {
                    let inspection = remote_inspection.as_mut().context("缺少远端版本")?;
                    let version = &inspection.version;
                    let file = match inspection.staged.take() {
                        Some(file) => file,
                        None => {
                            let (source, _) = remote.read(key)?.context("下载前远端文件已移除")?;
                            let size = inspection.attributes.as_ref().and_then(|entry| entry.size);
                            let meter = progress
                                .as_deref()
                                .map(|progress| progress.file("download", key, size));
                            stage(measured(source, meter), version, key)?
                        }
                    };
                    local.write(key, file, local_version.as_ref())?;
                    let saved = inspect_folder(&local, key, false)?;
                    if saved.version.hash != version.hash {
                        bail!("下载后的本地文件验证失败：{key}");
                    }
                    remember(key, &mut observed_local, &saved);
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
                if let (None, Some(version), Some(base)) = (&local_version, remote_version, base) {
                    report.local_missing.push(MissingFile {
                        path: key.clone(),
                        hash: version.hash.clone(),
                        can_delete: base.hash == version.hash
                            && (!matches!(remote, Remote::Dav(_)) || version.tag.is_some()),
                    });
                }
                "missing"
            }
        };
        report.items.push(Item {
            path: key.clone(),
            action: name,
            from: None,
        });
    }
    if report.cancelled {
        // A partial scan cannot replace the shared index or a complete observation.
        if report.uploaded + report.downloaded + report.moved > 0 {
            state.reset_observations()?;
        }
        if let Some(lock) = lock {
            lock.release().context("同步已停止，NAS 同步锁释放失败")?;
        }
        return Ok(report);
    }
    if let Some(progress) = progress {
        progress.phase("finalizing", files, files, report.uploaded + report.downloaded);
    }
    // Persist only attributes that were paired with an observed hash.
    state.save_cache("local", &local_cache, &observed_local)?;
    state.save_cache(&remote_scope, &remote_cache, &observed_remote)?;
    if let Some(revision) = &revision {
        state.put(&revision_key, revision)?;
    }
    let index_result = shared.and_then(|index| {
        if publish {
            index.publish(&remote, project_id, state, manifest)
        } else {
            Ok(None)
        }
    });
    report.index_warning = match index_result {
        Ok(warning) => warning,
        Err(error) if mode == RunMode::Repair => return Err(error.context("无法修复共享索引")),
        Err(error) => Some(format!("{error:#}")),
    };
    if let Some(lock) = lock {
        lock.release()
            .context("文件同步已结束，NAS 同步锁释放失败")?;
    }
    if mode.transfers() {
        state.reset_observations()?;
        for item in &report.items {
            let (listing, observed) = match item.action {
                "upload" | "move_remote" => (&mut remote_files, &observed_remote),
                "download" => (&mut local_files, &observed_local),
                _ => continue,
            };
            if let Some(from) = &item.from {
                listing.remove(from);
            }
            if let Some((attributes, _)) = observed.get(&item.path) {
                listing.insert(item.path.clone(), attributes.clone());
            }
        }
    }
    let snapshot = Snapshot {
        endpoint_id: endpoint.id.clone(),
        local: local_files,
        remote: remote_files,
        shared_change: false,
        rules_revision: rules.revision,
        content_equal: report.conflicts == 0
            && report.skipped == 0
            && (mode.transfers() || report.uploaded + report.downloaded + report.moved == 0),
    };
    state.set_observation(&snapshot)?;
    if !mode.transfers() {
        report.snapshot = Some(snapshot);
    }
    Ok(report)
}

pub(super) fn resolve_missing(
    project: &Project,
    endpoint_id: &str,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
    state: &ProjectState,
    files: &[MissingFile],
    action: MissingAction,
    mut progress: Option<&mut Progress>,
) -> Result<(Report, Result<Report>)> {
    let paths = files.iter().map(|file| &file.path).collect::<BTreeSet<_>>();
    if paths.is_empty() || paths.len() != files.len() {
        bail!("请选择要处理的文件，路径不能重复");
    }
    for path in &paths {
        for part in path.split('/') {
            validate_segment(part)?;
            if is_internal(part) {
                bail!("无法处理内部路径：{path}");
            }
        }
    }
    check_case(&paths)?;

    let local = local_path(&project.local_path)?;
    let (remote, endpoint, _) = select(project, &local, Some(endpoint_id), &password)?;
    let lock = remote.lock()?;
    let project_id = project.remote_id.context("项目尚未验证")?;
    let baseline = state.baseline()?;
    let rules = plan_rules(&local, &remote, baseline.get(rules::FILE))?
        .context("两端 .ggsignore 有冲突，请先统一规则文件")?
        .rules;
    let trash = format!("{TRASH}/{}-{}", super::now(), Uuid::new_v4());
    let mut folders = BTreeSet::new();
    let mut removed = Vec::new();
    let mut report = Report {
        protocol: remote.label(),
        endpoint: endpoint.address.clone(),
        endpoint_id: endpoint.id.clone(),
        ..Report::default()
    };
    for (checked, requested) in files.iter().enumerate() {
        let path = requested.path.as_str();
        let phase = if action == MissingAction::Restore { "restoring" } else { "trashing" };
        if let Some(progress) = progress.as_deref_mut() {
            progress.phase(phase, checked, files.len(), report.downloaded + report.deleted);
            progress.detail(path);
        }
        let change = (|| {
            if rules.excludes_file(path) {
                bail!("文件已被 .ggsignore 排除，请重新检查同步状态");
            }
            let base = baseline
                .get(path)
                .context("此文件已不在同步基线中，请重新同步")?;
            if local.read(path)?.is_some() {
                bail!("本地文件已存在，请重新同步后处理");
            }
            if action == MissingAction::Delete && base.hash != requested.hash {
                bail!("远端文件已改动，可以下载回来");
            }
            let meter = progress.as_deref().map(|progress| {
                let phase = if action == MissingAction::Restore { "download" } else { "readingRemote" };
                progress.file(phase, path, None)
            });
            let mut current = remote.inspect_with_progress(path, action == MissingAction::Restore, meter)?;
            if current.version.hash != requested.hash {
                bail!("远端文件已变化，请重新同步后处理");
            }
            match action {
                MissingAction::Restore => {
                    let file = current.staged.take().context("缺少已核对的下载文件")?;
                    local.write(path, file, None)?;
                    report.downloaded += 1;
                    report.items.push(Item {
                        path: path.into(),
                        action: "download",
                        from: None,
                    });
                    let tag = current
                        .version
                        .tag
                        .map(|tag| format!("{}:{tag}", endpoint.id));
                    state.record(
                        path,
                        &Version {
                            hash: current.version.hash,
                            tag,
                        },
                    )?;
                }
                MissingAction::Delete => {
                    if local.read(path)?.is_some() {
                        bail!("本地文件已重新出现，请重新同步后处理");
                    }
                    remote.move_file(
                        path,
                        &format!("{trash}/{path}"),
                        &current.version,
                        &mut folders,
                    )?;
                    removed.push(path.into());
                    report.deleted += 1;
                    report.items.push(Item {
                        path: path.into(),
                        action: "delete_remote",
                        from: None,
                    });
                    state.forget(path)?;
                }
            }
            Ok::<_, anyhow::Error>(())
        })();
        if let Err(error) = change {
            report.skipped += 1;
            report.resolution_errors.push(ResolutionError {
                path: path.into(),
                error: format!("{error:#}"),
            });
        }
    }
    if let Some(progress) = progress.as_deref_mut() {
        progress.phase("finalizing", files.len(), files.len(), report.downloaded + report.deleted);
    }
    if !removed.is_empty() {
        report.trash_path = Some(trash);
        report.index_warning = match SharedIndex::load(&remote, project_id, state, false)
            .and_then(|index| index.publish_removals(&remote, project_id, state, &removed))
        {
            Ok(warning) => warning,
            Err(error) => Some(format!("{error:#}")),
        };
    }
    if report.deleted > 0 || report.downloaded > 0 {
        state.reset_observations()?;
    }
    lock.release()?;
    if let Some(progress) = progress.as_deref_mut() {
        progress.stage("rechecking");
    }
    let check = run_with_progress(project, Some(endpoint_id), password, state, RunMode::Preview, progress);
    Ok((report, check))
}

pub(super) fn cleanup_trash(
    project: &Project,
    local: &Folder,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
    cutoff: i64,
    still_enabled: impl Fn() -> Result<bool>,
) -> Result<()> {
    let (remote, _, _) = select(project, local, None, password)?;
    let expired = |batch: &str, entry: &FileEntry| {
        super::trash::batch_created(batch, entry).is_some_and(|created| created < cutoff)
    };
    if !remote
        .trash_batches()?
        .iter()
        .any(|(batch, entry)| expired(batch, entry))
    {
        return Ok(());
    }
    let lock = remote.lock()?;
    for (batch, entry) in remote.trash_batches()? {
        if expired(&batch, &entry) && still_enabled()? {
            remote
                .purge_trash_batch(&batch)
                .with_context(|| format!("无法清理远端回收批次 {batch}"))?;
        }
    }
    lock.release()
}

struct Inspection {
    version: Version,
    attributes: Option<FileEntry>,
    staged: Option<File>,
}

fn inspected(
    key: &str,
    entry: Option<&FileEntry>,
    cache: &HashCache,
    observed: &mut HashCache,
    mode: RunMode,
    read: impl FnOnce() -> Result<Inspection>,
) -> Result<Option<Inspection>> {
    let Some(entry) = entry else { return Ok(None) };
    let inspected = match cache.get(key) {
        Some((attributes, version)) if !mode.full() && entry.matches(attributes) => Inspection {
            version: version.clone(),
            attributes: Some(entry.clone()),
            staged: None,
        },
        _ => read()?,
    };
    if let Some(attributes) = &inspected.attributes {
        if entry.tag.is_some() && attributes.tag.is_some() && entry.tag != attributes.tag {
            bail!("远端文件在扫描后已变化：{key}");
        }
        if entry.matches(attributes) {
            remember(key, observed, &inspected);
        }
    }
    Ok(Some(inspected))
}

fn remember(key: &str, observed: &mut HashCache, inspection: &Inspection) {
    if let Some(attributes) = &inspection.attributes {
        if attributes.matches(attributes) {
            observed.insert(
                key.to_owned(),
                (attributes.clone(), inspection.version.clone()),
            );
        }
    }
}

fn inspect_folder(folder: &Folder, key: &str, keep: bool) -> Result<Inspection> {
    inspect_folder_with_progress(folder, key, keep, None)
}

fn inspect_folder_with_progress(
    folder: &Folder,
    key: &str,
    keep: bool,
    progress: Option<Progress>,
) -> Result<Inspection> {
    let before = folder.attributes(key)?;
    let reader = folder.read(key)?.context("文件在扫描后移除")?;
    let meter = progress.map(|progress| progress.with_size(before.size));
    let (hash, staged) = hash_file(measured(reader, meter), keep)?;
    let after = folder.attributes(key)?;
    if before != after {
        bail!("文件在核对期间已变化：{key}");
    }
    Ok(Inspection {
        version: Version { hash, tag: None },
        attributes: Some(after),
        staged,
    })
}

fn measured(reader: Box<dyn Read>, progress: Option<Progress>) -> Box<dyn Read> {
    match progress {
        Some(progress) => Box::new(Meter::new(reader, Some(progress))),
        None => reader,
    }
}

fn hash_file(mut reader: Box<dyn Read>, keep: bool) -> Result<(String, Option<File>)> {
    if !keep {
        return Ok((sha256(reader)?, None));
    }
    let mut file = tempfile::tempfile()?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let len = reader.read(&mut buffer)?;
        if len == 0 {
            break;
        }
        file.write_all(&buffer[..len])?;
        hasher.update(&buffer[..len]);
    }
    Ok((format!("{:x}", hasher.finalize()), Some(file)))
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

pub use super::webdav_client::validate_segment;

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
            auto_sync_enabled: None,
            interval_minutes: 0,
            tags: Vec::new(),
            icon: Default::default(),
            icon_color: None,
            auto_refresh_mode: super::super::RefreshMode::Light,
        }
    }

    fn sync(project: &Project, state: &ProjectState) -> Report {
        run(project, None, |_| Ok(None), state, RunMode::Sync).unwrap()
    }

    #[test]
    fn stopped_sync_leaves_files_available_for_the_next_run() -> Result<()> {
        let local = tempfile::tempdir()?;
        let remote = tempfile::tempdir()?;
        let mut project = project(local.path(), remote.path());
        let root = local_path(&project.local_path)?;
        project.remote_id = Some(verify_endpoints(
            &root,
            None,
            project.endpoints.iter().map(|entry| (entry, Ok(None))),
            false,
        )?);
        fs::write(local.path().join("example.txt"), "content")?;
        let state = ProjectState::memory()?;
        let control = super::super::progress::RunControl::new(None);
        let mut progress = Progress::start(&project.id, "checking", Some(control.clone()), |_| {});
        control.request_stop();
        match run_with_progress(&project, None, |_| Ok(None), &state, RunMode::Sync, Some(&mut progress)) {
            Err(error) => assert!(error.is::<super::super::progress::Stopped>()),
            Ok(_) => panic!("a stopped run must not finish as a successful sync"),
        }
        assert!(!remote.path().join("example.txt").exists());
        assert_eq!(sync(&project, &state).uploaded, 1);
        assert_eq!(fs::read_to_string(remote.path().join("example.txt"))?, "content");
        Ok(())
    }

    #[test]
    fn recognizes_local_moves_without_moving_changed_or_ambiguous_remote_files() -> Result<()> {
        let local = tempfile::tempdir()?;
        let remote = tempfile::tempdir()?;
        let mut project = project(local.path(), remote.path());
        let root = local_path(&project.local_path)?;
        project.remote_id = Some(verify_endpoints(
            &root,
            None,
            project.endpoints.iter().map(|entry| (entry, Ok(None))),
            false,
        )?);
        let state = ProjectState::memory()?;
        for (name, content) in [
            ("original.txt", "unique"),
            ("unchanged-copy.txt", "unique"),
            ("changed.txt", "old"),
            ("ambiguous.txt", "shared"),
        ] {
            fs::write(local.path().join(name), content)?;
        }
        assert_eq!(sync(&project, &state).uploaded, 4);
        fs::create_dir(local.path().join("folder"))?;
        for (old, new) in [
            ("original.txt", "renamed.txt"),
            ("changed.txt", "changed.txt"),
            ("ambiguous.txt", "ambiguous.txt"),
        ] {
            fs::rename(
                local.path().join(old),
                local.path().join("folder").join(new),
            )?;
        }
        fs::write(remote.path().join("changed.txt"), "modified remotely")?;
        fs::write(local.path().join("another.txt"), "shared")?;
        let preview = run(&project, None, |_| Ok(None), &state, RunMode::Preview)?;
        assert_eq!(preview.moved, 1);
        assert_eq!(preview.skipped, 2);
        assert!(preview.items.iter().any(|item| item.action == "move_remote"
            && item.path == "folder/renamed.txt"
            && item.from.as_deref() == Some("original.txt")));
        assert!(remote.path().join("original.txt").exists());
        let report = sync(&project, &state);
        assert_eq!(report.moved, 1);
        assert_eq!(report.skipped, 2);
        assert!(!remote.path().join("original.txt").exists());
        assert_eq!(
            fs::read_to_string(remote.path().join("folder/renamed.txt"))?,
            "unique"
        );
        assert_eq!(
            fs::read_to_string(remote.path().join("changed.txt"))?,
            "modified remotely"
        );
        assert!(remote.path().join("ambiguous.txt").exists());
        assert_eq!(
            fs::read_to_string(remote.path().join("unchanged-copy.txt"))?,
            "unique"
        );
        let baseline = state.baseline()?;
        assert!(!baseline.contains_key("original.txt"));
        assert!(baseline.contains_key("folder/renamed.txt"));
        assert_eq!(sync(&project, &state).moved, 0);
        Ok(())
    }

    #[test]
    fn syncs_moves_between_subfolders_for_identical_files_with_distinct_names() -> Result<()> {
        let local = tempfile::tempdir()?;
        let remote = tempfile::tempdir()?;
        let mut project = project(local.path(), remote.path());
        project.remote_id = Some(verify_endpoints(
            &local_path(&project.local_path)?,
            None,
            project.endpoints.iter().map(|entry| (entry, Ok(None))),
            false,
        )?);
        let state = ProjectState::memory()?;
        let old = local.path().join("1");
        let new = local.path().join("2");
        fs::create_dir(&old)?;
        fs::create_dir(&new)?;
        let filenames = ["copy (2).txt", "copy.txt"];
        for name in filenames {
            fs::write(old.join(name), "identical content")?;
        }
        assert_eq!(sync(&project, &state).uploaded, 2);
        for name in filenames {
            fs::rename(old.join(name), new.join(name))?;
        }

        let preview = run(&project, None, |_| Ok(None), &state, RunMode::Preview)?;
        assert_eq!(preview.skipped, 0, "a move must not be reported as missing");
        assert_eq!(preview.moved, 2);
        assert!(remote.path().join("1/copy.txt").exists());
        let report = sync(&project, &state);
        assert_eq!((report.moved, report.uploaded, report.skipped), (2, 0, 0));
        assert!(report.local_missing.is_empty());
        for name in filenames {
            assert!(!remote.path().join("1").join(name).exists());
            assert_eq!(
                fs::read_to_string(remote.path().join("2").join(name))?,
                "identical content"
            );
        }
        assert_eq!(sync(&project, &state).skipped, 0);
        Ok(())
    }

    #[test]
    fn applies_root_ignore_rules_without_transferring_or_forgetting_excluded_files() -> Result<()> {
        let local = tempfile::tempdir()?;
        let remote = tempfile::tempdir()?;
        let mut project = project(local.path(), remote.path());
        let folder = local_path(&project.local_path)?;
        assert!(verify_endpoints(
            &folder,
            None,
            project.endpoints.iter().map(|entry| (entry, Ok(None))),
            true
        )
        .is_err());
        assert!(!remote.path().join(MARKER).exists());
        project.remote_id = Some(verify_endpoints(
            &folder,
            None,
            project.endpoints.iter().map(|entry| (entry, Ok(None))),
            false,
        )?);
        assert_eq!(
            verify_endpoints(
                &folder,
                None,
                project.endpoints.iter().map(|entry| (entry, Ok(None))),
                true
            )?,
            project.remote_id.unwrap()
        );

        let state = ProjectState::memory()?;
        fs::write(local.path().join("tracked.tmp"), "original")?;
        sync(&project, &state);
        fs::remove_file(local.path().join("tracked.tmp"))?;
        let missing = run(&project, None, |_| Ok(None), &state, RunMode::Preview)?;
        assert_eq!(missing.local_missing.len(), 1);
        fs::write(
            local.path().join(".ggsignore"),
            "*.tmp\n!important.tmp\n/cache/\n!cache/keep.txt\nlogs/**/debug.log\n.ggsignore\n",
        )?;
        let (skipped, _) = resolve_missing(
            &project,
            &missing.endpoint_id,
            |_| Ok(None),
            &state,
            &missing.local_missing,
            MissingAction::Delete,
            None,
        )?;
        assert_eq!((skipped.deleted, skipped.skipped), (0, 1));
        assert!(remote.path().join("tracked.tmp").exists());
        for root in [local.path(), remote.path()] {
            fs::create_dir(root.join("cache"))?;
            fs::create_dir_all(root.join("logs/old"))?;
            fs::write(root.join("cache/keep.txt"), "ignored")?;
            fs::write(root.join("logs/old/debug.log"), "ignored")?;
        }
        fs::write(local.path().join("local.tmp"), "ignored")?;
        fs::write(remote.path().join("remote.tmp"), "ignored")?;
        fs::write(local.path().join("important.tmp"), "included")?;
        let report = sync(&project, &state);
        assert_eq!(
            (report.uploaded, report.downloaded, report.skipped),
            (2, 0, 0)
        );
        assert!(remote.path().join("important.tmp").exists());
        assert!(!remote.path().join("local.tmp").exists());
        assert!(!local.path().join("remote.tmp").exists());
        assert_eq!(
            fs::read(local.path().join(rules::FILE))?,
            fs::read(remote.path().join(rules::FILE))?
        );
        assert!(state.baseline()?.contains_key("tracked.tmp"));
        assert!(!scan_status(&project, &folder, |_| Ok(None), &state)?.shared_change);

        fs::write(local.path().join(rules::FILE), "")?;
        let report = run(&project, None, |_| Ok(None), &state, RunMode::Preview)?;
        assert!(report
            .local_missing
            .iter()
            .any(|file| file.path == "tracked.tmp"));
        Ok(())
    }

    #[test]
    fn applies_remote_ignore_rules_before_first_download_and_stops_on_rule_conflict() -> Result<()>
    {
        let local = tempfile::tempdir()?;
        let remote = tempfile::tempdir()?;
        let mut project = project(local.path(), remote.path());
        let folder = local_path(&project.local_path)?;
        project.remote_id = Some(verify_endpoints(
            &folder,
            None,
            project.endpoints.iter().map(|entry| (entry, Ok(None))),
            false,
        )?);
        let remote_rules = remote.path().join(rules::FILE);
        let local_rules = local.path().join(rules::FILE);
        fs::write(&remote_rules, "*.tmp\n")?;
        fs::write(remote.path().join("hidden.tmp"), "ignore me")?;
        fs::write(remote.path().join("visible.txt"), "download me")?;
        let state = ProjectState::memory()?;
        let report = sync(&project, &state);
        assert_eq!(report.downloaded, 2);
        assert_eq!(report.items[0].path, rules::FILE);
        assert_eq!(fs::read_to_string(&local_rules)?, "*.tmp\n");
        assert!(!local.path().join("hidden.tmp").exists());

        fs::remove_file(&local_rules)?;
        let report = sync(&project, &state);
        assert_eq!(report.downloaded, 1);
        assert_eq!(fs::read_to_string(&local_rules)?, "*.tmp\n");

        fs::write(&local_rules, "*.bak\n")?;
        fs::write(&remote_rules, "*.log\n")?;
        fs::write(local.path().join("unrelated.txt"), "wait for rules")?;
        let report = sync(&project, &state);
        assert_eq!(
            (report.conflicts, report.uploaded, report.downloaded),
            (1, 0, 0)
        );
        assert_eq!(report.items[0].path, rules::FILE);
        assert_eq!(fs::read_to_string(&remote_rules)?, "*.log\n");
        assert_eq!(fs::read_to_string(&local_rules)?, "*.bak\n");
        assert!(!remote.path().join("unrelated.txt").exists());
        Ok(())
    }

    #[test]
    fn purges_only_expired_trash_batches_when_enabled() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let local = tmp.path().join("local");
        let remote = tmp.path().join("remote");
        fs::create_dir(&local)?;
        fs::create_dir(&remote)?;
        let mut project = project(&local, &remote);
        let folder = local_path(&project.local_path)?;
        project.remote_id = Some(verify_endpoints(
            &folder,
            None,
            project.endpoints.iter().map(|entry| (entry, Ok(None))),
            false,
        )?);
        let old = remote.join(TRASH).join(format!("100-{}", Uuid::new_v4()));
        let recent = remote.join(TRASH).join(format!("300-{}", Uuid::new_v4()));
        let unrelated = remote.join(TRASH).join("other");
        for batch in [&old, &recent, &unrelated] {
            fs::create_dir_all(batch.join("nested"))?;
            fs::write(batch.join("nested/file.txt"), "content")?;
        }
        let legacy = remote.join(TRASH).join(Uuid::new_v4().to_string());
        fs::create_dir(&legacy)?;
        fs::write(remote.join("keep.txt"), "project content")?;
        cleanup_trash(&project, &folder, |_| Ok(None), 200, || Ok(false))?;
        assert!(old.is_dir());
        cleanup_trash(&project, &folder, |_| Ok(None), 200, || Ok(true))?;
        assert!(!old.exists());
        assert!(recent.join("nested/file.txt").is_file());
        assert!(unrelated.is_dir());
        assert!(legacy.is_dir());
        assert!(remote.join("keep.txt").is_file());
        assert!(!remote.join(LOCK).exists());
        Ok(())
    }

    #[test]
    fn resolves_selected_missing_files_and_preserves_changed_remote_versions() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let local = temp.path().join("local");
        let remote = temp.path().join("remote");
        fs::create_dir(&local)?;
        fs::create_dir(&remote)?;
        let mut project = project(&local, &remote);
        let folder = local_path(&project.local_path)?;
        project.remote_id = Some(verify_endpoints(
            &folder,
            None,
            project.endpoints.iter().map(|entry| (entry, Ok(None))),
            false,
        )?);
        let state = ProjectState::memory()?;
        for name in ["restore.txt", "delete.txt", "changed.txt"] {
            fs::write(local.join(name), name)?;
        }
        assert_eq!(sync(&project, &state).uploaded, 3);
        for name in ["restore.txt", "delete.txt", "changed.txt"] {
            fs::remove_file(local.join(name))?;
        }
        fs::write(remote.join("changed.txt"), "new remote content")?;
        let missing = sync(&project, &state);
        assert_eq!(missing.local_missing.len(), 3);
        let snapshot = run(&project, None, |_| Ok(None), &state, RunMode::Preview)?
            .snapshot
            .unwrap();
        assert!(!local.join("restore.txt").exists());
        let file = |name: &str| {
            missing
                .local_missing
                .iter()
                .find(|item| item.path == name)
                .unwrap()
        };
        let resolve = |name: &str, action| {
            resolve_missing(
                &project,
                &missing.endpoint_id,
                |_| Ok(None),
                &state,
                std::slice::from_ref(file(name)),
                action,
                None,
            )
        };
        let updates = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = updates.clone();
        let mut progress = Progress::start(&project.id, "preparing", None, move |update| {
            observed.lock().unwrap().push(serde_json::to_value(update).unwrap());
        });
        let (restored, _) = resolve_missing(
            &project,
            &missing.endpoint_id,
            |_| Ok(None),
            &state,
            std::slice::from_ref(file("restore.txt")),
            MissingAction::Restore,
            Some(&mut progress),
        )?;
        progress.finish();
        assert_eq!(restored.downloaded, 1);
        {
            let updates = updates.lock().unwrap();
            assert!(updates.iter().any(|update| update["phase"] == "restoring" && update["files"] == 1));
            assert!(updates.iter().any(|update| update["phase"] == "finalizing" && update["checked"] == 1));
            assert!(updates.iter().any(|update| update["phase"] == "rechecking"));
            assert_eq!(updates.last().unwrap()["phase"], "done");
        }
        assert_eq!(fs::read(local.join("restore.txt"))?, b"restore.txt");
        assert_eq!(resolve("changed.txt", MissingAction::Delete)?.0.skipped, 1);
        assert_eq!(fs::read(remote.join("changed.txt"))?, b"new remote content");
        let (deleted, check) = resolve("delete.txt", MissingAction::Delete)?;
        assert_eq!(deleted.deleted, 1);
        let mut status = super::super::status::FileCheck::default();
        status.verified(&mut check?, 1);
        assert_eq!(
            serde_json::to_value(&status.summary)?["state"],
            "needsAttention"
        );
        let checked = state
            .observation(&snapshot)?
            .context("处理后应保存核对结果")?;
        assert!(!checked.remote.contains_key("delete.txt"));
        assert!(!remote.join("delete.txt").exists());
        assert_eq!(
            fs::read(remote.join(deleted.trash_path.unwrap()).join("delete.txt"))?,
            b"delete.txt"
        );
        assert!(!state.baseline()?.contains_key("delete.txt"));
        let target = Remote::Filesystem(Folder(remote), RemoteKind::Smb);
        let index = SharedIndex::load(&target, project.remote_id.unwrap(), &state, false)?;
        assert!(index.disagrees_with("delete.txt", &file("delete.txt").hash));
        let (restored, check) = resolve("changed.txt", MissingAction::Restore)?;
        assert_eq!(restored.downloaded, 1);
        status.verified(&mut check?, 2);
        assert_eq!(serde_json::to_value(&status.summary)?["state"], "equal");
        assert_eq!(fs::read(local.join("changed.txt"))?, b"new remote content");

        fs::remove_file(local.join("restore.txt"))?;
        let missing = sync(&project, &state);
        let (deleted, check) = resolve_missing(
            &project,
            &missing.endpoint_id,
            |_| Ok(None),
            &state,
            &missing.local_missing,
            MissingAction::Delete,
            None,
        )?;
        assert_eq!(deleted.deleted, 1);
        status.verified(&mut check?, 3);
        assert_eq!(serde_json::to_value(&status.summary)?["state"], "equal");
        Ok(())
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
        assert!(test_endpoint(&first.endpoints[0], Some(&local), None, None, false).is_ok());
        assert!(!nas.join(CONTROL).exists());
        first.remote_id = Some(
            verify_endpoints(
                &local,
                None,
                first.endpoints.iter().map(|entry| (entry, Ok(None))),
                false,
            )
            .unwrap(),
        );
        second.remote_id = Some(
            verify_endpoints(
                &local_path(&second.local_path).unwrap(),
                None,
                second.endpoints.iter().map(|entry| (entry, Ok(None))),
                false,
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
        let a_base = ProjectState::memory().unwrap();
        let b_base = ProjectState::memory().unwrap();
        let preview = run(&first, None, |_| Ok(None), &a_base, RunMode::Preview).unwrap();
        assert!(a_base.baseline().unwrap().is_empty());
        assert!(!nas.join(".gogosync/HEAD").exists());
        assert_eq!(preview.uploaded, 1);
        assert!(!nas.join(file).exists());
        assert_eq!(sync(&first, &a_base).uploaded, 1);
        assert!(nas.join(".gogosync/HEAD").is_file());
        assert_eq!(sync(&second, &b_base).downloaded, 1);
        fs::write(b.join(file), b"v2").unwrap();
        assert_eq!(sync(&second, &b_base).uploaded, 1);
        assert_eq!(sync(&first, &a_base).downloaded, 1);
        assert_eq!(fs::read(a.join(file)).unwrap(), b"v2");
        let previous_head = fs::read(nas.join(".gogosync/HEAD")).unwrap();
        fs::write(nas.join(file), b"outside modification").unwrap();
        let current = scan_status(&first, &local, |_| Ok(None), &a_base).unwrap();
        assert_eq!(current.remote[file].size, Some(20));
        let reference = a_base.observation(&current).unwrap().unwrap();
        assert_eq!(reference.remote[file].size, Some(2));
        assert_eq!(fs::read(nas.join(".gogosync/HEAD")).unwrap(), previous_head);
        let preview = run(&first, None, |_| Ok(None), &a_base, RunMode::Verify).unwrap();
        assert_eq!(preview.downloaded, 1);
        assert_eq!(fs::read(nas.join(".gogosync/HEAD")).unwrap(), previous_head);
        assert_eq!(fs::read(a.join(file)).unwrap(), b"v2");
        let old_base = a_base.baseline().unwrap()[file].hash.clone();
        run(&first, None, |_| Ok(None), &a_base, RunMode::Repair).unwrap();
        assert_ne!(fs::read(nas.join(".gogosync/HEAD")).unwrap(), previous_head);
        assert_eq!(a_base.baseline().unwrap()[file].hash, old_base);
        let current = scan_status(&first, &local, |_| Ok(None), &a_base).unwrap();
        assert!(current.shared_change);
        assert_eq!(sync(&first, &a_base).downloaded, 1);
        assert_eq!(sync(&second, &b_base).downloaded, 1);

        fs::write(a.join(file), b"home").unwrap();
        fs::write(b.join(file), b"away").unwrap();
        assert_eq!(sync(&first, &a_base).uploaded, 1);
        let conflict = sync(&second, &b_base);
        assert_eq!(conflict.conflicts, 1);
        assert_eq!(fs::read(nas.join(file)).unwrap(), b"home");
        assert_eq!(fs::read(b.join(file)).unwrap(), b"away");

        fs::remove_file(a.join(file)).unwrap();
        assert_eq!(sync(&first, &a_base).skipped, 1);
        assert!(nas.join(file).is_file());

        fs::create_dir(nas.join(LOCK)).unwrap();
        let locked = run(&first, None, |_| Ok(None), &a_base, RunMode::Sync);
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
                false,
            )
            .unwrap(),
        );
        let mut alias = project.endpoints[0].clone();
        alias.id = Uuid::new_v4().to_string();
        alias.address = nas.join(".").display().to_string();
        alias.kind = RemoteKind::Local;
        project.endpoints.push(alias);
        let state = ProjectState::memory().unwrap();
        let preview = |project: &Project, chosen: Option<&str>| {
            run(project, chosen, |_| Ok(None), &state, RunMode::Preview)
        };
        assert_eq!(
            preview(&project, None).unwrap().endpoint,
            project.endpoints[0].address
        );
        assert_eq!(
            preview(&project, Some(&project.endpoints[1].id))
                .unwrap()
                .endpoint,
            project.endpoints[1].address
        );
        project.endpoints[0].address = sample.path().join("offline").display().to_string();
        let report = preview(&project, None).unwrap();
        assert_eq!(report.endpoint, project.endpoints[1].address);
        assert_eq!(report.protocol, "本地目录");
        assert!(report.fallback.is_some());
        assert!(preview(&project, Some(&project.endpoints[0].id)).is_err());
    }
}
