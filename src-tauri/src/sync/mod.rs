pub(crate) mod backup;
pub(crate) mod browser_drag;
pub(crate) mod browser_edit;
mod engine;
mod folder;
pub(crate) mod git_projects;
mod history;
mod index;
mod progress;
pub(crate) mod project_browser;
pub(crate) mod project_files;
pub(crate) mod project_icon;
mod rules;
mod state;
mod status;
pub(crate) mod tags;
mod trash;
mod webdav;
pub(crate) mod webdav_client;

use anyhow::{anyhow, bail, Context, Result};
use engine::{LocalMarker, Report, RunMode};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{async_runtime::RwLock, AppHandle, Emitter, Manager};
use uuid::Uuid;

const EVENT: &str = "sync-projects-changed";
const CREDENTIALS: &str = "com.firestaradmin.gogosync.webdav";

// Installation/restore/quit exits or mutates full config. Keep the exclusive lock through those phases.
pub(crate) static PROJECT_OPERATIONS: RwLock<()> = RwLock::const_new(());
// Conservative exclusion between file/git sync mutations and batch file toolbox execution.
// Read-only snapshots/lists only acquire PROJECT_OPERATIONS (read) so unrelated batch jobs never
// make list/snapshot endpoints falsely report "正在安装更新".
static WRITE_MUTATION_LOCK: RwLock<()> = RwLock::const_new(());

const FILE_SCHEDULER_MAX_CONCURRENCY: usize = 2;
const SCHEDULER_DEFERRED_COOLDOWN: Duration = Duration::from_secs(15);

pub(crate) struct BatchWriteGuard(
    #[allow(dead_code)] Box<dyn Send + Sync>,
    #[allow(dead_code)] Box<dyn Send + Sync>,
);

pub(crate) struct SyncOperationGuard(
    #[allow(dead_code)] Box<dyn Send + Sync>,
    #[allow(dead_code)] Box<dyn Send + Sync>,
);

/// 为写入磁盘的工具任务（图片批量输出、Base64 导出文件）登记退出/安装忙闲守卫并接入写互斥层。
pub(crate) fn try_acquire_tool_write_guard() -> std::result::Result<SyncOperationGuard, String> {
    let busy = PROJECT_OPERATIONS
        .try_read()
        .map_err(|_| "配置正在恢复或应用正在更新，请稍后重试".to_owned())?;
    let write = WRITE_MUTATION_LOCK
        .try_read()
        .map_err(|_| "批量文件工具正在执行，请稍后重试".to_owned())?;
    Ok(SyncOperationGuard(Box::new(busy), Box::new(write)))
}

pub(crate) fn try_acquire_batch_write_guard() -> std::result::Result<BatchWriteGuard, String> {
    let busy = PROJECT_OPERATIONS
        .try_read()
        .map_err(|_| "配置正在恢复或应用正在更新，请稍后重试".to_owned())?;
    let write = WRITE_MUTATION_LOCK
        .try_write()
        .map_err(|_| "同步、配置或另一项批量操作正在进行，请稍后重试".to_owned())?;
    Ok(BatchWriteGuard(Box::new(busy), Box::new(write)))
}

pub(crate) fn try_acquire_sync_operation() -> Option<SyncOperationGuard> {
    let busy = PROJECT_OPERATIONS.try_read().ok()?;
    let write = WRITE_MUTATION_LOCK.try_read().ok()?;
    Some(SyncOperationGuard(Box::new(busy), Box::new(write)))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DispatchOutcome {
    Completed,
    Deferred,
}

#[derive(Default)]
struct PoolState {
    in_flight: HashSet<String>,
    cooldowns: HashMap<String, std::time::Instant>,
}

/// 受限总并发、按项目 ID 去重且对因忙/锁冲突跳过任务实施冷却退避的后台调度执行池。
pub(crate) struct BoundedSchedulerPool {
    max_concurrency: usize,
    deferred_cooldown: Duration,
    state: std::sync::Arc<Mutex<PoolState>>,
    wake: Option<std::sync::mpsc::SyncSender<()>>,
}

impl BoundedSchedulerPool {
    pub(crate) fn new(
        max_concurrency: usize,
        wake: Option<std::sync::mpsc::SyncSender<()>>,
    ) -> Self {
        Self::with_cooldown(max_concurrency, SCHEDULER_DEFERRED_COOLDOWN, wake)
    }

    pub(crate) fn with_cooldown(
        max_concurrency: usize,
        deferred_cooldown: Duration,
        wake: Option<std::sync::mpsc::SyncSender<()>>,
    ) -> Self {
        Self {
            max_concurrency: max_concurrency.max(1),
            deferred_cooldown,
            state: std::sync::Arc::new(Mutex::new(PoolState::default())),
            wake,
        }
    }

    pub(crate) fn max_concurrency(&self) -> usize {
        self.max_concurrency
    }

    pub(crate) fn active_count(&self) -> usize {
        self.state
            .lock()
            .map(|guard| guard.in_flight.len())
            .unwrap_or_default()
    }

    pub(crate) fn try_dispatch(
        &self,
        thread_name: &str,
        id: String,
        work: impl FnOnce() -> DispatchOutcome + Send + 'static,
    ) -> std::io::Result<bool> {
        {
            let mut state = self
                .state
                .lock()
                .unwrap_or_else(|err| err.into_inner());
            let now = std::time::Instant::now();
            state.cooldowns.retain(|_, until| *until > now);
            if state.in_flight.len() >= self.max_concurrency
                || state.in_flight.contains(&id)
                || state.cooldowns.contains_key(&id)
            {
                return Ok(false);
            }
            state.in_flight.insert(id.clone());
        }

        struct Release {
            state: std::sync::Arc<Mutex<PoolState>>,
            id: String,
            max_concurrency: usize,
            deferred_cooldown: Duration,
            outcome: DispatchOutcome,
            wake: Option<std::sync::mpsc::SyncSender<()>>,
        }

        impl Drop for Release {
            fn drop(&mut self) {
                let should_wake = {
                    let mut state = self
                        .state
                        .lock()
                        .unwrap_or_else(|err| err.into_inner());
                    let was_full = state.in_flight.len() >= self.max_concurrency;
                    state.in_flight.remove(&self.id);
                    match self.outcome {
                        DispatchOutcome::Completed => true,
                        DispatchOutcome::Deferred => {
                            if !self.deferred_cooldown.is_zero() {
                                state.cooldowns.insert(
                                    self.id.clone(),
                                    std::time::Instant::now() + self.deferred_cooldown,
                                );
                            }
                            // 仅在满槽释放时唤醒一次，让排在后面的其他无关项目获得槽位；
                            // 当前被跳过 ID 已进入冷却窗口，绝不会触发紧循环重派发。
                            was_full
                        }
                    }
                };
                if should_wake {
                    if let Some(wake) = &self.wake {
                        let _ = wake.try_send(());
                    }
                }
            }
        }

        let release = Release {
            state: std::sync::Arc::clone(&self.state),
            id,
            max_concurrency: self.max_concurrency,
            deferred_cooldown: self.deferred_cooldown,
            outcome: DispatchOutcome::Deferred,
            wake: self.wake.clone(),
        };
        std::thread::Builder::new()
            .name(thread_name.into())
            .spawn(move || {
                let mut release = release;
                release.outcome = work();
            })?;
        Ok(true)
    }
}

/// 单轮受限派发：先预取全局同步写守卫（避免安装/恢复/批量工具持锁时起线程空转），
/// 再将未在途、未处于冷却期的到期任务派发进有界执行池。
pub(crate) fn dispatch_scheduled_items<T: Send + 'static>(
    pool: &BoundedSchedulerPool,
    thread_name: &str,
    items: Vec<(String, T)>,
    mut run_item: impl FnMut(String, T, SyncOperationGuard) -> Box<dyn FnOnce() -> DispatchOutcome + Send>,
) -> usize {
    let mut dispatched = 0usize;
    for (id, payload) in items {
        if pool.active_count() >= pool.max_concurrency() {
            break;
        }
        let Some(operation) = try_acquire_sync_operation() else {
            // 存在独占操作（安装/恢复/退出）或批量文件工具正在执行：
            // 立即终止本轮派发，等待下个 15 秒周期，不创建任何空转线程。
            break;
        };
        let work = run_item(id.clone(), payload, operation);
        match pool.try_dispatch(thread_name, id, move || work()) {
            Ok(true) => dispatched += 1,
            Ok(false) => {}
            Err(error) => {
                eprintln!("[scheduler] 无法启动定时任务：{error:#}");
                break;
            }
        }
    }
    dispatched
}

pub struct SyncStore {
    path: PathBuf,
    active: Mutex<HashMap<String, ActiveRun>>,
    file_checks: Mutex<HashMap<String, status::FileCheck>>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    id: String,
    name: String,
    local_path: String,
    #[serde(default)]
    endpoints: Vec<Endpoint>,
    remote_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    local_id: Option<Uuid>,
    interval_minutes: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auto_sync_enabled: Option<bool>,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default, skip_serializing_if = "project_icon::ProjectIcon::is_default")]
    icon: project_icon::ProjectIcon,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    icon_color: Option<String>,
    #[serde(
        default,
        alias = "autoRefreshStatus",
        deserialize_with = "refresh_mode"
    )]
    auto_refresh_mode: RefreshMode,
}

impl Project {
    fn automatic_sync_due(&self, last_attempt: Option<u64>, time: u64) -> bool {
        self.auto_sync_enabled != Some(false)
            && self.interval_minutes > 0
            && last_attempt.is_none_or(|attempt| {
                time.saturating_sub(attempt) >= u64::from(self.interval_minutes) * 60
            })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInput {
    id: Option<String>,
    name: String,
    local_path: String,
    endpoints: Vec<EndpointInput>,
    interval_minutes: u32,
    auto_sync_enabled: Option<bool>,
    tags: Option<Vec<String>>,
    icon: Option<project_icon::IconInput>,
    icon_color: Option<String>,
    #[serde(default)]
    import_existing: bool,
    auto_refresh_mode: Option<RefreshMode>,
    auto_refresh_status: Option<bool>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum RefreshMode {
    Off,
    #[default]
    #[serde(alias = "heavy")]
    Light,
}

impl From<bool> for RefreshMode {
    fn from(enabled: bool) -> Self {
        if enabled {
            Self::Light
        } else {
            Self::Off
        }
    }
}

fn refresh_mode<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<RefreshMode, D::Error> {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum StoredMode {
        Mode(RefreshMode),
        Legacy(bool),
    }

    Ok(match StoredMode::deserialize(deserializer)? {
        StoredMode::Mode(mode) => mode,
        StoredMode::Legacy(enabled) => enabled.into(),
    })
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum RemoteKind {
    Smb,
    WebDav,
    Local,
}

impl RemoteKind {
    fn name_prefix(self) -> &'static str {
        match self {
            Self::Smb => "smb",
            Self::WebDav => "webdav",
            Self::Local => "local",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Smb => "SMB",
            Self::WebDav => "WebDAV",
            Self::Local => "本地目录",
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq, Serialize)]
struct Endpoint {
    id: String,
    #[serde(default)]
    name: String,
    kind: RemoteKind,
    address: String,
    username: Option<String>,
}

#[derive(Deserialize)]
pub struct EndpointInput {
    id: Option<String>,
    #[serde(default)]
    name: String,
    kind: RemoteKind,
    address: String,
    username: String,
    password: Option<String>,
}

impl EndpointInput {
    fn prepare(&self, old: &[Endpoint]) -> Result<Endpoint> {
        let address = self.address.trim().to_owned();
        let user = self.username.trim();
        let username =
            (self.kind == RemoteKind::WebDav && !user.is_empty()).then(|| user.to_owned());
        match self.kind {
            RemoteKind::Smb if !Path::new(&address).is_absolute() => {
                bail!("SMB 路径需要使用共享 UNC 路径或已挂载的绝对路径");
            }
            RemoteKind::Local if !Path::new(&address).is_absolute() => {
                bail!("本地入口需要使用绝对目录路径");
            }
            RemoteKind::WebDav => {
                webdav::WebDav::parse_address(&address)?;
            }
            _ => (),
        }
        if self.password.is_some() && username.is_none() {
            bail!("WebDAV 密码需要同时填写用户名");
        }
        let previous = old.iter().find(|entry| {
            self.id.as_deref() == Some(entry.id.as_str())
                && entry.kind == self.kind
                && entry.address == address
                && entry.username == username
        });
        let id = previous
            .filter(|_| self.password.is_none())
            .map(|entry| entry.id.clone())
            .unwrap_or_else(|| Uuid::new_v4().to_string());
        Ok(Endpoint {
            id,
            name: if self.name.trim().is_empty() {
                previous.map(|entry| entry.name.clone()).unwrap_or_default()
            } else {
                self.name.trim().to_owned()
            },
            kind: self.kind,
            address,
            username,
        })
    }
}

fn fill_endpoint_names(endpoints: &mut [Endpoint]) {
    let mut used: HashSet<String> = endpoints
        .iter()
        .filter(|entry| !entry.name.is_empty())
        .map(|entry| entry.name.clone())
        .collect();
    for entry in endpoints.iter_mut().filter(|entry| entry.name.is_empty()) {
        let prefix = entry.kind.name_prefix();
        let name = std::iter::once(prefix.to_owned())
            .chain((1..).map(|n| format!("{prefix}{n}")))
            .find(|name| used.insert(name.clone()))
            .expect("available endpoint name");
        entry.name = name;
    }
}

fn parse_project(json: &str) -> Result<Project> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SavedProject {
        #[serde(flatten)]
        project: Project,
        #[serde(default)]
        smb_path: String,
        #[serde(default)]
        webdav_url: String,
        webdav_user: Option<String>,
    }
    let SavedProject {
        mut project,
        smb_path,
        webdav_url,
        webdav_user,
    } = serde_json::from_str(json)?;
    if project.endpoints.is_empty() {
        if !smb_path.is_empty() {
            project.endpoints.push(Endpoint {
                id: format!("{}.smb", project.id),
                name: String::new(),
                kind: RemoteKind::Smb,
                address: smb_path,
                username: None,
            });
        }
        if !webdav_url.is_empty() {
            // Legacy WebDAV credentials use the project ID as their key.
            project.endpoints.push(Endpoint {
                id: project.id.clone(),
                name: String::new(),
                kind: RemoteKind::WebDav,
                address: webdav_url,
                username: webdav_user,
            });
        }
    }
    fill_endpoint_names(&mut project.endpoints);
    Ok(project)
}

#[cfg(test)]
#[test]
fn legacy_endpoints_preserve_order_and_credential_key() {
    let id = Uuid::new_v4().to_string();
    let legacy = serde_json::json!({
        "id": id, "name": "legacy", "localPath": "local", "smbPath": "share",
        "webdavUrl": "https://example.test/nas/", "webdavUser": "alice", "intervalMinutes": 0
    });
    let migrated = parse_project(&legacy.to_string()).unwrap();
    assert_eq!(migrated.auto_refresh_mode, RefreshMode::Light);
    assert_eq!(migrated.endpoints[0].kind, RemoteKind::Smb);
    assert_eq!(migrated.endpoints[0].name, "smb");
    let dav = &migrated.endpoints[1];
    assert_eq!(dav.kind, RemoteKind::WebDav);
    assert_eq!(dav.name, "webdav");
    assert_eq!(dav.id, id);
    let mut input = EndpointInput {
        id: Some(id.clone()),
        name: String::new(),
        kind: dav.kind,
        address: dav.address.clone(),
        username: "alice".into(),
        password: None,
    };
    assert_eq!(input.prepare(&migrated.endpoints).unwrap(), *dav);
    input.address = "https://another.test/nas/".into();
    assert_ne!(input.prepare(&migrated.endpoints).unwrap().id, id);
    assert_eq!(
        parse_project(&serde_json::to_string(&migrated).unwrap())
            .unwrap()
            .endpoints,
        migrated.endpoints
    );
}

#[cfg(test)]
#[test]
fn project_refresh_mode_migrates_and_round_trips() {
    let mut config = serde_json::json!({
        "id": "test", "name": "test", "localPath": "local", "intervalMinutes": 0
    });
    for (enabled, mode) in [(true, RefreshMode::Light), (false, RefreshMode::Off)] {
        config["autoRefreshStatus"] = enabled.into();
        assert_eq!(
            parse_project(&config.to_string())
                .unwrap()
                .auto_refresh_mode,
            mode
        );
    }
    config.as_object_mut().unwrap().remove("autoRefreshStatus");
    config["autoRefreshMode"] = "heavy".into();
    let project = parse_project(&config.to_string()).unwrap();
    let saved = serde_json::to_value(project).unwrap();
    assert_eq!(saved["autoRefreshMode"], "light");
    assert!(saved.get("autoRefreshStatus").is_none());
    assert_eq!(
        parse_project(&saved.to_string()).unwrap().auto_refresh_mode,
        RefreshMode::Light
    );
}

#[cfg(test)]
#[test]
fn automatic_sync_switch_preserves_legacy_behavior_and_the_paused_interval() -> Result<()> {
    let mut config = serde_json::json!({
        "id": "test", "name": "test", "localPath": "local", "intervalMinutes": 0
    });
    assert!(!parse_project(&config.to_string())?.automatic_sync_due(None, 1000));
    config["intervalMinutes"] = 20.into();
    let legacy = parse_project(&config.to_string())?;
    assert!(legacy.automatic_sync_due(None, 1000));
    assert!(!legacy.automatic_sync_due(Some(0), 1199));
    assert!(legacy.automatic_sync_due(Some(0), 1200));

    config["autoSyncEnabled"] = false.into();
    let paused = parse_project(&config.to_string())?;
    assert!(!paused.automatic_sync_due(None, 1000));
    let mut saved = serde_json::to_value(paused)?;
    assert_eq!(saved["intervalMinutes"], 20);
    assert_eq!(saved["autoSyncEnabled"], false);
    saved["autoSyncEnabled"] = true.into();
    assert!(parse_project(&saved.to_string())?.automatic_sync_due(None, 1000));
    Ok(())
}

#[cfg(test)]
#[test]
fn unnamed_endpoints_receive_distinct_names_without_renaming_saved_entries() {
    let config = serde_json::json!({
        "id": "fixture", "name": "project", "localPath": "local", "intervalMinutes": 0,
        "endpoints": [
            {"id":"1","kind":"smb","address":"a"},
            {"id":"2","kind":"smb","address":"b","name":"smb1"},
            {"id":"3","kind":"webdav","address":"c"},
            {"id":"4","kind":"smb","address":"d"}
        ]
    });
    let project = parse_project(&config.to_string()).unwrap();
    let names = project
        .endpoints
        .iter()
        .map(|entry| entry.name.as_str())
        .collect::<Vec<_>>();
    assert_eq!(names, ["smb", "smb1", "webdav", "smb2"]);
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectCard {
    #[serde(flatten)]
    project: Project,
    pinned: bool,
    updated: u64,
    last_attempt: Option<u64>,
    last_report: Option<serde_json::Value>,
    last_error: Option<String>,
    running: bool,
    checking_status: bool,
    file_status: Option<status::Summary>,
}

enum ActiveRun {
    Status,
    Other,
    Sync(progress::RunControl),
}

struct RunGuard<'a> {
    store: &'a SyncStore,
    id: &'a str,
}

impl Drop for RunGuard<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.store.active.lock() {
            active.remove(self.id);
        }
    }
}

impl SyncStore {
    pub fn new(directory: &Path) -> Result<Self> {
        fs::create_dir_all(directory)?;
        let store = Self {
            path: directory.join("sync.sqlite3"),
            active: Mutex::new(HashMap::new()),
            file_checks: Mutex::new(HashMap::new()),
        };
        let mut db = store.connect()?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS projects (
                id TEXT PRIMARY KEY, config TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
                updated INTEGER NOT NULL, last_attempt INTEGER, last_report TEXT, last_error TEXT
             );
             CREATE TABLE IF NOT EXISTS baseline (
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                path TEXT NOT NULL, hash TEXT NOT NULL, tag TEXT,
                PRIMARY KEY(project_id, path)
             );
             CREATE TABLE IF NOT EXISTS sync_device (id INTEGER PRIMARY KEY CHECK(id=1), uuid TEXT NOT NULL);
             CREATE UNIQUE INDEX IF NOT EXISTS projects_local_id
                ON projects(json_extract(config, '$.localId'));",
        )?;
        history::initialize(&mut db)?;
        trash::initialize(&db)?;
        tags::initialize(&mut db)?;
        Ok(store)
    }

    fn connect(&self) -> Result<Connection> {
        let db = Connection::open(&self.path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.pragma_update(None, "foreign_keys", true)?;
        Ok(db)
    }

    fn claim<'a>(&'a self, id: &'a str) -> Result<RunGuard<'a>> {
        self.try_claim(id, false)?
            .context("项目正在执行，请稍后重试")
    }

    fn try_claim<'a>(&'a self, id: &'a str, checking_status: bool) -> Result<Option<RunGuard<'a>>> {
        self.try_claim_run(id, if checking_status { ActiveRun::Status } else { ActiveRun::Other })
    }

    fn try_claim_run<'a>(&'a self, id: &'a str, run: ActiveRun) -> Result<Option<RunGuard<'a>>> {
        let mut active = self.active.lock().map_err(|_| anyhow!("项目状态不可用"))?;
        let std::collections::hash_map::Entry::Vacant(entry) = active.entry(id.to_owned()) else {
            return Ok(None);
        };
        entry.insert(run);
        Ok(Some(RunGuard { store: self, id }))
    }

    fn clear_file_check(&self, id: &str) {
        if let Ok(mut checks) = self.file_checks.lock() {
            checks.remove(id);
        }
    }

    fn update_file_check(&self, id: &str, update: impl FnOnce(&mut status::FileCheck)) {
        if let Ok(mut checks) = self.file_checks.lock() {
            update(checks.entry(id.to_owned()).or_default());
        }
    }

    fn get(db: &Connection, id: &str) -> Result<Project> {
        let json: String = db
            .query_row("SELECT config FROM projects WHERE id = ?1", [id], |r| {
                r.get(0)
            })
            .optional()?
            .context("项目不存在")?;
        parse_project(&json)
    }

    fn cards(&self) -> Result<Vec<ProjectCard>> {
        // 先拷贝少量内存运行态并立刻释放互斥锁，再查 SQLite 与反序列化配置/报告。
        let active_snapshot: HashMap<String, bool> = {
            let active = self.active.lock().map_err(|_| anyhow!("项目状态不可用"))?;
            active
                .iter()
                .map(|(id, run)| (id.clone(), matches!(run, ActiveRun::Status)))
                .collect()
        };
        let checks_snapshot: HashMap<String, status::Summary> = {
            let checks = self
                .file_checks
                .lock()
                .map_err(|_| anyhow!("项目状态不可用"))?;
            checks
                .iter()
                .filter_map(|(id, check)| check.summary.clone().map(|summary| (id.clone(), summary)))
                .collect()
        };
        let db = self.connect()?;
        let mut statement = db.prepare(
            "SELECT config, pinned, last_attempt, last_report, last_error,
             MAX(updated, COALESCE(last_attempt, 0)) FROM projects
             ORDER BY pinned DESC, MAX(updated, COALESCE(last_attempt, 0)) DESC, rowid DESC",
        )?;
        let mut rows = statement.query([])?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            let project = parse_project(&row.get::<_, String>(0)?)?;
            let last_report = row
                .get::<_, Option<String>>(3)?
                .map(|json| serde_json::from_str(&json))
                .transpose()?;
            let checking_status = active_snapshot.get(&project.id).copied();
            result.push(ProjectCard {
                running: checking_status.is_some(),
                checking_status: checking_status.unwrap_or(false),
                file_status: checks_snapshot.get(&project.id).cloned(),
                project,
                pinned: row.get(1)?,
                updated: row.get(5)?,
                last_attempt: row.get(2)?,
                last_report,
                last_error: row.get(4)?,
            });
        }
        Ok(result)
    }

    fn due_schedule_ids(&self, current_time: u64) -> Result<Vec<String>> {
        // 轻量调度查询：仅拷贝运行中 ID 并释放锁，再查 id/间隔/开关/上次执行时间，绝不解析完整 last_report。
        let running_ids: HashSet<String> = {
            let active = self.active.lock().map_err(|_| anyhow!("项目状态不可用"))?;
            active.keys().cloned().collect()
        };
        let db = self.connect()?;
        let mut statement = db.prepare(
            "SELECT id,
                    COALESCE(json_extract(config, '$.intervalMinutes'), 0),
                    json_extract(config, '$.autoSyncEnabled'),
                    last_attempt
             FROM projects
             ORDER BY pinned DESC, MAX(updated, COALESCE(last_attempt, 0)) DESC, rowid DESC",
        )?;
        let mut rows = statement.query([])?;
        let mut due_ids = Vec::new();
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            if running_ids.contains(&id) {
                continue;
            }
            let interval_minutes: u32 = row.get(1)?;
            let auto_sync_enabled: Option<bool> = row.get(2)?;
            let last_attempt: Option<u64> = row.get(3)?;
            if auto_sync_enabled != Some(false)
                && interval_minutes > 0
                && last_attempt.is_none_or(|attempt| {
                    current_time.saturating_sub(attempt) >= u64::from(interval_minutes) * 60
                })
            {
                due_ids.push(id);
            }
        }
        Ok(due_ids)
    }
}

fn credential(id: &str) -> Result<keyring::Entry> {
    Ok(keyring::Entry::new(CREDENTIALS, id).context("无法打开系统凭据存储")?)
}

fn stored_password(id: &str) -> Result<Option<String>> {
    match credential(id)?.get_password() {
        Ok(password) => Ok(Some(password)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error).context("无法读取系统凭据"),
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn notify(app: &AppHandle) {
    let _ = app.emit(EVENT, ());
}

fn input_project(input: &ProjectInput, old: Option<&Project>, id: String) -> Result<Project> {
    let name = input.name.trim().to_owned();
    if name.is_empty() || name.chars().count() > 100 {
        bail!("请输入 1 到 100 个字符的项目名称");
    }
    if input.interval_minutes > 1440
        || (input.auto_sync_enabled == Some(true) && input.interval_minutes == 0)
    {
        bail!("自动间隔需在 1 到 1440 分钟之间");
    }
    if input.endpoints.is_empty() {
        bail!("请添加至少一个远端路径");
    }
    let previous = old
        .map(|project| project.endpoints.as_slice())
        .unwrap_or_default();
    let mut submitted_ids = HashSet::new();
    let mut endpoints = input
        .endpoints
        .iter()
        .enumerate()
        .map(|(index, input)| {
            if input
                .id
                .as_ref()
                .is_some_and(|id| !submitted_ids.insert(id))
            {
                bail!("列表中有重复的远端入口 ID");
            }
            input
                .prepare(previous)
                .with_context(|| format!("第 {} 条远端路径", index + 1))
        })
        .collect::<Result<Vec<_>>>()?;
    fill_endpoint_names(&mut endpoints);
    let mut names = HashSet::new();
    if endpoints.iter().any(|entry| !names.insert(&entry.name)) {
        bail!("远端路径名称不能重复");
    }
    let mut tags = Vec::new();
    let mut tag_keys = HashSet::new();
    if let Some(values) = &input.tags {
        for tag in values
            .iter()
            .map(|tag| tag.trim())
            .filter(|tag| !tag.is_empty())
        {
            tags::validate(tag)?;
            if tag_keys.insert(tag.to_lowercase()) {
                tags.push(tag.to_owned());
            }
        }
        if tags.len() > 20 {
            bail!("每个项目最多支持 20 个标签");
        }
    } else if let Some(previous) = old {
        tags.clone_from(&previous.tags);
    }
    Ok(Project {
        id,
        name,
        local_path: input.local_path.trim().to_owned(),
        endpoints,
        remote_id: old.and_then(|project| project.remote_id),
        local_id: old.and_then(|project| project.local_id),
        interval_minutes: input.interval_minutes,
        auto_sync_enabled: input.auto_sync_enabled,
        tags,
        icon: old.map(|project| project.icon.clone()).unwrap_or_default(),
        icon_color: old.and_then(|project| project.icon_color.clone()),
        auto_refresh_mode: input
            .auto_refresh_mode
            .or_else(|| input.auto_refresh_status.map(RefreshMode::from))
            .or_else(|| old.map(|project| project.auto_refresh_mode))
            .unwrap_or_default(),
    })
}

fn endpoint_password(endpoint: &Endpoint) -> Result<Option<String>> {
    if endpoint.username.is_some() {
        stored_password(&endpoint.id)
    } else {
        Ok(None)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveProjectResult {
    id: String,
    icon_cleanup_warning: Option<String>,
}

fn save(app: &AppHandle, mut input: ProjectInput) -> Result<SaveProjectResult> {
    let store = app.state::<SyncStore>();
    let id = input
        .id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let guard = store.claim(&id)?;
    let mut db = store.connect()?;
    let old = input
        .id
        .as_deref()
        .map(|id| SyncStore::get(&db, id))
        .transpose()?;
    let mut project = input_project(&input, old.as_ref(), id.clone())?;
    let image = if let Some(choice) = input.icon.take() {
        let (icon, image) = choice.prepare()?;
        project.icon_color = if matches!(icon, project_icon::ProjectIcon::Remix(_)) {
            input
                .icon_color
                .as_deref()
                .map(project_icon::normalize_color)
                .transpose()?
        } else {
            None
        };
        project.icon = icon;
        image
    } else {
        None
    };
    let local = engine::local_path(&project.local_path)?;
    let marker = LocalMarker::read(&local)?;
    let local_changed = old
        .as_ref()
        .is_some_and(|p| p.local_path != project.local_path);
    let mut retain_baseline = !local_changed && old.as_ref().is_some_and(|p| p.local_id.is_none());
    if let Some(marker) = &marker {
        if let Some(old) = &old {
            if Some(marker.remote_id) != old.remote_id {
                bail!("本地目录对应不同的 NAS 项目");
            }
            retain_baseline = marker.local_id == binding_id(old)?;
        }
        if retain_baseline && local_changed {
            let old = old.as_ref().context("缺少旧项目配置")?;
            match fs::canonicalize(&old.local_path) {
                Ok(previous) if previous != local.0 => {
                    bail!("原目录仍可访问。请确认已移动原目录，再关联新路径")
                }
                Ok(_) => (),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(error) => return Err(error).context("无法确认原目录已移动"),
            }
        }
        let owner: Option<String> = db
            .query_row(
                "SELECT id FROM projects WHERE json_extract(config, '$.localId')=?1",
                [marker.local_id.to_string()],
                |row| row.get(0),
            )
            .optional()?;
        if owner.is_some_and(|owner| owner != id) {
            bail!("此目录已在本机登记，请通过已有项目卡片编辑本地目录");
        }
        project.remote_id = Some(marker.remote_id);
    }
    let previous = old
        .as_ref()
        .map(|p| p.endpoints.as_slice())
        .unwrap_or_default();
    let candidates = project
        .endpoints
        .iter()
        .zip(&input.endpoints)
        .filter(|(entry, _)| {
            project.remote_id.is_none()
                || (local_changed && !retain_baseline)
                || !previous.iter().any(|old| old.id == entry.id)
        })
        .map(|(entry, input)| {
            (
                entry,
                match &input.password {
                    Some(password) => Ok(Some(password.clone())),
                    None if previous.iter().any(|old| old.id == entry.id) => {
                        endpoint_password(entry)
                    }
                    None => Ok(None),
                },
            )
        });
    let verified =
        engine::verify_endpoints(&local, project.remote_id, candidates, input.import_existing)?;
    project.remote_id = Some(verified);
    let binding = LocalMarker {
        local_id: match marker {
            Some(marker) => marker.local_id,
            None if retain_baseline => binding_id(&project)?,
            None => Uuid::new_v4(),
        },
        remote_id: verified,
    };
    project.local_id = Some(binding.local_id);
    if let Some(bytes) = image {
        project_icon::publish(&project, &local, &bytes, |endpoint| {
            let submitted = project
                .endpoints
                .iter()
                .zip(&input.endpoints)
                .find(|(entry, _)| entry.id == endpoint.id)
                .and_then(|(_, input)| input.password.clone());
            if submitted.is_some() {
                Ok(submitted)
            } else {
                endpoint_password(endpoint)
            }
        })
        .context("无法保存并上传项目图标")?;
    } else if local_changed {
        project_icon::restore(&project, &local, &local, endpoint_password)
            .context("无法恢复项目图标")?;
    }
    let tx = db.transaction()?;
    tags::register(&tx, &project.tags)?;
    tx.execute(
        "INSERT INTO projects(id, config, updated) VALUES(?1, ?2, ?3)
         ON CONFLICT(id) DO UPDATE SET config=excluded.config, updated=excluded.updated",
        params![id, serde_json::to_string(&project)?, now()],
    )?;
    if old.is_some() && !retain_baseline {
        tx.execute("DELETE FROM baseline WHERE project_id = ?1", [&id])?;
        tx.execute(
            "UPDATE projects SET last_attempt=NULL, last_report=NULL, last_error=NULL WHERE id=?1",
            [&id],
        )?;
    }
    let mut written = Vec::new();
    let persist = (|| -> Result<()> {
        for (entry, input) in project.endpoints.iter().zip(&input.endpoints) {
            if let Some(password) = &input.password {
                set_password(&entry.id, Some(password))?;
                written.push(&entry.id);
            }
        }
        binding.ensure(&local)?;
        Ok(tx.commit()?)
    })();
    if let Err(error) = persist {
        for id in written {
            let _ = set_password(id, None);
        }
        return Err(error);
    }
    let icon_cleanup_warning = old.as_ref().and_then(|previous| {
        project_icon::cleanup_previous(&db, previous, &project, &local, endpoint_password)
    });
    for entry in previous.iter().filter(|entry| {
        entry.username.is_some() && !project.endpoints.iter().any(|saved| saved.id == entry.id)
    }) {
        let _ = set_password(&entry.id, None);
    }
    store.clear_file_check(&id);
    drop(guard);
    Ok(SaveProjectResult {
        id,
        icon_cleanup_warning,
    })
}

fn set_password(id: &str, password: Option<&str>) -> Result<()> {
    let entry = credential(id)?;
    let result = match password {
        Some(secret) => entry.set_password(secret),
        None => match entry.delete_credential() {
            Err(keyring::Error::NoEntry) => Ok(()),
            result => result,
        },
    };
    Ok(result.context("无法更新系统凭据")?)
}

fn binding_id(project: &Project) -> Result<Uuid> {
    match project.local_id {
        Some(id) => Ok(id),
        None => Ok(Uuid::parse_str(&project.id).context("本机项目 ID 无效")?),
    }
}

#[derive(Debug)]
struct LocalDirectoryMissing;

impl std::fmt::Display for LocalDirectoryMissing {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("找不到本地项目目录")
    }
}

impl std::error::Error for LocalDirectoryMissing {}

fn project_marker(project: &Project) -> Result<LocalMarker> {
    Ok(LocalMarker {
        local_id: binding_id(project)?,
        remote_id: project.remote_id.context("未获取到 NAS 项目标识")?,
    })
}

fn verified_local(project: &Project) -> Result<(folder::Folder, LocalMarker)> {
    let local = engine::local_path(&project.local_path).map_err(|error| {
        if error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        {
            LocalDirectoryMissing.into()
        } else {
            error
        }
    })?;
    let binding = project_marker(project)?;
    match LocalMarker::read(&local)? {
        Some(marker) if marker == binding => (),
        None if project.local_id.is_none() => (),
        _ => bail!("本地项目标识缺失或不同，请在项目卡片核对并保存本地目录"),
    }
    Ok((local, binding))
}

fn operation_progress<T>(
    app: &AppHandle,
    id: &str,
    phase: &'static str,
    control: Option<progress::RunControl>,
    operation: impl FnOnce(&mut progress::Progress) -> T,
) -> T {
    let mut progress = progress::Progress::start(id, phase, control, {
        let app = app.clone();
        move |update| { let _ = app.emit("sync-file-progress", update); }
    });
    let result = operation(&mut progress);
    progress.finish();
    result
}

fn sync_scheduled(app: &AppHandle, id: &str) -> DispatchOutcome {
    match sync_inner(app, id, RunMode::Sync, None, true, None) {
        Ok(Some(_)) => DispatchOutcome::Completed,
        Ok(None) | Err(_) => DispatchOutcome::Deferred,
    }
}

fn sync(
    app: &AppHandle,
    id: &str,
    mode: RunMode,
    endpoint_id: Option<&str>,
    scheduled: bool,
    run_id: Option<Uuid>,
) -> Result<Report> {
    Ok(sync_inner(app, id, mode, endpoint_id, scheduled, run_id)?.unwrap_or_default())
}

fn sync_inner(
    app: &AppHandle,
    id: &str,
    mode: RunMode,
    endpoint_id: Option<&str>,
    scheduled: bool,
    run_id: Option<Uuid>,
) -> Result<Option<Report>> {
    let store = app.state::<SyncStore>();
    let control = mode.transfers().then(|| progress::RunControl::new(run_id));
    let Some(guard) =
        store.try_claim_run(id, control.clone().map_or(ActiveRun::Other, ActiveRun::Sync))?
    else {
        if scheduled {
            return Ok(None);
        }
        bail!("项目正在执行，请稍后重试");
    };
    let mut db = store.connect()?;
    let mut project = SyncStore::get(&db, id)?;
    let attempt = now();
    if scheduled {
        let last_attempt = db.query_row(
            "SELECT last_attempt FROM projects WHERE id=?1",
            [id],
            |row| row.get(0),
        )?;
        if !project.automatic_sync_due(last_attempt, attempt) {
            return Ok(None);
        }
    }
    let preview = !mode.transfers();
    if !preview {
        db.execute(
            "UPDATE projects SET last_attempt=?2 WHERE id=?1",
            params![id, attempt],
        )?;
        notify(app);
    }
    let mut result = operation_progress(app, id, "checking", control, |progress| {
        let (local, binding) = verified_local(&project)?;
        if !preview && project.local_id.is_none() {
            binding.ensure(&local)?;
            project.local_id = Some(binding.local_id);
            db.execute(
                "UPDATE projects SET config=?2 WHERE id=?1",
                params![id, serde_json::to_string(&project)?],
            )?;
        }
        let state = state::ProjectState::open(&local, &binding, &db, id)?;
        engine::run_with_progress(
            &project,
            endpoint_id,
            endpoint_password,
            &state,
            mode,
            Some(progress),
        )
    });
    if result.as_ref().is_err_and(|error| error.is::<progress::Stopped>()) {
        result = Ok(Report { cancelled: true, ..Report::default() });
    }
    if preview {
        store.update_file_check(id, |check| match &mut result {
            Ok(report) => check.verified(report, now()),
            Err(error) => check.failed(now(), false, error),
        });
        drop(guard);
        notify(app);
    } else {
        store.update_file_check(id, |check| match &result {
            Err(error) if error.is::<LocalDirectoryMissing>() || error.is::<engine::RemoteDirectoryMissing>() => {
                check.failed(now(), false, error)
            }
            _ => check.synced(result.as_ref().ok(), now()),
        });
        let update = match &result {
            Ok(report) => history::record(
                &mut db,
                id,
                attempt,
                Some(&serde_json::to_string(report)?),
                None,
            ),
            Err(error) => history::record(&mut db, id, attempt, None, Some(&format!("{error:#}"))),
        };
        drop(guard);
        notify(app);
        if scheduled {
            let report = result
                .as_ref()
                .ok()
                .filter(|_| update.is_ok())
                .map(|report| {
                    serde_json::json!({
                        "cancelled": report.cancelled,
                        "uploaded": report.uploaded,
                        "downloaded": report.downloaded,
                        "moved": report.moved,
                        "conflicts": report.conflicts,
                        "skipped": report.skipped,
                    })
                });
            let _ = app.emit(
                "scheduled-sync-finished",
                serde_json::json!({
                    "name": project.name,
                    "report": report,
                    "failed": report.is_none(),
                }),
            );
        }
        update?;
    }
    result.map(Some)
}

fn scan_project_status(
    app: &AppHandle,
    store: &SyncStore,
    db: &Connection,
    project: &Project,
    guard: RunGuard<'_>,
) -> Result<()> {
    let id = &project.id;
    notify(app);
    let result = operation_progress(app, id, "scanning", None, |_| {
        let (local, binding) = verified_local(project)?;
        let state = state::ProjectState::open(&local, &binding, db, id)?;
        let snapshot = engine::scan_status(project, &local, endpoint_password, &state)?;
        let reference = state.observation(&snapshot)?;
        store.update_file_check(id, |check| check.scanned_from(snapshot, reference, now()));
        Ok(())
    });
    if let Err(error) = &result {
        store.update_file_check(id, |check| check.failed(now(), true, error));
    }
    drop(guard);
    notify(app);
    result
}

#[tauri::command]
pub async fn refresh_sync_project_status(app: AppHandle, id: String) -> Result<(), String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let guard = store
            .try_claim(&id, true)?
            .context("项目正在执行，请稍后重试")?;
        let db = store.connect()?;
        let project = SyncStore::get(&db, &id)?;
        scan_project_status(&app, &store, &db, &project, guard)
    })
    .await
}

#[tauri::command]
pub async fn poll_sync_statuses(app: AppHandle) -> Result<(), String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let db = store.connect()?;
        let ids = db
            .prepare("SELECT id FROM projects ORDER BY pinned DESC, updated DESC")?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for id in ids {
            let Some(guard) = store.try_claim(&id, true)? else {
                continue;
            };
            let Ok(project) = SyncStore::get(&db, &id) else {
                continue;
            };
            if project.auto_refresh_mode == RefreshMode::Off {
                continue;
            }
            let _ = scan_project_status(&app, &store, &db, &project, guard);
        }
        Ok(())
    })
    .await
}

pub fn start_scheduler(app: AppHandle) -> Result<()> {
    trash::start(app.clone())?;
    std::thread::Builder::new()
        .name("gogosync-scheduler".into())
        .spawn(move || {
            let (wake_tx, wake_rx) = std::sync::mpsc::sync_channel::<()>(1);
            let pool = BoundedSchedulerPool::new(FILE_SCHEDULER_MAX_CONCURRENCY, Some(wake_tx));
            loop {
                let _ = wake_rx.recv_timeout(Duration::from_secs(15));
                if pool.active_count() >= FILE_SCHEDULER_MAX_CONCURRENCY {
                    continue;
                }
                let store = app.state::<SyncStore>();
                let Ok(due_ids) = store.due_schedule_ids(now()) else {
                    continue;
                };
                let items: Vec<(String, ())> = due_ids.into_iter().map(|id| (id, ())).collect();
                dispatch_scheduled_items(&pool, "gogosync-file-sync", items, |worker_id, (), op| {
                    let app_clone = app.clone();
                    Box::new(move || {
                        let _operation = op;
                        sync_scheduled(&app_clone, &worker_id)
                    })
                });
            }
        })?;
    Ok(())
}

async fn background_read<T: Send + 'static>(
    task: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T, String> {
    let operation = PROJECT_OPERATIONS.try_read().map_err(|_| "正在安装更新")?;
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = operation;
        task()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))
}

async fn background<T: Send + 'static>(
    task: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T, String> {
    let operation = PROJECT_OPERATIONS.try_read().map_err(|_| "正在安装更新")?;
    let write_guard = WRITE_MUTATION_LOCK
        .try_read()
        .map_err(|_| "批量文件工具正在执行，请稍后重试")?;
    tauri::async_runtime::spawn_blocking(move || {
        let _operation = operation;
        let _write_guard = write_guard;
        task()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("{e:#}"))
}

#[cfg(test)]
pub(crate) static GLOBAL_LOCK_TEST_MUTEX: Mutex<()> = Mutex::new(());

#[test]
fn installation_excludes_background_project_operations() {
    let _serial = GLOBAL_LOCK_TEST_MUTEX
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    let (started, running) = std::sync::mpsc::channel();
    let (finish, wait) = std::sync::mpsc::channel();
    let operation = tauri::async_runtime::spawn(background(move || {
        started.send(())?;
        wait.recv()?;
        Ok(())
    }));
    running.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(PROJECT_OPERATIONS.try_write().is_err());
    finish.send(()).unwrap();
    tauri::async_runtime::block_on(operation).unwrap().unwrap();

    let _installation = PROJECT_OPERATIONS.try_write().unwrap();
    let result = tauri::async_runtime::block_on(background(|| Ok(())));
    assert_eq!(result.unwrap_err(), "正在安装更新");
}

#[test]
fn batch_toolbox_lock_allows_read_snapshots_and_busy_guard_blocks_exclusive() {
    let _serial = GLOBAL_LOCK_TEST_MUTEX
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    // 1. 批量文件工具持写互斥锁期间：只读列表/快照（background_read）不受影响，不再误报「正在安装更新」；
    //    写操作（background）收到准确的批量工具占用提示，且退出/安装独占锁被阻塞。
    let batch_guard = try_acquire_batch_write_guard().expect("acquire batch write guard");
    assert!(PROJECT_OPERATIONS.try_write().is_err());
    assert_eq!(
        tauri::async_runtime::block_on(background_read(|| Ok(42))),
        Ok(42)
    );
    assert_eq!(
        tauri::async_runtime::block_on(background(|| Ok(()))).unwrap_err(),
        "批量文件工具正在执行，请稍后重试"
    );
    assert!(try_acquire_sync_operation().is_none());
    drop(batch_guard);

    // 2. 图片输出 / 文件校验写入任务登记忙闲守卫与写互斥层期间：
    //    退出/安装独占锁及工具箱批量写锁均被阻塞，只读快照仍可放行。
    let tool_write_guard = try_acquire_tool_write_guard().expect("tool write guard");
    assert!(PROJECT_OPERATIONS.try_write().is_err());
    assert!(try_acquire_batch_write_guard().is_err());
    assert_eq!(
        tauri::async_runtime::block_on(background_read(|| Ok(7))),
        Ok(7)
    );
    drop(tool_write_guard);
    assert!(PROJECT_OPERATIONS.try_write().is_ok());
}

#[test]
fn bounded_scheduler_pool_enforces_concurrency_cap_and_deduplicates_projects() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc,
    };

    let (wake_tx, wake_rx) = mpsc::sync_channel(4);
    let pool = BoundedSchedulerPool::new(2, Some(wake_tx));
    let (started_tx, started_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let release_rx = Arc::new(Mutex::new(release_rx));
    let running_now = Arc::new(AtomicUsize::new(0));
    let max_seen = Arc::new(AtomicUsize::new(0));

    let spawn_blocking_job = |id: &str| {
        let started_tx = started_tx.clone();
        let release_rx = Arc::clone(&release_rx);
        let running_now = Arc::clone(&running_now);
        let max_seen = Arc::clone(&max_seen);
        pool.try_dispatch("test-sched", id.to_owned(), move || {
            let current = running_now.fetch_add(1, Ordering::SeqCst) + 1;
            max_seen.fetch_max(current, Ordering::SeqCst);
            let _ = started_tx.send(());
            let _ = release_rx.lock().unwrap().recv();
            running_now.fetch_sub(1, Ordering::SeqCst);
            DispatchOutcome::Completed
        })
        .unwrap()
    };

    assert!(spawn_blocking_job("proj-a"));
    // 同一项目按 ID 去重
    assert!(!spawn_blocking_job("proj-a"));
    assert!(spawn_blocking_job("proj-b"));
    // 达到并发上限（2）后拒绝第 3 个项目
    assert!(!spawn_blocking_job("proj-c"));

    started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert_eq!(pool.active_count(), 2);
    assert_eq!(max_seen.load(Ordering::SeqCst), 2);

    // 释放一个任务后应触发唤醒并允许调度第 3 个项目
    release_tx.send(()).unwrap();
    wake_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(spawn_blocking_job("proj-c"));
    started_rx.recv_timeout(Duration::from_secs(5)).unwrap();

    release_tx.send(()).unwrap();
    release_tx.send(()).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while pool.active_count() > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(pool.active_count(), 0);
    assert!(max_seen.load(Ordering::SeqCst) <= 2);
}

#[test]
fn scheduler_does_not_spin_under_batch_lock_and_cools_down_deferred_worktrees() -> Result<()> {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc, Arc,
    };

    let _serial = GLOBAL_LOCK_TEST_MUTEX
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    let temp = tempfile::tempdir()?;
    let store = Arc::new(SyncStore::new(temp.path())?);

    // 1. 长时间持有批处理锁期间：dispatch_scheduled_items 立即中止，0 线程派发、0 唤醒
    let (wake_tx, wake_rx) = mpsc::sync_channel(4);
    let pool = BoundedSchedulerPool::with_cooldown(2, Duration::from_secs(5), Some(wake_tx));
    let batch_guard = try_acquire_batch_write_guard().expect("batch lock");
    let spawned = Arc::new(AtomicUsize::new(0));
    let dispatched = dispatch_scheduled_items(
        &pool,
        "test-batch-busy",
        vec![("p1".into(), ()), ("p2".into(), ())],
        |_, (), _op| {
            let spawned = Arc::clone(&spawned);
            Box::new(move || {
                spawned.fetch_add(1, Ordering::SeqCst);
                DispatchOutcome::Completed
            })
        },
    );
    assert_eq!(dispatched, 0);
    assert_eq!(spawned.load(Ordering::SeqCst), 0);
    assert!(wake_rx.try_recv().is_err());
    drop(batch_guard);

    // 2. worktree-a 占住共享 common-dir 锁并在槽位 1 运行，关联 worktree-b1/b2 与无关仓库 c 均到期：
    //    b1/b2 各自只尝试一次后进入冷却（不紧循环重派发），无关仓库 c 顺利取得槽位完成。
    let (a_started_tx, a_started_rx) = mpsc::channel();
    let (a_release_tx, a_release_rx) = mpsc::channel();
    let (c_done_tx, c_done_rx) = mpsc::channel();
    let attempts: Arc<Mutex<HashMap<String, usize>>> = Arc::new(Mutex::new(HashMap::new()));

    let store_a = Arc::clone(&store);
    assert!(pool
        .try_dispatch("test-wt-a", "worktree-a".into(), move || {
            let _common = store_a.claim("git-common:shared").expect("claim shared");
            let _ = a_started_tx.send(());
            let _ = a_release_rx.recv();
            DispatchOutcome::Completed
        })
        .unwrap());
    a_started_rx.recv_timeout(Duration::from_secs(5)).unwrap();

    let mut c_completed = false;
    for _round in 0..6 {
        if c_done_rx.try_recv().is_ok() {
            c_completed = true;
        }
        let mut queue = vec![
            ("worktree-b1".to_owned(), "git-common:shared"),
            ("worktree-b2".to_owned(), "git-common:shared"),
        ];
        if !c_completed {
            queue.push(("unrelated-c".to_owned(), "git-common:other"));
        }
        let n = dispatch_scheduled_items(&pool, "test-wt-due", queue, |id, common_key, op| {
            let store = Arc::clone(&store);
            let attempts = Arc::clone(&attempts);
            let c_done_tx = c_done_tx.clone();
            Box::new(move || {
                let _op = op;
                *attempts.lock().unwrap().entry(id.clone()).or_insert(0) += 1;
                let Ok(Some(_guard)) = store.try_claim(common_key, false) else {
                    return DispatchOutcome::Deferred;
                };
                if id == "unrelated-c" {
                    let _ = c_done_tx.send(());
                }
                DispatchOutcome::Completed
            })
        });
        if n == 0 {
            if wake_rx.recv_timeout(Duration::from_millis(60)).is_err() {
                break;
            }
        } else {
            let _ = wake_rx.recv_timeout(Duration::from_secs(2));
        }
    }

    if !c_completed {
        c_done_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    }
    // 冷却窗口内再触发额外调度轮次，b1/b2 绝不被重复派发
    let extra = dispatch_scheduled_items(
        &pool,
        "test-wt-extra",
        vec![
            ("worktree-b1".into(), ()),
            ("worktree-b2".into(), ()),
        ],
        |_, (), _op| Box::new(|| DispatchOutcome::Deferred),
    );
    assert_eq!(extra, 0);

    let counts = attempts.lock().unwrap();
    assert_eq!(counts.get("worktree-b1").copied(), Some(1));
    assert_eq!(counts.get("worktree-b2").copied(), Some(1));
    assert_eq!(counts.get("unrelated-c").copied(), Some(1));
    drop(counts);

    a_release_tx.send(()).unwrap();
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    while pool.active_count() > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(pool.active_count(), 0);
    Ok(())
}

#[test]
fn lightweight_file_schedule_query_ignores_last_report_and_skips_running() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = SyncStore::new(dir.path())?;
    let db = store.connect()?;

    // 插入 4 个项目：到期且含不可解析 last_report、已暂停、未到期、运行中
    for (id, interval, enabled, last_attempt, bad_report) in [
        ("due-ok", 10, Some(true), Some(1000i64), Some("{corrupted-last-report")),
        ("paused", 10, Some(false), Some(1000i64), None),
        ("not-due", 10, Some(true), Some(1500i64), None),
        ("running", 10, Some(true), Some(1000i64), None),
    ] {
        let cfg = serde_json::json!({
            "id": id,
            "name": id,
            "localPath": dir.path(),
            "intervalMinutes": interval,
            "autoSyncEnabled": enabled,
        });
        db.execute(
            "INSERT INTO projects(id, config, updated, last_attempt, last_report) VALUES(?1, ?2, 1, ?3, ?4)",
            params![id, cfg.to_string(), last_attempt, bad_report],
        )?;
    }
    let _running_guard = store.claim("running")?;

    // 当前时间 1700：1000 + 600 <= 1700 到期，1500 + 600 > 1700 未到期
    let due_ids = store.due_schedule_ids(1700)?;
    assert_eq!(due_ids, vec!["due-ok".to_string()]);
    Ok(())
}

#[tauri::command]
pub async fn list_sync_projects(app: AppHandle) -> Result<Vec<ProjectCard>, String> {
    background_read(move || app.state::<SyncStore>().cards()).await
}

#[tauri::command]
pub async fn test_sync_endpoint(
    app: AppHandle,
    project_id: Option<String>,
    local_path: String,
    input: EndpointInput,
    import_existing: Option<bool>,
) -> Result<String, String> {
    background_read(move || {
        let db = app.state::<SyncStore>().connect()?;
        let project = project_id
            .as_deref()
            .map(|id| SyncStore::get(&db, id))
            .transpose()?;
        let previous = project
            .as_ref()
            .map(|p| p.endpoints.as_slice())
            .unwrap_or_default();
        let entry = input.prepare(previous)?;
        let local = (!local_path.trim().is_empty())
            .then(|| engine::local_path(local_path.trim()))
            .transpose()?;
        let password = match input.password {
            Some(password) => Some(password),
            None if previous.iter().any(|old| old.id == entry.id) => endpoint_password(&entry)?,
            None => None,
        };
        let expected = project.and_then(|p| p.remote_id);
        Ok(engine::test_endpoint(
            &entry,
            local.as_ref(),
            password,
            expected,
            import_existing.unwrap_or_default(),
        )?
        .to_owned())
    })
    .await
}

fn replace_endpoint_address(
    store: &SyncStore,
    id: &str,
    endpoint_id: &str,
    previous_address: &str,
    address: &str,
) -> Result<()> {
    let _guard = store.claim(id)?;
    let db = store.connect()?;
    let mut project = SyncStore::get(&db, id)?;
    let expected = project.remote_id.context("项目尚未验证")?;
    let local = match verified_local(&project) {
        Ok((local, _)) => Some(local),
        Err(error) if error.is::<LocalDirectoryMissing>() => None,
        Err(error) => return Err(error),
    };
    let entry = project.endpoints.iter_mut().find(|entry| entry.id == endpoint_id)
        .context("这条远端路径已被修改，请重新打开窗口")?;
    if entry.address != previous_address {
        bail!("这条远端路径已被修改，请重新打开窗口");
    }

    let input = EndpointInput {
        id: Some(entry.id.clone()),
        name: entry.name.clone(),
        kind: entry.kind,
        address: address.to_owned(),
        username: entry.username.clone().unwrap_or_default(),
        password: None,
    };
    let replacement = input.prepare(std::slice::from_ref(entry))?;
    if replacement.id == entry.id {
        bail!("请输入新的远端路径");
    }
    if entry.username.is_some()
        && entry.kind == RemoteKind::WebDav
        && webdav::WebDav::parse_address(&entry.address)?.origin()
            != webdav::WebDav::parse_address(&replacement.address)?.origin()
    {
        bail!("WebDAV 服务器已变更，请在「编辑项目」中填写新服务器的连接凭据");
    }

    let password = endpoint_password(entry)?;
    engine::test_endpoint(&replacement, local.as_ref(), password.clone(), Some(expected), true)?;
    let new_id = replacement.id.clone();
    let old = std::mem::replace(entry, replacement);
    let config = serde_json::to_string(&project)?;
    if let Some(password) = password.as_deref() {
        set_password(&new_id, Some(password))?;
    }
    let result = db.execute(
        "UPDATE projects SET config=?2, updated=?3,
         last_error=CASE WHEN substr(last_error, 1, length(?4))=?4 THEN NULL ELSE last_error END
         WHERE id=?1",
        params![id, config, now(), engine::MISSING_REMOTE_DIRECTORY],
    );
    if let Err(error) = result {
        if password.is_some() {
            let _ = set_password(&new_id, None);
        }
        return Err(error.into());
    }
    if old.username.is_some() {
        let _ = set_password(&old.id, None);
    }
    store.clear_file_check(id);
    Ok(())
}

#[cfg(test)]
#[test]
fn relocated_remote_directory_reconnects_without_resetting_the_project() -> Result<()> {
    let root = tempfile::tempdir()?;
    let local_path = root.path().join("local");
    let old_path = root.path().join("original");
    let new_path = root.path().join("moved");
    let unrelated = root.path().join("other");
    for path in [&local_path, &old_path, &unrelated] {
        fs::create_dir(path)?;
    }
    let store = SyncStore::new(&root.path().join("data"))?;
    let mut db = store.connect()?;
    let id = Uuid::new_v4().to_string();
    let endpoint_id = Uuid::new_v4().to_string();
    let old_path_string = old_path.to_string_lossy();
    let mut project = parse_project(&serde_json::json!({
        "id": id, "name": "test", "localPath": local_path, "intervalMinutes": 0,
        "endpoints": [{
            "id": endpoint_id, "name": "remote", "kind": "local", "address": old_path,
        }]
    }).to_string())?;
    let local = engine::local_path(&project.local_path)?;
    project.remote_id = Some(engine::verify_endpoints(
        &local, None, project.endpoints.iter().map(|entry| (entry, Ok(None))), false,
    )?);
    let marker = project_marker(&project)?;
    marker.ensure(&local)?;
    db.execute(
        "INSERT INTO projects(id, config, pinned, updated, last_attempt) VALUES(?1, ?2, 1, 0, 42)",
        params![id, serde_json::to_string(&project)?],
    )?;
    fs::write(local.0.join("example.txt"), "synchronized")?;
    let state = state::ProjectState::open(&local, &marker, &db, &id)?;
    let report = engine::run(&project, None, |_| Ok(None), &state, RunMode::Sync)?;
    assert_eq!(report.uploaded, 1);
    history::record(&mut db, &id, 42, Some(&serde_json::to_string(&report)?), None)?;

    fs::rename(&old_path, &new_path)?;
    let error = engine::select(&project, &local, None, |_| Ok(None)).err().unwrap();
    assert!(error.is::<engine::RemoteDirectoryMissing>());
    assert!(replace_endpoint_address(&store, &id, &endpoint_id, &old_path_string, &unrelated.to_string_lossy()).is_err());
    assert_eq!(SyncStore::get(&db, &id)?.endpoints[0].address, old_path_string);
    assert!(!unrelated.join(".gogosync").exists());

    drop(state);
    let moved_local = root.path().join("moved-local");
    fs::rename(&local_path, &moved_local)?;
    replace_endpoint_address(&store, &id, &endpoint_id, &old_path_string, &new_path.to_string_lossy())?;
    fs::rename(&moved_local, &local_path)?;
    let saved = SyncStore::get(&db, &id)?;
    assert_ne!(saved.endpoints[0].id, endpoint_id);
    assert_eq!(saved.remote_id, project.remote_id);
    assert_eq!(saved.endpoints[0].name, "remote");
    assert_eq!(serde_json::to_value(history::list(&db, &id, None)?)?["entries"].as_array().unwrap().len(), 1);
    let state = state::ProjectState::open(&local, &marker, &db, &id)?;
    assert!(state.baseline()?.contains_key("example.txt"));
    let report = engine::run(&saved, None, |_| Ok(None), &state, RunMode::Sync)?;
    assert_eq!((report.uploaded, report.downloaded, report.conflicts), (0, 0, 0));
    Ok(())
}

#[tauri::command]
pub async fn replace_sync_endpoint_address(
    app: AppHandle,
    id: String,
    endpoint_id: String,
    previous_address: String,
    address: String,
) -> Result<(), String> {
    background(move || {
        replace_endpoint_address(&app.state::<SyncStore>(), &id, &endpoint_id, &previous_address, &address)?;
        crate::config_backup::changed(&app);
        notify(&app);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn save_sync_project(
    app: AppHandle,
    input: ProjectInput,
) -> Result<SaveProjectResult, String> {
    background(move || {
        let id = save(&app, input)?;
        crate::config_backup::changed(&app);
        notify(&app);
        Ok(id)
    })
    .await
}

#[tauri::command]
pub async fn pin_sync_project(app: AppHandle, id: String, pinned: bool) -> Result<(), String> {
    background(move || {
        let count = app.state::<SyncStore>().connect()?.execute(
            "UPDATE projects SET pinned=?2 WHERE id=?1",
            params![id, pinned],
        )?;
        if count == 0 {
            bail!("项目不存在");
        }
        crate::config_backup::changed(&app);
        notify(&app);
        Ok(())
    })
    .await
}

fn clear_local_project(
    db: &Connection,
    project: &Project,
    app_data: &Path,
    progress: Option<&mut progress::Progress>,
) -> Result<()> {
    let folder = engine::local_path(&project.local_path)?;
    let root = &folder.0;
    if root.parent().is_none() || fs::canonicalize(app_data)?.starts_with(root) {
        bail!("不能清理磁盘根目录或应用数据所在目录");
    }
    #[cfg(windows)]
    if !matches!(
        root.components().next(),
        Some(std::path::Component::Prefix(prefix))
            if matches!(prefix.kind(), std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_))
    ) {
        bail!("只能清理本机磁盘上的目录");
    }
    let marker = LocalMarker::read(&folder)?.context("缺少本地项目标识，无法确认清理范围")?;
    if Some(marker.local_id) != project.local_id || Some(marker.remote_id) != project.remote_id {
        bail!("本地项目标识已变化，请检查目录");
    }
    let mut query = db.prepare("SELECT config FROM projects WHERE id <> ?1")?;
    for config in query.query_map([&project.id], |row| row.get::<_, String>(0))? {
        let other = parse_project(&config?)?;
        if fs::canonicalize(&other.local_path)
            .is_ok_and(|path| path.starts_with(root) || root.starts_with(&path))
        {
            bail!("本地目录与项目「{}」重叠，无法清理", other.name);
        }
    }
    folder.clear_project_files(progress)
}

#[tauri::command]
pub async fn delete_sync_project(
    app: AppHandle,
    id: String,
    local_path: String,
    clear_local: bool,
) -> Result<(), String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let guard = store.claim(&id)?;
        let project = if clear_local {
            operation_progress(&app, &id, "preparing", None, |progress| {
                delete_project(&guard, &local_path, true, Some(progress))
            })?
        } else {
            delete_project(&guard, &local_path, false, None)?
        };
        drop(guard);
        crate::config_backup::changed(&app);
        for entry in project
            .endpoints
            .iter()
            .filter(|entry| entry.username.is_some())
        {
            let _ = set_password(&entry.id, None);
        }
        notify(&app);
        Ok(())
    })
    .await
}

fn delete_project(
    guard: &RunGuard<'_>,
    local_path: &str,
    clear_local: bool,
    progress: Option<&mut progress::Progress>,
) -> Result<Project> {
    let RunGuard { store, id } = *guard;
    let mut db = store.connect()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let project = SyncStore::get(&tx, id)?;
    if project.local_path != local_path {
        bail!("项目目录已变化，请重新打开删除确认");
    }
    if clear_local {
        let app_data = store.path.parent().context("缺少应用数据目录")?;
        clear_local_project(&tx, &project, app_data, progress)?;
        let (local, binding) = verified_local(&project)?;
        state::ProjectState::open(&local, &binding, &tx, id)?.clear()?;
    }
    tx.execute("DELETE FROM projects WHERE id=?1", [id])?;
    tx.commit()?;
    store.clear_file_check(id);
    Ok(project)
}

#[test]
fn deleting_a_project_only_clears_verified_local_files_when_selected() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let store = SyncStore::new(&temp.path().join("data"))?;
    let local = temp.path().join("local");
    let nested = local.join("nested");
    fs::create_dir_all(&nested)?;
    let file = nested.join("example.txt");
    fs::write(&file, "local content")?;
    let marker = LocalMarker {
        local_id: Uuid::new_v4(),
        remote_id: Uuid::new_v4(),
    };
    let project = Project {
        id: Uuid::new_v4().to_string(),
        name: "test".into(),
        local_path: local.to_string_lossy().into_owned(),
        endpoints: Vec::new(),
        remote_id: Some(marker.remote_id),
        local_id: Some(marker.local_id),
        auto_sync_enabled: None,
        interval_minutes: 0,
        tags: Vec::new(),
        icon: Default::default(),
        icon_color: None,
        auto_refresh_mode: RefreshMode::Light,
    };
    let db = store.connect()?;
    let insert = || {
        db.execute(
            "INSERT INTO projects(id,config,updated) VALUES(?1,?2,0)",
            params![project.id, serde_json::to_string(&project).unwrap()],
        )
    };
    let delete = |clear| {
        let guard = store.claim(&project.id)?;
        delete_project(&guard, &project.local_path, clear, None)
    };
    insert()?;
    assert!(delete(true).is_err());
    assert!(file.is_file());
    delete(false)?;
    assert!(file.is_file());
    insert()?;
    let folder = engine::local_path(&project.local_path)?;
    marker.ensure(&folder)?;
    let guard = store.claim(&project.id)?;
    assert!(delete(true).is_err());
    drop(guard);
    delete(true)?;
    assert!(!nested.exists());
    assert_eq!(LocalMarker::read(&folder)?, Some(marker));
    assert!(SyncStore::get(&db, &project.id).is_err());
    Ok(())
}

#[tauri::command]
pub async fn run_sync_project(
    app: AppHandle,
    id: String,
    preview: bool,
    endpoint_id: Option<String>,
    operation: Option<RunMode>,
    run_id: Option<Uuid>,
) -> Result<Report, String> {
    let mode = match (operation, preview) {
        (Some(RunMode::Preview), _) | (None, true) => return Err("同步预览已移除".into()),
        (Some(mode), _) => mode,
        (None, false) => RunMode::Sync,
    };
    background(move || sync(&app, &id, mode, endpoint_id.as_deref(), false, run_id)).await
}

#[tauri::command]
pub fn stop_sync_project(app: AppHandle, id: String, run_id: Uuid) -> Result<bool, String> {
    let store = app.state::<SyncStore>();
    let active = store.active.lock().map_err(|_| "项目状态不可用".to_owned())?;
    if let Some(ActiveRun::Sync(control)) = active.get(&id) {
        if control.id == run_id {
            control.request_stop();
            return Ok(true);
        }
    }
    Ok(false)
}

#[tauri::command]
pub async fn resolve_sync_missing(
    app: AppHandle,
    id: String,
    endpoint_id: String,
    files: Vec<engine::MissingFile>,
    action: engine::MissingAction,
) -> Result<Report, String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let guard = store.claim(&id)?;
        let mut db = store.connect()?;
        let project = SyncStore::get(&db, &id)?;
        let attempt = now();
        notify(&app);
        let result = operation_progress(&app, &id, "preparing", None, |progress| {
            let (local, marker) = verified_local(&project)?;
            let state = state::ProjectState::open(&local, &marker, &db, &id)?;
            engine::resolve_missing(
                &project,
                &endpoint_id,
                endpoint_password,
                &state,
                &files,
                action,
                Some(progress),
            )
            .map(|(report, mut verification)| {
                store.update_file_check(&id, |check| match &mut verification {
                    Ok(verified) => check.verified(verified, now()),
                    Err(error) => {
                        *check = status::FileCheck::default();
                        check.failed(now(), false, error);
                    }
                });
                report
            })
        });
        let logged = match &result {
            Ok(report) => history::record(
                &mut db,
                &id,
                attempt,
                Some(&serde_json::to_string(report)?),
                None,
            ),
            Err(error) => history::record(&mut db, &id, attempt, None, Some(&format!("{error:#}"))),
        };
        drop(guard);
        notify(&app);
        logged?;
        result
    })
    .await
}

#[tauri::command]
pub async fn list_sync_logs(
    app: AppHandle,
    project_id: String,
    before_id: Option<i64>,
) -> Result<history::LogPage, String> {
    background_read(move || history::list(&app.state::<SyncStore>().connect()?, &project_id, before_id))
        .await
}

#[tauri::command]
pub async fn get_sync_log(
    app: AppHandle,
    project_id: String,
    id: i64,
) -> Result<history::LogDetail, String> {
    background_read(move || history::detail(&app.state::<SyncStore>().connect()?, &project_id, id)).await
}

#[tauri::command]
pub async fn get_sync_log_retention(app: AppHandle) -> Result<u32, String> {
    background_read(move || history::retention(&app.state::<SyncStore>().connect()?)).await
}

#[tauri::command]
pub async fn set_sync_log_retention(app: AppHandle, limit: u32) -> Result<(), String> {
    background(move || {
        history::set_retention(&mut app.state::<SyncStore>().connect()?, limit)?;
        crate::config_backup::changed(&app);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn get_sync_trash_retention(app: AppHandle) -> Result<u32, String> {
    background_read(move || trash::retention(&app.state::<SyncStore>().connect()?)).await
}

#[tauri::command]
pub async fn set_sync_trash_retention(app: AppHandle, months: u32) -> Result<(), String> {
    background(move || {
        trash::set_retention(&app.state::<SyncStore>().connect()?, months)?;
        crate::config_backup::changed(&app);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn open_sync_local_folder(local_path: String) -> Result<(), String> {
    background_read(move || {
        engine::local_path(&local_path)?;
        open_directory(Path::new(&local_path)).context("无法打开本地文件夹")
    })
    .await
}

fn open_directory(dir: &Path) -> Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // Explorer expects the quoted folder immediately after the /e, switch.
        let mut argument = std::ffi::OsString::from("/e,\"");
        argument.push(dir);
        argument.push("\"");
        std::process::Command::new("explorer.exe")
            .raw_arg(argument)
            .spawn()?;
    }
    #[cfg(not(windows))]
    tauri_plugin_opener::open_path(dir, None::<&str>)?;
    Ok(())
}
