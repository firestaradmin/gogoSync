#[cfg(test)]
use super::remotes;
use super::{
    changes, current_branch, git, remotes_cached, verify_remote, Action, Change, ReadCache,
    Repository, EVENT,
};
use crate::sync::{
    background, dispatch_scheduled_items, now, BoundedSchedulerPool, DispatchOutcome, SyncStore,
};
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Target {
    remote: String,
    branch: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) struct TargetIdentity {
    pub(super) fetch_url: String,
    fingerprint: String,
}

pub(super) fn remote_identity_from_addresses(fetch: &str, push: &str) -> TargetIdentity {
    use sha2::{Digest, Sha256};
    let mut digest = Sha256::new();
    digest.update(fetch.as_bytes());
    digest.update([0]);
    digest.update(push.as_bytes());
    TargetIdentity {
        fetch_url: super::clean_remote_url(fetch),
        fingerprint: format!("{:x}", digest.finalize()),
    }
}

pub(super) fn remote_identity(root: &Path, remote: &str) -> Result<TargetIdentity> {
    let (fetch, push) = super::remote_addresses(root, remote)?;
    Ok(remote_identity_from_addresses(&fetch, &push))
}

fn target_identity(root: &Path, target: &Target) -> Result<TargetIdentity> {
    remote_identity(root, &target.remote)
}

fn target_identity_cached(
    root: &Path,
    target: &Target,
    cache: Option<&mut ReadCache>,
) -> Result<TargetIdentity> {
    match cache {
        Some(cache) => cache.remote_identity(root, &target.remote),
        None => target_identity(root, target),
    }
}

impl Target {
    fn reference(&self) -> String {
        format!("refs/heads/{}", self.branch)
    }
}

#[derive(Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct RawSettings {
    targets: BTreeMap<String, Target>,
    invalid_targets: BTreeSet<String>,
    confirmed_identities: BTreeMap<String, String>,
    auto_sync: bool,
    scheduled_branch: Option<String>,
    sync_minutes: u32,
    auto_refresh: bool,
    refresh_minutes: u32,
}

impl Default for RawSettings {
    fn default() -> Self {
        Self {
            targets: BTreeMap::new(),
            invalid_targets: BTreeSet::new(),
            confirmed_identities: BTreeMap::new(),
            auto_sync: false,
            scheduled_branch: None,
            sync_minutes: 30,
            auto_refresh: false,
            refresh_minutes: 10,
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Settings {
    targets: BTreeMap<String, Target>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    invalid_targets: BTreeSet<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    confirmed_identities: BTreeMap<String, String>,
    auto_sync: bool,
    scheduled_branch: Option<String>,
    sync_minutes: u32,
    auto_refresh: bool,
    refresh_minutes: u32,
}

impl<'de> Deserialize<'de> for Settings {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        let raw = RawSettings::deserialize(deserializer)?;
        let mut targets = BTreeMap::new();
        let mut invalid_targets = raw.invalid_targets;
        let mut confirmed_identities = raw.confirmed_identities;
        for (branch, target) in raw.targets {
            if invalid_targets.contains(&branch) {
                confirmed_identities.remove(&branch);
                continue;
            }
            if super::safe_remote_name(&target.remote)
                && !target.branch.is_empty()
                && !target.branch.contains(['\r', '\n', '\0'])
            {
                targets.insert(branch, target);
            } else if !branch.is_empty() && !branch.contains(['\r', '\n', '\0']) {
                confirmed_identities.remove(&branch);
                invalid_targets.insert(branch);
            }
        }
        confirmed_identities.retain(|branch, fp| {
            !invalid_targets.contains(branch)
                && !branch.is_empty()
                && !branch.contains(['\r', '\n', '\0'])
                && fp.len() == 64
                && fp.bytes().all(|b| b.is_ascii_hexdigit())
        });
        Ok(Self {
            targets,
            invalid_targets,
            confirmed_identities,
            auto_sync: raw.auto_sync,
            scheduled_branch: raw.scheduled_branch,
            sync_minutes: raw.sync_minutes,
            auto_refresh: raw.auto_refresh,
            refresh_minutes: raw.refresh_minutes,
        })
    }
}

pub(super) fn sanitized_settings(json: &str) -> Result<String> {
    let settings: Settings =
        serde_json::from_str(json).map_err(|_| anyhow::anyhow!("Git 项目设置无法安全读取"))?;
    Ok(serde_json::to_string(&settings)?)
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            targets: BTreeMap::new(),
            invalid_targets: BTreeSet::new(),
            confirmed_identities: BTreeMap::new(),
            auto_sync: false,
            scheduled_branch: None,
            sync_minutes: 30,
            auto_refresh: false,
            refresh_minutes: 10,
        }
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProjectState {
    pub(super) settings: Settings,
    pinned: bool,
    updated: u64,
    status: Option<Status>,
    running: bool,
    checking: bool,
    #[serde(skip)]
    last_attempt: Option<u64>,
    #[serde(skip)]
    last_check: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum Phase {
    Unchecked,
    NoTarget,
    ConfirmTarget,
    Detached,
    Unborn,
    InProgress,
    Dirty,
    MissingBranch,
    Equal,
    Ahead,
    Behind,
    Diverged,
    Failed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    phase: Phase,
    branch: String,
    head: Option<String>,
    target: Option<Target>,
    #[serde(default)]
    target_identity: Option<TargetIdentity>,
    remote_head: Option<String>,
    ahead: Option<u32>,
    behind: Option<u32>,
    changed: usize,
    staged: usize,
    checked_at: Option<u64>,
    verified_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remote_error: Option<String>,
    message: Option<String>,
}

impl Status {
    fn new() -> Self {
        Self {
            phase: Phase::Unchecked,
            branch: String::new(),
            head: None,
            target: None,
            target_identity: None,
            remote_head: None,
            ahead: None,
            behind: None,
            changed: 0,
            staged: 0,
            checked_at: None,
            verified_at: None,
            remote_error: None,
            message: None,
        }
    }

    fn fail(&mut self, error: anyhow::Error) {
        self.phase = Phase::Failed;
        self.message = Some(format!("{error:#}"));
    }

    fn needs_target_confirmation(&self) -> bool {
        self.phase == Phase::ConfirmTarget
            || self.remote_error.is_some()
            || (self.target.is_some() && self.target_identity.is_none())
    }
}

fn row_state(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<ProjectState> {
    let decode_error = |column, error| {
        rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    };
    Ok(ProjectState {
        settings: row
            .get::<_, Option<String>>(index)?
            .map(|json| serde_json::from_str(&json).map_err(|error| decode_error(index, error)))
            .transpose()?
            .unwrap_or_default(),
        pinned: row.get::<_, Option<bool>>(index + 1)?.unwrap_or_default(),
        updated: row.get::<_, Option<u64>>(index + 2)?.unwrap_or_default(),
        last_attempt: row.get(index + 3)?,
        status: row
            .get::<_, Option<String>>(index + 4)?
            .map(|json| serde_json::from_str(&json).map_err(|error| decode_error(index + 4, error)))
            .transpose()?,
        last_check: row.get(index + 5)?,
        ..ProjectState::default()
    })
}

pub(super) fn read_state(db: &Connection, id: &str) -> Result<ProjectState> {
    Ok(db.query_row(
        "SELECT settings,pinned,updated,last_attempt,status,last_check FROM repository_state WHERE id=?1",
        [id],
        |row| row_state(row, 0),
    ).optional()?.unwrap_or_default())
}

pub(super) fn list(app: &AppHandle, db: &Connection) -> Result<Vec<Repository>> {
    // 先拷贝运行状态并释放互斥锁，再查库并解析每条记录的 settings / status JSON。
    let active_snapshot: std::collections::HashMap<String, bool> = {
        let store = app.state::<SyncStore>();
        let active = store
            .active
            .lock()
            .map_err(|_| anyhow::anyhow!("项目状态不可用"))?;
        active
            .iter()
            .map(|(id, run)| (id.clone(), matches!(run, crate::sync::ActiveRun::Status)))
            .collect()
    };
    let mut statement = db.prepare(
        "SELECT r.id,r.name,r.path,s.settings,s.pinned,s.updated,s.last_attempt,s.status,s.last_check
         FROM repositories r LEFT JOIN repository_state s ON r.id=s.id
         ORDER BY s.pinned DESC, MAX(COALESCE(s.updated,0), COALESCE(s.last_attempt,0)) DESC, r.name COLLATE NOCASE, r.path",
    )?;
    let rows = statement.query_map([], |row| {
        let id: String = row.get(0)?;
        let mut state = row_state(row, 3)?;
        let checking = active_snapshot.get(&id).copied();
        state.running = checking.is_some();
        state.checking = checking.unwrap_or(false);
        state.updated = state.updated.max(state.last_attempt.unwrap_or_default());
        Ok(Repository {
            id,
            name: row.get(1)?,
            local_path: row.get(2)?,
            state,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

#[derive(Debug, PartialEq, Eq)]
struct ScheduledGitWork {
    id: String,
    mode: Option<Mode>,
}

fn due_schedule_entries(
    db: &Connection,
    running_ids: &std::collections::HashSet<String>,
    current_time: u64,
) -> Result<Vec<ScheduledGitWork>> {
    // 轻量调度查询：仅读取 id、开关、间隔与上次执行时间，绝不解析完整 status/targets JSON。
    let mut statement = db.prepare(
        "SELECT r.id,
                COALESCE(json_extract(s.settings, '$.autoSync'), 0),
                COALESCE(json_extract(s.settings, '$.syncMinutes'), 30),
                COALESCE(json_extract(s.settings, '$.autoRefresh'), 0),
                COALESCE(json_extract(s.settings, '$.refreshMinutes'), 10),
                s.last_attempt,
                s.last_check
         FROM repositories r LEFT JOIN repository_state s ON r.id=s.id
         ORDER BY s.pinned DESC, MAX(COALESCE(s.updated,0), COALESCE(s.last_attempt,0)) DESC, r.name COLLATE NOCASE, r.path",
    )?;
    let mut rows = statement.query([])?;
    let mut due_work = Vec::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        if running_ids.contains(&id) {
            continue;
        }
        let auto_sync: bool = row.get(1)?;
        let sync_minutes: u32 = row.get(2)?;
        let auto_refresh: bool = row.get(3)?;
        let refresh_minutes: u32 = row.get(4)?;
        let last_attempt: Option<u64> = row.get(5)?;
        let last_check: Option<u64> = row.get(6)?;
        let mode = if auto_sync && due(last_attempt, sync_minutes, current_time) {
            Some(Mode::Sync)
        } else if auto_refresh && due(last_check, refresh_minutes, current_time) {
            None
        } else {
            continue;
        };
        due_work.push(ScheduledGitWork { id, mode });
    }
    Ok(due_work)
}

pub(super) fn notify(app: &AppHandle) {
    let _ = app.emit(EVENT, ());
}

pub(super) fn touch(db: &Connection, id: &str, status: Option<Status>) -> Result<()> {
    db.execute(
        "INSERT INTO repository_state(id,updated,status) VALUES(?1,?2,?3)
         ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,status=excluded.status",
        params![
            id,
            now(),
            status
                .map(|value| serde_json::to_string(&value))
                .transpose()?
        ],
    )?;
    Ok(())
}

fn save_check(db: &Connection, id: &str, status: &Status, sync: bool) -> Result<()> {
    db.execute(
        "INSERT INTO repository_state(id,last_check,last_attempt,status) VALUES(?1,?2,?3,?4)
         ON CONFLICT(id) DO UPDATE SET last_check=excluded.last_check,
         last_attempt=COALESCE(excluded.last_attempt,last_attempt),status=excluded.status",
        params![id, now(), sync.then(now), serde_json::to_string(status)?],
    )?;
    Ok(())
}

enum ResolvedTarget {
    None,
    NeedsReconfigure(String),
    Valid(Target),
}

fn requires_confirmed_identity(settings: &Settings, branch: &str) -> bool {
    !branch.is_empty()
        && (settings.targets.contains_key(branch)
            || (settings.auto_sync && settings.scheduled_branch.as_deref() == Some(branch)))
}

fn git_upstream_target_cached(
    root: &Path,
    branch: &str,
    cache: Option<&mut ReadCache>,
) -> Result<Option<Target>> {
    if branch.is_empty() {
        return Ok(None);
    }
    // Read the branch config even when the tracking ref was pruned or has never been fetched.
    let config = |key: &str| -> Result<String> {
        let output = super::run(
            root,
            &["config", "--get-all", &format!("branch.{branch}.{key}")],
            true,
        )?;
        Ok(if output.is_empty() {
            String::new()
        } else {
            super::single_record(&output)?.to_owned()
        })
    };
    let Ok(remote) = config("remote") else {
        return Ok(None);
    };
    let remote_ok = match cache {
        Some(cache) => cache.verify_remote(root, &remote).is_ok(),
        None => verify_remote(root, &remote).is_ok(),
    };
    if !remote_ok {
        return Ok(None);
    }
    let Ok(merge) = config("merge") else {
        return Ok(None);
    };
    Ok(merge
        .strip_prefix("refs/heads/")
        .filter(|name| {
            !name.is_empty()
                && !name.contains('\n')
                && !remote.is_empty()
                && remote != "."
                && !remote.contains('\n')
        })
        .map(|name| Target {
            remote,
            branch: name.into(),
        }))
}

fn git_upstream_target(root: &Path, branch: &str) -> Result<Option<Target>> {
    git_upstream_target_cached(root, branch, None)
}

fn resolve_target_cached(
    root: &Path,
    branch: &str,
    settings: &Settings,
    cache: Option<&mut ReadCache>,
) -> Result<ResolvedTarget> {
    if branch.is_empty() {
        return Ok(ResolvedTarget::None);
    }
    if settings.invalid_targets.contains(branch) {
        return Ok(ResolvedTarget::NeedsReconfigure(
            "原显式同步目标已失效，请在编辑项目中重新确认或配置同步目标。".into(),
        ));
    }
    if let Some(target) = settings.targets.get(branch) {
        let remote_ok = match cache {
            Some(cache) => cache.verify_remote(root, &target.remote).is_ok(),
            None => verify_remote(root, &target.remote).is_ok(),
        };
        if !remote_ok
            || target.branch.is_empty()
            || target.branch.contains(['\r', '\n', '\0'])
            || git(root, &["check-ref-format", &target.reference()]).is_err()
        {
            return Ok(ResolvedTarget::NeedsReconfigure(
                "已配置的显式同步目标当前不可用，请在编辑项目中重新确认或配置同步目标。".into(),
            ));
        }
        return Ok(ResolvedTarget::Valid(target.clone()));
    }
    Ok(git_upstream_target_cached(root, branch, cache)?
        .map_or(ResolvedTarget::None, ResolvedTarget::Valid))
}

fn resolve_target(root: &Path, branch: &str, settings: &Settings) -> Result<ResolvedTarget> {
    resolve_target_cached(root, branch, settings, None)
}

fn configured_target(root: &Path, branch: &str, settings: &Settings) -> Result<Option<Target>> {
    Ok(match resolve_target(root, branch, settings)? {
        ResolvedTarget::Valid(target) => Some(target),
        ResolvedTarget::None | ResolvedTarget::NeedsReconfigure(_) => None,
    })
}

pub(super) fn head(root: &Path) -> Option<String> {
    git(root, &["rev-parse", "--verify", "HEAD^{commit}"])
        .ok()
        .map(|value| value.trim().into())
}

fn operation_in_progress(root: &Path) -> Result<Option<&'static str>> {
    let markers = [
        ("rebase-merge", "rebase"),
        ("rebase-apply", "rebase / am"),
        ("MERGE_HEAD", "merge"),
        ("CHERRY_PICK_HEAD", "cherry-pick"),
        ("REVERT_HEAD", "revert"),
        ("sequencer", "cherry-pick / revert"),
        ("BISECT_START", "bisect"),
    ];
    let mut args = vec!["rev-parse"];
    for (path, _) in markers {
        args.extend(["--git-path", path]);
    }
    let resolved = git(root, &args)?;
    for (path, (_, operation)) in resolved.lines().zip(markers) {
        if root.join(path).try_exists()? {
            return Ok(Some(operation));
        }
    }
    Ok(None)
}

pub(super) fn local_status_with_changes(
    root: &Path,
    settings: &Settings,
    mut cache: Option<&mut ReadCache>,
) -> Result<(Status, Vec<Change>)> {
    let mut status = Status::new();
    status.branch = current_branch(root)?;
    status.head = head(root);
    let mut confirmation_message = None;
    match resolve_target_cached(root, &status.branch, settings, cache.as_deref_mut())? {
        ResolvedTarget::None => {}
        ResolvedTarget::NeedsReconfigure(reason) => {
            status.remote_error = Some(reason.clone());
            confirmation_message = Some(reason);
        }
        ResolvedTarget::Valid(target) => {
            match target_identity_cached(root, &target, cache.as_deref_mut()) {
                Ok(identity) => {
                    if requires_confirmed_identity(settings, &status.branch) {
                        match settings.confirmed_identities.get(&status.branch) {
                            Some(expected) if expected == &identity.fingerprint => {
                                status.target_identity = Some(identity);
                            }
                            Some(_) => {
                                let reason =
                                    "同步目标的远端地址已变化，请在编辑项目中重新确认。".to_owned();
                                status.remote_error = Some(reason.clone());
                                confirmation_message = Some(reason);
                            }
                            None => {
                                let reason =
                                    "同步目标尚未确认远端地址身份，请在编辑项目中确认后再执行同步。"
                                        .to_owned();
                                status.remote_error = Some(reason.clone());
                                confirmation_message = Some(reason);
                            }
                        }
                    } else {
                        status.target_identity = Some(identity);
                    }
                }
                Err(error) => {
                    status.remote_error = Some(format!("{error:#}"));
                    confirmation_message = Some(
                        "同步目标的远端地址身份无法核验，请在 Git 或编辑项目中重新确认配置。"
                            .into(),
                    );
                }
            }
            status.target = Some(target);
        }
    }
    let change_list = changes(root)?;
    status.changed = change_list.len();
    status.staged = change_list
        .iter()
        .filter(|entry| !matches!(entry.index, ' ' | '?'))
        .count();
    if let Some(operation) = operation_in_progress(root)? {
        status.phase = Phase::InProgress;
        status.message = Some(format!("请在 Git 中完成或取消 {operation}，然后刷新。"));
    } else if change_list.iter().any(|entry| {
        entry.index == 'U'
            || entry.worktree == 'U'
            || matches!((entry.index, entry.worktree), ('A', 'A') | ('D', 'D'))
    }) {
        status.phase = Phase::InProgress;
        status.message = Some("请先在 Git 中解决冲突。".into());
    } else if status.branch.is_empty() {
        status.phase = Phase::Detached;
    } else if let Some(message) = confirmation_message {
        status.phase = if status.changed > 0 {
            Phase::Dirty
        } else {
            status.message = Some(message);
            Phase::ConfirmTarget
        };
    } else if status.target.is_none() {
        status.phase = if status.changed > 0 {
            Phase::Dirty
        } else {
            Phase::NoTarget
        };
    } else if status.head.is_none() {
        status.phase = if status.changed > 0 {
            Phase::Dirty
        } else {
            Phase::Unborn
        };
    } else if status.changed > 0 {
        status.phase = Phase::Dirty;
    }
    Ok((status, change_list))
}

pub(super) fn local_status(root: &Path, settings: &Settings) -> Result<Status> {
    local_status_with_changes(root, settings, None).map(|(status, _)| status)
}

fn valid_hash(hash: &str) -> bool {
    matches!(hash.len(), 40 | 64) && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn verified_tip(root: &Path, target: &Target) -> Result<Option<String>> {
    verify_remote(root, &target.remote)?;
    let reference = target.reference();
    let remote = git(
        root,
        &["ls-remote", "--refs", "--", &target.remote, &reference],
    )
    .context("无法核对远端分支，请检查网络和 Git 凭据后重试")?;
    let Some((hash, _)) = remote
        .lines()
        .filter_map(|line| line.split_once('\t'))
        .find(|(_, name)| *name == reference)
    else {
        return Ok(None);
    };
    if !valid_hash(hash) {
        bail!("远端返回了无效的提交 ID");
    }
    if git(root, &["cat-file", "-e", &format!("{hash}^{{commit}}")]).is_ok() {
        return Ok(Some(hash.into()));
    }
    // Use a private, per-check ref so remote.fetch cannot update local branches.
    let scratch = format!("refs/gogosync/check/{}", uuid::Uuid::new_v4());
    let result = git(
        root,
        &[
            "fetch",
            "--no-tags",
            "--no-prune",
            "--no-prune-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--no-auto-maintenance",
            "--refmap=",
            "--",
            &target.remote,
            &format!("{reference}:{scratch}"),
        ],
    )
    .and_then(|_| git(root, &["rev-parse", "--verify", &scratch]));
    let cleanup = git(root, &["update-ref", "-d", &scratch]);
    let actual = result?;
    cleanup?;
    Ok(Some(actual.trim().into()))
}

pub(super) fn fetch_tracking(root: &Path, remote: &str) -> Result<()> {
    // Fetch all branches into the conventional tracking namespace, ignoring custom maps.
    git(
        root,
        &[
            "fetch",
            "--no-tags",
            "--no-prune",
            "--no-prune-tags",
            "--no-recurse-submodules",
            "--no-auto-maintenance",
            "--refmap=",
            "--",
            remote,
            &format!("+refs/heads/*:refs/remotes/{remote}/*"),
        ],
    )?;
    Ok(())
}

pub(super) fn history_target(
    root: &Path,
    state: &ProjectState,
) -> Result<Option<(String, String)>> {
    let branch = current_branch(root)?;
    let Some(target) = configured_target(root, &branch, &state.settings)? else {
        return Ok(None);
    };
    let name = format!("{}/{}", target.remote, target.branch);
    let Ok(identity) = target_identity(root, &target) else {
        return Ok(None);
    };
    if requires_confirmed_identity(&state.settings, &branch)
        && state
            .settings
            .confirmed_identities
            .get(&branch)
            .map(String::as_str)
            != Some(identity.fingerprint.as_str())
    {
        return Ok(None);
    }
    if state.status.as_ref().is_some_and(|saved| {
        saved.target.as_ref() != Some(&target) || saved.target_identity.as_ref() != Some(&identity)
    }) {
        return Ok(None);
    }
    if let Some(saved) = state
        .status
        .as_ref()
        .filter(|saved| saved.branch == branch && saved.target.as_ref() == Some(&target))
    {
        if let Some(hash) = &saved.remote_head {
            if git(root, &["cat-file", "-e", &format!("{hash}^{{commit}}")]).is_ok() {
                return Ok(Some((hash.clone(), name)));
            }
        } else if saved.phase == Phase::MissingBranch {
            return Ok(None);
        }
    }
    // Tracking refs do not identify the URL they came from. Only a verified
    // status with the current identity may supply the upstream badge.
    Ok(None)
}

fn check(root: &Path, settings: &Settings) -> Status {
    let mut status = match local_status(root, settings) {
        Ok(status) => status,
        Err(error) => {
            let mut status = Status::new();
            status.checked_at = Some(now());
            status.fail(error);
            return status;
        }
    };
    status.checked_at = Some(now());
    if matches!(
        status.phase,
        Phase::InProgress | Phase::Detached | Phase::ConfirmTarget
    ) {
        return status;
    }
    let Some(target) = &status.target else {
        return status;
    };
    if status.target_identity.is_none() {
        return status;
    }
    let result = (|| {
        status.remote_head = verified_tip(root, target)?;
        status.verified_at = Some(now());
        match (&status.head, &status.remote_head) {
            (_, None) => {
                if let Some(head) = &status.head {
                    status.ahead = Some(git(root, &["rev-list", "--count", head])?.trim().parse()?);
                    status.behind = Some(0);
                }
                if status.phase != Phase::Dirty {
                    status.phase = Phase::MissingBranch;
                }
            }
            (None, Some(_)) => (),
            (Some(head), Some(remote)) => {
                let counts = git(
                    root,
                    &[
                        "rev-list",
                        "--left-right",
                        "--count",
                        &format!("{head}...{remote}"),
                    ],
                )?;
                let (ahead, behind) = counts
                    .trim_end()
                    .split_once('\t')
                    .context("无法读取 Git 提交数量")?;
                let (ahead, behind) = (ahead.parse()?, behind.parse()?);
                status.ahead = Some(ahead);
                status.behind = Some(behind);
                if status.phase != Phase::Dirty {
                    status.phase = match (ahead, behind) {
                        (0, 0) => Phase::Equal,
                        (_, 0) => Phase::Ahead,
                        (0, _) => Phase::Behind,
                        _ => Phase::Diverged,
                    };
                    if ahead > 0
                        && behind > 0
                        && git(root, &["rev-parse", "--is-shallow-repository"])?.trim() == "true"
                    {
                        status.message =
                            Some("浅克隆可能缺少共同历史。请补齐历史或在 Git 中处理分叉。".into());
                    }
                }
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        if status.phase == Phase::Dirty {
            status.remote_error = Some(format!("{error:#}"));
        } else {
            status.fail(error);
        }
    }
    status
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Mode {
    Sync,
    Pull,
    Push,
    Publish,
}

fn synchronized(
    root: &Path,
    settings: &Settings,
    mode: Mode,
    expected: Option<&Expected>,
) -> Status {
    let mut checked = check(root, settings);
    if let Some(expected) = expected {
        if checked.branch != expected.branch
            || checked.target != expected.target
            || checked.target_identity != expected.target_identity
        {
            checked.fail(anyhow::anyhow!("当前分支或同步目标已改变，请刷新后重试。"));
            return checked;
        }
    }
    let pull = checked.phase == Phase::Behind && matches!(mode, Mode::Sync | Mode::Pull);
    let push = (checked.phase == Phase::Ahead && matches!(mode, Mode::Sync | Mode::Push))
        || (checked.phase == Phase::MissingBranch
            && checked.head.is_some()
            && matches!(mode, Mode::Publish));
    if !(pull || push) || checked.target_identity.is_none() || checked.needs_target_confirmation() {
        return checked;
    }
    let work = (|| {
        let target = checked.target.as_ref().context("请先设置同步目标。")?;
        let identity = checked
            .target_identity
            .as_ref()
            .context("同步目标身份无法核验，请先确认远端配置。")?;
        let current = local_status(root, settings)?;
        if current.branch != checked.branch
            || current.head != checked.head
            || current.target.as_ref() != Some(target)
            || current.target_identity.as_ref() != Some(identity)
            || current.phase == Phase::InProgress
            || current.needs_target_confirmation()
            || current.changed != 0
        {
            bail!("工作区或同步目标已改变，请刷新并重试。");
        }
        if pull {
            if target_identity(root, target)? != *identity {
                bail!("远端地址已改变，请重新核对同步目标。");
            }
            let hash = checked.remote_head.as_deref().context("远端分支不可用")?;
            git(
                root,
                &[
                    "merge",
                    "--ff-only",
                    "--no-squash",
                    "--no-autostash",
                    "--no-overwrite-ignore",
                    "--",
                    hash,
                ],
            )?;
            if head(root).as_deref() != Some(hash) || !changes(root)?.is_empty() {
                bail!("快进结果与已核验提交不一致，请在 Git 中核对工作区。");
            }
        } else {
            let (fetch_url, push_url) = super::remote_addresses(root, &target.remote)?;
            if push_url.as_bytes() != fetch_url.as_bytes() {
                bail!("此远端的推送地址与检查地址不同，请统一地址或在 Git 中手动推送。");
            }
            let mappings = super::run(
                root,
                &[
                    "config",
                    "--get-all",
                    &format!("remote.{}.fetch", target.remote),
                ],
                true,
            )?;
            if mappings
                .lines()
                .filter_map(|mapping| mapping.split_once(':'))
                .any(|(_, destination)| {
                    !destination.is_empty() && !destination.starts_with("refs/remotes/")
                })
            {
                bail!("此远端的跟踪规则会写入本地分支或其他引用，请在 Git 中调整 fetch 规则。");
            }
            let local = checked.head.as_deref().context("请先创建本地提交")?;
            let before_push = local_status(root, settings)?;
            if before_push.branch != checked.branch
                || before_push.target.as_ref() != Some(target)
                || before_push.target_identity.as_ref() != Some(identity)
                || before_push.head != checked.head
                || before_push.changed != 0
                || before_push.phase == Phase::InProgress
                || before_push.needs_target_confirmation()
            {
                bail!("工作区或同步目标已改变，请刷新并重试。");
            }
            conditional_push(
                root,
                target,
                identity,
                local,
                checked.remote_head.as_deref(),
            )?;
        }
        Ok(())
    })();
    if let Err(error) = work {
        checked.fail(error.context(if pull {
            "快进拉取失败，可以重试"
        } else {
            "推送失败，本地提交已保留，可以重试"
        }));
        return checked;
    }
    check(root, settings)
}

fn conditional_push(
    root: &Path,
    target: &Target,
    identity: &TargetIdentity,
    local: &str,
    observed: Option<&str>,
) -> Result<()> {
    // An exact lease is a compare-and-swap, not permission to overwrite history.
    if let Some(observed) = observed {
        git(root, &["merge-base", "--is-ancestor", observed, local])
            .context("远端提交不是本地提交的祖先，拒绝非快进推送")?;
    }
    if target_identity(root, target)? != *identity {
        bail!("远端地址已改变，请重新核对同步目标。");
    }
    let (fetch, push) = super::remote_addresses(root, &target.remote)?;
    if fetch.as_bytes() != push.as_bytes() {
        bail!("此远端的推送地址与检查地址不同，请在 Git 中统一配置。");
    }
    // Reject rewrite configurations rather than resolve a confirmed URL twice.
    // Named-remote push also preserves explicit pushurl semantics.
    if !super::run(
        root,
        &[
            "config",
            "--get-regexp",
            "^url\\..*\\.(insteadof|pushinsteadof)$",
        ],
        true,
    )?
    .is_empty()
    {
        bail!("存在地址重写规则（包括无关的全局规则），应用内同步、推送和发布均拒绝推送；请在 Git 中手动推送。刷新和快进拉取不受影响。");
    }
    git(
        root,
        &[
            "push",
            "--no-mirror",
            "--no-follow-tags",
            "--recurse-submodules=no",
            &format!(
                "--force-with-lease={}:{}",
                target.reference(),
                observed.unwrap_or("")
            ),
            "--",
            &target.remote,
            &format!("{local}:{}", target.reference()),
        ],
    )?;
    Ok(())
}

fn with_previous(mut status: Status, previous: Option<Status>) -> Status {
    if status.verified_at.is_none() && status.target.is_some() && status.target_identity.is_some() {
        if let Some(previous) = previous.filter(|value| {
            value.target == status.target
                && value.target_identity == status.target_identity
                && value.branch == status.branch
        }) {
            status.verified_at = previous.verified_at;
        }
    }
    status
}

fn due(last: Option<u64>, minutes: u32, time: u64) -> bool {
    last.is_none_or(|last| time.saturating_sub(last) >= u64::from(minutes) * 60)
}

pub(super) fn observed_invalid_explicit_target_cached(
    root: &Path,
    settings: &Settings,
    cache: Option<&mut ReadCache>,
) -> Result<Option<(String, Target)>> {
    let branch = current_branch(root)?;
    let Some(target) = settings.targets.get(&branch) else {
        return Ok(None);
    };
    if matches!(
        resolve_target_cached(root, &branch, settings, cache)?,
        ResolvedTarget::NeedsReconfigure(_)
    ) {
        Ok(Some((branch, target.clone())))
    } else {
        Ok(None)
    }
}

pub(super) fn observed_invalid_explicit_target(
    root: &Path,
    settings: &Settings,
) -> Result<Option<(String, Target)>> {
    observed_invalid_explicit_target_cached(root, settings, None)
}

pub(super) fn persist_observed_invalidation(
    db: &mut Connection,
    id: &str,
    root: &Path,
    branch: &str,
    observed_target: &Target,
) -> Result<Option<Settings>> {
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut current = read_state(&tx, id)?.settings;
    if current.targets.get(branch) != Some(observed_target) {
        return Ok(None);
    }
    if !matches!(
        resolve_target(root, branch, &current)?,
        ResolvedTarget::NeedsReconfigure(_)
    ) {
        return Ok(None);
    }
    current.targets.remove(branch);
    current.confirmed_identities.remove(branch);
    current.invalid_targets.insert(branch.to_owned());
    tx.execute(
        "INSERT INTO repository_state(id,settings) VALUES(?1,?2)
         ON CONFLICT(id) DO UPDATE SET settings=excluded.settings",
        params![id, serde_json::to_string(&current)?],
    )?;
    tx.commit()?;
    Ok(Some(current))
}

fn persist_invalidated_target(
    db: &mut Connection,
    id: &str,
    root: &Path,
    settings: &mut Settings,
) -> Result<bool> {
    let Some((branch, target)) = observed_invalid_explicit_target(root, settings)? else {
        return Ok(false);
    };
    if let Some(updated) = persist_observed_invalidation(db, id, root, &branch, &target)? {
        *settings = updated;
        return Ok(true);
    }
    *settings = read_state(db, id)?.settings;
    Ok(false)
}

fn scheduled_sync(root: &Path, settings: &Settings, mode: Mode) -> Result<Status> {
    let branch = current_branch(root)?;
    if settings.scheduled_branch.as_deref() != Some(&branch) {
        return Ok(check(root, settings));
    }
    let local = local_status(root, settings)?;
    let confirmed_fp = settings.confirmed_identities.get(&branch).map(String::as_str);
    if local.target.is_none()
        || local.target_identity.is_none()
        || local.needs_target_confirmation()
        || confirmed_fp.is_none()
        || confirmed_fp
            != local
                .target_identity
                .as_ref()
                .map(|identity| identity.fingerprint.as_str())
    {
        return Ok(check(root, settings));
    }
    let expected = Expected {
        target: local.target,
        target_identity: local.target_identity,
        branch,
    };
    Ok(synchronized(root, settings, mode, Some(&expected)))
}

fn run_repo_operation(
    root: &Path,
    db: &mut Connection,
    id: &str,
    mode: Option<Mode>,
    scheduled: bool,
    expected: Option<&Expected>,
) -> Result<Status> {
    let mut state = read_state(db, id)?;
    persist_invalidated_target(db, id, root, &mut state.settings)?;
    let status = match mode {
        Some(mode) if scheduled => scheduled_sync(root, &state.settings, mode)?,
        Some(mode) => synchronized(root, &state.settings, mode, expected),
        None => check(root, &state.settings),
    };
    let status = with_previous(status, state.status);
    save_check(db, id, &status, mode.is_some())?;
    Ok(status)
}

fn run_project(
    app: &AppHandle,
    id: &str,
    mode: Option<Mode>,
    scheduled: bool,
    expected: Option<Expected>,
) -> Result<Option<Status>> {
    let store = app.state::<SyncStore>();
    let Some(guard) = store.try_claim(id, mode.is_none())? else {
        if scheduled {
            return Ok(None);
        }
        bail!("项目正在执行，请稍后重试");
    };
    let mut db = super::database(app)?;
    let state = read_state(&db, id)?;
    if scheduled
        && !match mode {
            Some(_) => {
                state.settings.auto_sync
                    && due(state.last_attempt, state.settings.sync_minutes, now())
            }
            None => {
                state.settings.auto_refresh
                    && due(state.last_check, state.settings.refresh_minutes, now())
            }
        }
    {
        return Ok(None);
    }
    notify(app);
    let result = (|| {
        let status = match super::checked_root(app, id) {
            Ok((_, root)) => {
                let common = super::git_metadata(&root.0)?.lock_key();
                let Some(_repository_guard) = store.try_claim(&common, mode.is_none())? else {
                    if scheduled {
                        return Ok(None);
                    }
                    bail!("同一 Git 仓库的另一工作区正在执行，请稍后重试。");
                };
                return Ok(Some(run_repo_operation(
                    &root.0,
                    &mut db,
                    id,
                    mode,
                    scheduled,
                    expected.as_ref(),
                )?));
            }
            Err(error) => {
                let mut status = Status::new();
                status.checked_at = Some(now());
                status.fail(error);
                status
            }
        };
        let status = with_previous(status, state.status);
        save_check(&db, id, &status, mode.is_some())?;
        Ok(Some(status))
    })();
    drop(guard);
    notify(app);
    result
}

#[tauri::command]
pub async fn refresh_git_project(app: AppHandle, id: String) -> Result<Status, String> {
    background(move || run_project(&app, &id, None, false, None)?.context("没有检查结果")).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Expected {
    branch: String,
    target: Option<Target>,
    target_identity: Option<TargetIdentity>,
}

#[tauri::command]
pub async fn run_git_project_sync(
    app: AppHandle,
    id: String,
    mode: Mode,
    expected: Option<Expected>,
) -> Result<Status, String> {
    if matches!(mode, Mode::Publish)
        && expected
            .as_ref()
            .is_none_or(|value| value.target.is_none() || value.target_identity.is_none())
    {
        return Err("请先确认要发布的分支和远端地址。".into());
    }
    background(move || run_project(&app, &id, Some(mode), false, expected)?.context("没有同步结果"))
        .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Edit {
    name: String,
    branch: String,
    target: Option<Target>,
    #[serde(default)]
    expected_identity: Option<TargetIdentity>,
    auto_sync: bool,
    scheduled_branch: Option<String>,
    sync_minutes: u32,
    auto_refresh: bool,
    refresh_minutes: u32,
}

fn verify_expected_identity(
    expected: Option<&TargetIdentity>,
    actual: &TargetIdentity,
) -> Result<()> {
    let Some(expected) = expected else {
        bail!("请重新打开编辑项目核对远端地址后再保存。");
    };
    if expected != actual {
        bail!("远端地址已改变，请重新打开编辑项目核对后再保存。");
    }
    Ok(())
}

fn apply_edit(root: &Path, db: &mut Connection, id: &str, edit: Edit) -> Result<()> {
    let name = edit.name.trim();
    if name.is_empty()
        || !(1..=1440).contains(&edit.sync_minutes)
        || !(1..=1440).contains(&edit.refresh_minutes)
    {
        bail!("请填写项目名称，间隔应在 1 到 1440 分钟之间。");
    }
    if current_branch(root)? != edit.branch {
        bail!("当前分支已改变，请重新打开编辑项目。");
    }
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let mut state = read_state(&tx, id)?;
    let next_scheduled_branch = if edit.auto_sync {
        let branch = edit
            .scheduled_branch
            .or_else(|| state.settings.scheduled_branch.clone())
            .unwrap_or_else(|| edit.branch.clone());
        let enabling = !state.settings.auto_sync;
        if branch.is_empty()
            || (enabling && branch != edit.branch)
            || (branch != edit.branch && state.settings.scheduled_branch.as_deref() != Some(&branch))
        {
            bail!(if enabling {
                "重新启用定时同步时请先检出所选定时分支并核对远端地址，或选择当前分支。"
            } else {
                "请先检出要定时同步的本地分支。"
            });
        }
        Some(branch)
    } else {
        state.settings.scheduled_branch.clone()
    };

    if let Some(target) = edit.target {
        if edit.branch.is_empty() {
            bail!("请先检出本地分支。");
        }
        let keeping_existing_target = state.settings.targets.get(&edit.branch) == Some(&target);
        if keeping_existing_target && !edit.auto_sync && edit.expected_identity.is_none() {
            // Allow saving (e.g. disabling auto-sync) while keeping the existing explicit target
            // untouched when its remote identity is currently unverifiable. Preserve existing
            // confirmed_identities and invalid_targets without forging or clearing confirmation.
        } else {
            verify_remote(root, &target.remote)?;
            git(root, &["check-ref-format", &target.reference()])
                .context("请输入有效的远端分支名称")?;
            let actual = target_identity(root, &target)
                .context("所选远端的地址身份无法核验，请在 Git 中修正远端配置后重试。")?;
            verify_expected_identity(edit.expected_identity.as_ref(), &actual)?;
            state.settings.targets.insert(edit.branch.clone(), target);
            state.settings.invalid_targets.remove(&edit.branch);
            state
                .settings
                .confirmed_identities
                .insert(edit.branch.clone(), actual.fingerprint);
        }
    } else if !edit.branch.is_empty() {
        let scheduled_here =
            edit.auto_sync && next_scheduled_branch.as_deref() == Some(edit.branch.as_str());
        let must_confirm = scheduled_here || state.settings.invalid_targets.contains(&edit.branch);
        if let Some(upstream_target) = git_upstream_target(root, &edit.branch)? {
            if must_confirm {
                let actual = target_identity(root, &upstream_target)
                    .context("当前分支上游远端的地址身份无法核验，请在 Git 中修正后再保存。")?;
                verify_expected_identity(edit.expected_identity.as_ref(), &actual)?;
                state.settings.targets.remove(&edit.branch);
                state.settings.invalid_targets.remove(&edit.branch);
                if scheduled_here {
                    state
                        .settings
                        .confirmed_identities
                        .insert(edit.branch.clone(), actual.fingerprint);
                } else {
                    state.settings.confirmed_identities.remove(&edit.branch);
                }
            } else {
                if let Some(expected) = edit.expected_identity.as_ref() {
                    let actual = target_identity(root, &upstream_target)
                        .context("当前分支上游远端的地址身份无法核验，请重新打开编辑项目核对。")?;
                    if expected != &actual {
                        bail!("远端地址已改变，请重新打开编辑项目核对后再保存。");
                    }
                }
                state.settings.targets.remove(&edit.branch);
                state.settings.invalid_targets.remove(&edit.branch);
                state.settings.confirmed_identities.remove(&edit.branch);
            }
        } else {
            if edit.expected_identity.is_some() {
                bail!("远端地址已改变，请重新打开编辑项目核对后再保存。");
            }
            state.settings.targets.remove(&edit.branch);
            state.settings.invalid_targets.remove(&edit.branch);
            state.settings.confirmed_identities.remove(&edit.branch);
        }
    }

    state.settings.auto_sync = edit.auto_sync;
    state.settings.scheduled_branch = next_scheduled_branch;
    state.settings.sync_minutes = edit.sync_minutes;
    state.settings.auto_refresh = edit.auto_refresh;
    state.settings.refresh_minutes = edit.refresh_minutes;
    let status = local_status(root, &state.settings)?;
    tx.execute("UPDATE repositories SET name=?2 WHERE id=?1", params![id, name])?;
    tx.execute(
        "INSERT INTO repository_state(id,updated,settings,status) VALUES(?1,?2,?3,?4)
         ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,settings=excluded.settings,status=excluded.status",
        params![
            id,
            now(),
            serde_json::to_string(&state.settings)?,
            serde_json::to_string(&status)?
        ],
    )?;
    tx.commit()?;
    Ok(())
}

#[tauri::command]
pub async fn edit_git_project(app: AppHandle, id: String, edit: Edit) -> Result<(), String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let guard = store.claim(&id)?;
        let (_, root) = super::checked_root(&app, &id)?;
        let mut db = super::database(&app)?;
        apply_edit(&root.0, &mut db, &id, edit)?;
        drop(guard);
        notify(&app);
        Ok(())
    })
    .await
}

#[tauri::command]
pub async fn set_git_project_pinned(
    app: AppHandle,
    id: String,
    pinned: bool,
) -> Result<(), String> {
    background(move || {
        super::database(&app)?.execute(
            "INSERT INTO repository_state(id,pinned) VALUES(?1,?2)
             ON CONFLICT(id) DO UPDATE SET pinned=excluded.pinned",
            params![id, pinned],
        )?;
        notify(&app);
        Ok(())
    })
    .await
}

const GIT_SCHEDULER_MAX_CONCURRENCY: usize = 3;

pub(crate) fn start_scheduler(app: AppHandle) -> Result<()> {
    std::thread::Builder::new()
        .name("gogosync-git-scheduler".into())
        .spawn(move || {
            let (wake_tx, wake_rx) = std::sync::mpsc::sync_channel::<()>(1);
            let pool = BoundedSchedulerPool::new(GIT_SCHEDULER_MAX_CONCURRENCY, Some(wake_tx));
            loop {
                let _ = wake_rx.recv_timeout(Duration::from_secs(15));
                if pool.active_count() >= GIT_SCHEDULER_MAX_CONCURRENCY {
                    continue;
                }
                let running_ids: std::collections::HashSet<String> = {
                    let store = app.state::<SyncStore>();
                    let Ok(active) = store.active.lock() else {
                        continue;
                    };
                    active.keys().cloned().collect()
                };
                let Ok(db) = super::database(&app) else {
                    continue;
                };
                let Ok(due_work) = due_schedule_entries(&db, &running_ids, now()) else {
                    continue;
                };
                drop(db);
                let items: Vec<(String, Option<Mode>)> = due_work
                    .into_iter()
                    .map(|work| (work.id, work.mode))
                    .collect();
                dispatch_scheduled_items(
                    &pool,
                    "gogosync-git-project",
                    items,
                    |worker_id, mode, op| {
                        let app_clone = app.clone();
                        Box::new(move || {
                            let _operation = op;
                            match run_project(&app_clone, &worker_id, mode, true, None) {
                                Ok(Some(_)) => DispatchOutcome::Completed,
                                Ok(None) => DispatchOutcome::Deferred,
                                Err(error) => {
                                    eprintln!("[git] 定时任务失败：{error:#}");
                                    DispatchOutcome::Deferred
                                }
                            }
                        })
                    },
                );
            }
        })?;
    Ok(())
}

pub(super) fn overview_with_cache(
    root: &Path,
    state: &ProjectState,
    cache: &mut ReadCache,
) -> Result<serde_json::Value> {
    let (mut local, _) = local_status_with_changes(root, &state.settings, Some(cache))?;
    if let Some(saved) = state.status.as_ref().filter(|saved| {
        local.branch == saved.branch
            && local.head == saved.head
            && local.target == saved.target
            && local.target_identity == saved.target_identity
            && local.remote_error == saved.remote_error
            && local.changed == saved.changed
            && local.staged == saved.staged
            && !matches!(local.phase, Phase::InProgress | Phase::ConfirmTarget)
            && !matches!(saved.phase, Phase::ConfirmTarget)
            && !local.needs_target_confirmation()
    }) {
        local = saved.clone();
    }
    let upstream = git_upstream_target_cached(root, &local.branch, Some(cache))?.map(|target| {
        match target_identity_cached(root, &target, Some(cache)) {
            Ok(identity) => serde_json::json!({
                "target": target,
                "identity": identity,
                "error": serde_json::Value::Null,
            }),
            Err(error) => serde_json::json!({
                "target": target,
                "identity": serde_json::Value::Null,
                "error": format!("{error:#}"),
            }),
        }
    });
    Ok(serde_json::json!({
        "branch": local.branch, "branches": super::branches(root)?, "remotes": remotes_cached(root, cache)?,
        "upstream": upstream, "status": local, "settings": state.settings,
    }))
}

#[cfg(test)]
pub(super) fn overview(root: &Path, state: &ProjectState) -> Result<serde_json::Value> {
    let mut cache = ReadCache::default();
    overview_with_cache(root, state, &mut cache)
}

pub(super) fn after_mutation(root: &Path, db: &mut Connection, id: &str) -> Result<()> {
    let mut state = read_state(db, id)?;
    let _ = persist_invalidated_target(db, id, root, &mut state.settings);
    touch(db, id, local_status(root, &state.settings).ok())
}

pub(super) fn commit_and_sync(
    root: &Path,
    db: &mut Connection,
    id: &str,
    message: String,
    expected_branch: String,
    expected_head: Option<String>,
    expected_index: String,
    expected: Expected,
) -> Result<Status> {
    let mut state = read_state(db, id)?;
    persist_invalidated_target(db, id, root, &mut state.settings)?;
    let current = local_status(root, &state.settings)?;
    if current.branch != expected.branch
        || current.target != expected.target
        || current.target_identity != expected.target_identity
    {
        bail!("当前分支或同步目标已改变，请重新核对改动。");
    }
    if current.needs_target_confirmation() {
        bail!("同步目标无效或身份无法核验，请先在编辑项目中重新确认同步目标，或使用「仅提交」。");
    }
    verify_commit(
        root,
        &state.settings,
        &expected_branch,
        expected_head.as_deref(),
        &expected_index,
    )?;
    super::operation(root, Action::Commit { message })?;
    let mut status = synchronized(root, &state.settings, Mode::Sync, Some(&expected));
    let message = status.message.take();
    status.message = Some(match message {
        Some(message) => format!("提交成功。{message}"),
        None => "提交成功。".into(),
    });
    let status = with_previous(status, state.status);
    save_check(db, id, &status, true)
        .context("提交成功，但无法保存本轮同步状态。可以刷新后核对。")?;
    Ok(status)
}

pub(super) fn index_tree(root: &Path) -> Result<String> {
    // No write-tree here: this fingerprint reads index entries without updating the index.
    use sha2::{Digest, Sha256};
    let staged = git(root, &["ls-files", "--stage", "-z"])?;
    Ok(format!("{:x}", Sha256::digest(staged.as_bytes())))
}

pub(super) fn verify_commit(
    root: &Path,
    settings: &Settings,
    branch: &str,
    expected_head: Option<&str>,
    index: &str,
) -> Result<()> {
    let current = local_status(root, settings)?;
    if matches!(current.phase, Phase::InProgress | Phase::Detached) {
        bail!("请先处理当前 Git 操作并检出分支。");
    }
    if current.branch != branch
        || current.head.as_deref() != expected_head
        || index_tree(root)? != index
    {
        bail!("分支、HEAD 或暂存区已改变，请重新核对改动。");
    }
    if current.staged == 0 {
        bail!("请先暂存本次要提交的文件。");
    }
    Ok(())
}

#[cfg(test)]
mod tests;
