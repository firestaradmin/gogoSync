use super::{
    background, browser_drag, browser_edit, engine, folder::Folder, project_browser, SyncStore,
};
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

pub(crate) mod sync_state;

static REGISTERING: Mutex<()> = Mutex::new(());
static DATABASE_UPGRADE: Mutex<()> = Mutex::new(());

const EVENT: &str = "git-projects-changed";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Repository {
    id: String,
    name: String,
    local_path: String,
    #[serde(flatten)]
    state: sync_state::ProjectState,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AddMode {
    Init,
    Import,
    Clone,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Branch {
    reference: String,
    name: String,
    remote: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Remote {
    name: String,
    url: String,
    identity: Option<sync_state::TargetIdentity>,
}

#[derive(Serialize)]
struct Change {
    path: String,
    index: char,
    worktree: char,
}

#[derive(Serialize)]
struct Commit {
    hash: String,
    parents: Vec<String>,
    date: String,
    author: String,
    subject: String,
    refs: Vec<CommitRef>,
}

#[derive(Clone, Serialize)]
struct CommitRef {
    name: String,
    kind: &'static str,
}

#[derive(Serialize)]
struct CommitFile {
    path: String,
    status: String,
}

fn validate_hash(hash: &str) -> Result<()> {
    if !matches!(hash.len(), 40 | 64) || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        bail!("无效的提交 ID");
    }
    Ok(())
}

fn commit_files(root: &Path, hash: &str) -> Result<Vec<CommitFile>> {
    validate_hash(hash)?;
    let output = git(
        root,
        &[
            "show",
            "--format=",
            "--name-status",
            "-z",
            "--no-renames",
            "--diff-merges=first-parent",
            "--no-ext-diff",
            "--no-textconv",
            hash,
            "--",
        ],
    )?;
    let mut fields = output.split_terminator('\0');
    let mut files = Vec::new();
    while let Some(status) = fields.next() {
        files.push(CommitFile {
            status: status.into(),
            path: fields.next().context("无法读取提交文件路径")?.into(),
        });
    }
    Ok(files)
}

fn history(
    root: &Path,
    state: &sync_state::ProjectState,
    reference: &str,
    offset: u32,
) -> Result<Vec<Commit>> {
    use std::collections::HashMap;
    let mut refs: HashMap<String, Vec<CommitRef>> = HashMap::new();
    let tips = run(root, &["show-ref", "--dereference"], true)?;
    let mut tags = HashMap::new();
    for (hash, name) in tips.lines().filter_map(|line| line.split_once(' ')) {
        if let Some(name) = name.strip_prefix("refs/tags/") {
            let name = name.strip_suffix("^{}").unwrap_or(name);
            tags.insert(name, hash);
        } else if let Some(name) = name.strip_prefix("refs/heads/") {
            refs.entry(hash.into()).or_default().push(CommitRef {
                name: name.into(),
                kind: "local",
            });
        } else if let Some(name) = name.strip_prefix("refs/remotes/") {
            if !name.ends_with("/HEAD") {
                refs.entry(hash.into()).or_default().push(CommitRef {
                    name: name.into(),
                    kind: "remote",
                });
            }
        }
    }
    for (name, hash) in tags {
        refs.entry(hash.into()).or_default().push(CommitRef {
            name: name.into(),
            kind: "tag",
        });
    }
    let mut revisions = Vec::new();
    if let Some(head) = sync_state::head(root) {
        refs.entry(head.clone()).or_default().insert(
            0,
            CommitRef {
                name: "HEAD".into(),
                kind: "head",
            },
        );
        if reference.is_empty() {
            revisions.push(head);
        }
    }
    if let Some((hash, name)) = sync_state::history_target(root, state)? {
        let entries = refs.entry(hash.clone()).or_default();
        let badge = format!("{name} ↑");
        entries.retain(|entry| entry.kind != "remote" || entry.name != name);
        entries.insert(
            0,
            CommitRef {
                name: badge,
                kind: "remote",
            },
        );
        if reference.is_empty() && !revisions.contains(&hash) {
            revisions.push(hash);
        }
    }
    if !reference.is_empty() {
        if !branches(root)?
            .iter()
            .any(|branch| branch.reference == reference)
        {
            bail!("该分支已不存在");
        }
        revisions.push(
            git(
                root,
                &["rev-parse", "--verify", &format!("{reference}^{{commit}}")],
            )?
            .trim()
            .into(),
        );
    }
    if revisions.is_empty() {
        return Ok(Vec::new());
    }
    let skip = format!("--skip={offset}");
    let mut args = vec![
        "log",
        "-z",
        "--topo-order",
        "-n",
        "40",
        &skip,
        "--format=%H%x00%P%x00%aI%x00%an%x00%s",
    ];
    args.extend(revisions.iter().map(String::as_str));
    args.push("--");
    let log = git(root, &args)?;
    let fields: Vec<_> = log.split_terminator('\0').collect();
    Ok(fields
        .chunks_exact(5)
        .map(|fields| Commit {
            hash: fields[0].into(),
            parents: fields[1].split_whitespace().map(str::to_owned).collect(),
            date: fields[2].into(),
            author: fields[3].into(),
            subject: fields[4].into(),
            refs: refs.remove(fields[0]).unwrap_or_default(),
        })
        .collect())
}

fn database(app: &AppHandle) -> Result<Connection> {
    let directory = app.path().app_data_dir()?;
    fs::create_dir_all(&directory)?;
    let db = Connection::open(directory.join("git-projects.sqlite3"))?;
    initialize(&db)?;
    Ok(db)
}

fn initialize(db: &Connection) -> Result<()> {
    db.busy_timeout(std::time::Duration::from_secs(5))?;
    db.pragma_update(None, "foreign_keys", true)?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS repositories (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, root TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS repository_state (
        id TEXT PRIMARY KEY REFERENCES repositories(id) ON DELETE CASCADE,
        settings TEXT NOT NULL DEFAULT '{}', pinned INTEGER NOT NULL DEFAULT 0,
        updated INTEGER NOT NULL DEFAULT 0, last_attempt INTEGER, status TEXT, last_check INTEGER
    )",
    )?;
    let _upgrade = DATABASE_UPGRADE.lock().map_err(|_| anyhow::anyhow!("Git 状态库升级不可用"))?;
    if db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? < 2 {
        db.execute_batch("CREATE TABLE IF NOT EXISTS credential_cleanup(id INTEGER PRIMARY KEY CHECK(id=1), phase INTEGER NOT NULL); INSERT OR IGNORE INTO credential_cleanup VALUES(1,0);")?;
        db.pragma_update(None, "secure_delete", true)?;
        // Persist logical invalidation separately from physical cleanup. A retry
        // must not clear safe states created after the first invalidation.
        let transaction = db.unchecked_transaction()?;
        // Acquire a write lock before reading the phase for cross-process safety.
        transaction.execute("UPDATE credential_cleanup SET phase=phase WHERE id=1", [])?;
        let phase: i64 = transaction.query_row("SELECT phase FROM credential_cleanup WHERE id=1", [], |row| row.get(0))?;
        if phase == 0 {
            let settings = transaction.prepare("SELECT id,settings FROM repository_state")?.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
            for (id, json) in settings {
                transaction.execute("UPDATE repository_state SET status=NULL,settings=?2 WHERE id=?1", params![id, sync_state::sanitized_settings(&json)?])?;
            }
            transaction.execute("UPDATE credential_cleanup SET phase=1 WHERE id=1", [])?;
        }
        transaction.commit()?;
        db.execute_batch("VACUUM;")?;
        let (busy, frames, checkpointed): (i64, i64, i64) = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
        if !matches!((busy, frames, checkpointed), (0, 0, 0) | (0, -1, -1)) {
            bail!("Git 状态库凭据清理尚未完成，请关闭占用数据库的程序后重试。");
        }
        db.execute_batch("BEGIN IMMEDIATE; UPDATE credential_cleanup SET phase=2 WHERE id=1; PRAGMA user_version=2; COMMIT;")?;
    }
    Ok(())
}

fn repository(app: &AppHandle, id: &str) -> Result<(Repository, String)> {
    let db = database(app)?;
    let (name, local_path, root) = db
        .query_row(
            "SELECT name, path, root FROM repositories WHERE id = ?1",
            [id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .context("找不到此 Git 项目")?;
    Ok((
        Repository {
            id: id.into(),
            name,
            local_path,
            state: sync_state::read_state(&db, id)?,
        },
        root,
    ))
}

fn run(path: &Path, args: &[&str], allow_differences: bool) -> Result<String> {
    let mut command = Command::new("git");
    command
        .current_dir(path)
        .args([
            "--no-pager",
            "--literal-pathspecs",
            "-c",
            "protocol.ext.allow=never",
            "-c",
            "color.ui=false",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "submodule.recurse=false",
            "-c",
            "http.lowSpeedLimit=1",
            "-c",
            "http.lowSpeedTime=30",
        ])
        .args(args)
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env("GIT_GRAFT_FILE", if cfg!(windows) { "NUL" } else { "/dev/null" })
        .env("LC_ALL", "C");
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
        "GIT_NAMESPACE",
    ] {
        command.env_remove(key);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let output = command.output().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            anyhow::anyhow!("找不到 Git。请安装 Git 并将其加入 PATH，然后重新打开应用。")
        } else {
            anyhow::Error::new(error).context("无法运行 Git")
        }
    })?;
    if !output.status.success() && !(allow_differences && output.status.code() == Some(1)) {
        // Git, helpers and hooks may echo credential-bearing URLs verbatim.
        // Keep raw diagnostics inside this process; never send them over IPC.
        bail!("Git 操作失败，请在 Git 中核对配置、凭据和仓库状态后重试。");
    }
    String::from_utf8(output.stdout).context("Git 输出不是有效 UTF-8，无法安全处理")
}

fn single_record(output: &str) -> Result<&str> {
    let value = output.strip_suffix('\n').context("Git 地址记录缺少结束符")?;
    if value.is_empty() || value.contains(['\n', '\r', '\0']) {
        bail!("Git 地址必须恰有一条可安全解释的记录");
    }
    Ok(value)
}

fn remote_addresses(root: &Path, remote: &str) -> Result<(String, String)> {
    verify_remote(root, remote)?;
    let fetch = git(root, &["remote", "get-url", "--all", "--", remote])?;
    let push = git(root, &["remote", "get-url", "--push", "--all", "--", remote])?;
    Ok((single_record(&fetch)?.into(), single_record(&push)?.into()))
}

fn git(path: &Path, args: &[&str]) -> Result<String> {
    run(path, args, false)
}

fn worktree(path: &Path) -> Result<PathBuf> {
    let output = git(path, &["rev-parse", "--show-toplevel"])?;
    fs::canonicalize(output.trim_end_matches(['\r', '\n'])).context("无法定位 Git 工作区")
}

fn checked_root(app: &AppHandle, id: &str) -> Result<(Repository, Folder)> {
    let (repo, saved) = repository(app, id)?;
    let root = engine::local_path(&repo.local_path)?;
    if root.0 != Path::new(&saved) || worktree(&root.0)? != root.0 {
        bail!("原 Git 工作区已移动或不可用");
    }
    Ok((repo, root))
}

enum ParsedRemote {
    LocalPath(String),
    Uri { display: String, has_sensitive: bool },
    Scp { display: String },
}

const RESERVED_URI_SCHEMES: &[&str] = &[
    "http",
    "https",
    "ssh",
    "git",
    "file",
    "ftp",
    "ftps",
    "sftp",
    "mailto",
    "data",
    "javascript",
    "vbscript",
    "about",
    "blob",
    "urn",
    "tel",
    "ext",
    "fd",
    "hg",
    "bzr",
    "svn",
    "rsync",
];

fn valid_scp_host(host: &str, allow_reserved_scheme: bool) -> bool {
    if host.is_empty()
        || !host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b))
        || host
            .split('.')
            .any(|label| label.is_empty() || label.starts_with('-') || label.ends_with('-'))
    {
        return false;
    }
    if !allow_reserved_scheme {
        if host.len() == 1 && host.as_bytes()[0].is_ascii_alphabetic() {
            return false;
        }
        if RESERVED_URI_SCHEMES
            .iter()
            .any(|scheme| host.eq_ignore_ascii_case(scheme))
        {
            return false;
        }
    }
    true
}

fn parse_remote_address(url: &str) -> Option<ParsedRemote> {
    if url.trim().is_empty() || url.chars().any(char::is_control) {
        return None;
    }
    if Path::new(url).is_absolute() {
        return Some(ParsedRemote::LocalPath(url.to_owned()));
    }
    if url.contains("://") {
        if url.bytes().next().is_some_and(|b| b <= 0x20)
            || url.bytes().last().is_some_and(|b| b <= 0x20)
        {
            return None;
        }
        let mut parsed = reqwest::Url::parse(url).ok()?;
        let prefix = format!("{}://", parsed.scheme());
        if !url
            .get(..prefix.len())
            .is_some_and(|start| start.eq_ignore_ascii_case(&prefix))
            || !matches!(parsed.scheme(), "http" | "https" | "ssh" | "git" | "file")
            || parsed.cannot_be_a_base()
            || (parsed.scheme() != "file" && parsed.host_str().is_none())
        {
            return None;
        }
        let has_sensitive = !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || url.contains(['?', '#']);
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        parsed.set_query(None);
        parsed.set_fragment(None);
        return Some(ParsedRemote::Uri {
            display: parsed.into(),
            has_sensitive,
        });
    }
    if url.contains("::") {
        return None;
    }
    if let Some((authority, path)) = url.split_once(':') {
        if path.trim().is_empty() || path.contains([':', '?', '#', '@']) {
            return None;
        }
        let host = if let Some((user, host)) = authority.split_once('@') {
            if user.is_empty()
                || user.starts_with('-')
                || !user
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                || !valid_scp_host(host, true)
            {
                return None;
            }
            host
        } else {
            if !valid_scp_host(authority, false) {
                return None;
            }
            authority
        };
        return Some(ParsedRemote::Scp {
            display: format!("{host}:{path}"),
        });
    }
    if !url.contains(['@', '?', '#']) {
        return Some(ParsedRemote::LocalPath(url.to_owned()));
    }
    None
}

fn remote_url(value: &str) -> Result<&str> {
    if value.trim().is_empty() || value.chars().any(char::is_control) {
        bail!("请输入有效的 Git 远端地址");
    }
    match parse_remote_address(value) {
        Some(ParsedRemote::Uri {
            has_sensitive: true,
            ..
        }) => {
            bail!("地址不可包含用户名、密码、查询或片段；请通过 Git 配置认证。");
        }
        Some(_) => Ok(value),
        None => bail!("应用仅支持本地路径、标准 Git/SSH/HTTP 地址；其他地址请在 Git 中配置。"),
    }
}

fn clean_remote_url(url: &str) -> String {
    display_remote_url(url).unwrap_or_else(|| "[无法安全显示的 Git 地址]".into())
}

fn display_remote_url(url: &str) -> Option<String> {
    match parse_remote_address(url)? {
        ParsedRemote::LocalPath(path) => Some(path),
        ParsedRemote::Uri { display, .. } | ParsedRemote::Scp { display } => Some(display),
    }
}

fn branches(root: &Path) -> Result<Vec<Branch>> {
    Ok(git(
        root,
        &[
            "for-each-ref",
            "--format=%(refname)%09%(symref)",
            "refs/heads",
            "refs/remotes",
        ],
    )?
    .lines()
    .filter_map(|line| {
        let (reference, target) = line.split_once('\t')?;
        if !target.is_empty() {
            return None;
        }
        let remote = reference.starts_with("refs/remotes/");
        let name = reference.strip_prefix(if remote {
            "refs/remotes/"
        } else {
            "refs/heads/"
        })?;
        Some(Branch {
            reference: reference.into(),
            name: name.into(),
            remote,
        })
    })
    .collect())
}

fn changes(root: &Path) -> Result<Vec<Change>> {
    changes_for(root, None)
}

fn changes_for(root: &Path, path: Option<&str>) -> Result<Vec<Change>> {
    let mut args = vec![
        "status",
        "--porcelain=v1",
        "-z",
        "--no-renames",
        "--untracked-files=all",
        "--ignore-submodules=none",
    ];
    if let Some(path) = path {
        args.extend(["--", path]);
    }
    Ok(git(root, &args)?
        .split_terminator('\0')
        .filter_map(|entry| {
            let prefix = entry.as_bytes().get(..3)?;
            Some(Change {
                path: entry.get(3..)?.into(),
                index: prefix[0] as char,
                worktree: prefix[1] as char,
            })
        })
        .collect())
}

fn current_branch(root: &Path) -> Result<String> {
    Ok(run(root, &["symbolic-ref", "-q", "HEAD"], true)?
        .trim_end_matches(['\r', '\n'])
        .strip_prefix("refs/heads/")
        .unwrap_or_default()
        .to_owned())
}

fn remotes(root: &Path) -> Result<Vec<Remote>> {
    git(root, &["remote"])?
        .lines()
        .filter(|name| safe_remote_name(name))
        .map(|name| {
            let identity = sync_state::remote_identity(root, name).ok();
            let url = identity
                .as_ref()
                .map(|value| value.fetch_url.clone())
                .unwrap_or_else(|| "[无法安全显示的 Git 地址]".into());
            Ok(Remote {
                name: name.into(),
                url,
                identity,
            })
        })
        .collect()
}

#[tauri::command]
pub async fn list_git_projects(app: AppHandle) -> Result<Vec<Repository>, String> {
    background(move || sync_state::list(&app, &database(&app)?)).await
}

#[tauri::command]
pub async fn add_git_project(
    app: AppHandle,
    mode: AddMode,
    name: String,
    directory: PathBuf,
    url: Option<String>,
) -> Result<Repository, String> {
    background(move || {
        let _registration = REGISTERING
            .try_lock()
            .map_err(|_| anyhow::anyhow!("已有 Git 项目正在添加"))?;
        if !directory.is_absolute() || !directory.is_dir() {
            bail!("请选择现有的本地目录");
        }
        let name = name.trim();
        let path = if matches!(mode, AddMode::Clone) {
            engine::validate_segment(name)?;
            let destination = directory.join(name);
            if destination.symlink_metadata().is_ok() {
                bail!("同名路径已存在，请更换仓库名称");
            }
            git(
                &directory,
                &[
                    "clone",
                    "--",
                    remote_url(url.as_deref().unwrap_or_default())?,
                    name,
                ],
            )?;
            destination
        } else {
            if matches!(mode, AddMode::Init) {
                if worktree(&directory).is_ok() || directory.join(".git").symlink_metadata().is_ok()
                {
                    bail!("此目录已属于 Git 工作区，请通过「导入本地」添加仓库根目录");
                }
                git(&directory, &["init"])?;
            }
            directory
        };
        let root = worktree(&path)?;
        if fs::canonicalize(&path)? != root {
            bail!("请选择 Git 仓库的工作区根目录");
        }
        let name = if name.is_empty() {
            path.file_name()
                .and_then(|value| value.to_str())
                .unwrap_or("Git 仓库")
        } else {
            name
        };
        let repo = Repository {
            id: format!("git-{}", uuid::Uuid::new_v4()),
            name: name.into(),
            local_path: path.to_str().context("目录路径需要使用 Unicode")?.into(),
            state: sync_state::ProjectState::default(),
        };
        let db = database(&app)?;
        if db.execute(
            "INSERT OR IGNORE INTO repositories(id,name,path,root) VALUES (?1, ?2, ?3, ?4)",
            params![
                repo.id,
                repo.name,
                repo.local_path,
                root.to_str().context("目录路径需要使用 Unicode")?
            ],
        )? == 0
        {
            bail!("此工作区已添加");
        }
        sync_state::touch(
            &db,
            &repo.id,
            sync_state::local_status(&root, &repo.state.settings).ok(),
        )?;
        sync_state::notify(&app);
        Ok(repo)
    })
    .await
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Read {
    Overview,
    History { reference: String, offset: u32 },
    Changes,
    Diff { path: String, staged: bool },
    CommitFiles { hash: String },
    CommitDiff { hash: String, path: Option<String> },
}

fn checked_diff(root: &Path, path: &str, staged: bool) -> Result<String> {
    let change = changes_for(root, Some(path))?
        .into_iter()
        .find(|entry| entry.path == path)
        .context("该文件已无变更")?;
    if change.index == '?' {
        return run(
            root,
            &[
                "diff",
                "--no-index",
                "--no-ext-diff",
                "--no-textconv",
                "--",
                "/dev/null",
                path,
            ],
            true,
        );
    }
    let mut args = vec!["diff", "--no-ext-diff", "--no-textconv"];
    if staged {
        args.push("--cached");
    }
    args.extend(["--", path]);
    git(root, &args)
}

fn diff_preview(diff: String) -> serde_json::Value {
    let mut chars = diff.chars();
    let text: String = chars.by_ref().take(160_000).collect();
    serde_json::json!({"text": text, "truncated": chars.next().is_some()})
}

#[tauri::command]
pub async fn read_git_project(
    app: AppHandle,
    id: String,
    request: Read,
) -> Result<serde_json::Value, String> {
    background(move || {
        let (mut repo, root) = checked_root(&app, &id)?;
        let root = root.0.as_path();
        if matches!(request, Read::Overview | Read::Changes) {
            if let Some((branch, target)) =
                sync_state::observed_invalid_explicit_target(root, &repo.state.settings)?
            {
                let store = app.state::<SyncStore>();
                let claimed = store.try_claim(&id, true)?;
                if let Some(_guard) = claimed {
                    let mut db = database(&app)?;
                    if let Some(updated) = sync_state::persist_observed_invalidation(
                        &mut db, &id, root, &branch, &target,
                    )? {
                        repo.state.settings = updated;
                        sync_state::notify(&app);
                    } else {
                        repo.state = sync_state::read_state(&db, &id)?;
                    }
                }
            }
        }
        Ok(match request {
            Read::Overview => sync_state::overview(root, &repo.state)?,
            Read::History { reference, offset } => {
                serde_json::to_value(history(root, &repo.state, &reference, offset)?)?
            }
            Read::Changes => {
                let index = sync_state::index_tree(root)?;
                let status = sync_state::local_status(root, &repo.state.settings)?;
                let changes = changes(root)?;
                if index != sync_state::index_tree(root)? {
                    bail!("暂存区正在变化，请刷新后核对改动。");
                }
                serde_json::json!({
                    "changes": changes, "status": status, "index": index,
                })
            }
            Read::Diff { path, staged } => diff_preview(checked_diff(root, &path, staged)?),
            Read::CommitFiles { hash } => serde_json::to_value(commit_files(root, &hash)?)?,
            Read::CommitDiff { hash, path } => {
                validate_hash(&hash)?;
                let mut args = vec![
                    "show",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--diff-merges=first-parent",
                    "--format=fuller",
                    &hash,
                    "--",
                ];
                if let Some(path) = path.as_deref() {
                    if !commit_files(root, &hash)?
                        .iter()
                        .any(|entry| entry.path == path)
                    {
                        bail!("该文件不在此提交中");
                    }
                    args.push(path);
                }
                diff_preview(git(root, &args)?)
            }
        })
    })
    .await
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    Remove,
    AddRemote {
        name: String,
        url: String,
    },
    Fetch {
        remote: String,
    },
    Pull {
        remote: String,
        branch: String,
    },
    Push {
        remote: String,
        branch: String,
    },
    Switch {
        reference: String,
    },
    Stage {
        path: String,
    },
    Unstage {
        path: String,
    },
    Commit {
        message: String,
    },
    #[serde(rename_all = "camelCase")]
    CommitReviewed {
        message: String,
        expected_branch: String,
        expected_head: Option<String>,
        expected_index: String,
        expected: Option<sync_state::Expected>,
        sync: bool,
    },
}

fn operation(root: &Path, action: Action) -> Result<()> {
    match action {
        Action::Remove | Action::CommitReviewed { .. } => unreachable!(),
        Action::AddRemote { name, url } => {
            let name = name.trim();
            if !safe_remote_name(name) {
                bail!("远端名称仅支持字母、数字及 . _ - /，且不能以 - 开头。");
            }
            git(root, &["remote", "add", "--", name, remote_url(&url)?])?;
        }
        Action::Fetch { remote } => {
            verify_remote(root, &remote)?;
            sync_state::fetch_tracking(root, &remote)?;
        }
        Action::Pull {
            ref remote,
            ref branch,
        }
        | Action::Push {
            ref remote,
            ref branch,
        } => {
            verify_remote(root, remote)?;
            if branch.is_empty() || current_branch(root)? != *branch {
                bail!("当前检出的分支已改变，请刷新后重试");
            }
            let reference = format!("refs/heads/{branch}");
            if matches!(action, Action::Pull { .. }) {
                git(
                    root,
                    &[
                        "pull",
                        "--ff-only",
                        "--no-rebase",
                        "--no-autostash",
                        "--",
                        remote,
                        &reference,
                    ],
                )?;
            } else {
                git(
                    root,
                    &[
                        "push",
                        "--no-mirror",
                        "--no-follow-tags",
                        "--",
                        remote,
                        &format!("{reference}:{reference}"),
                    ],
                )?;
            }
        }
        Action::Switch { reference } => {
            let list = branches(root)?;
            let branch = list
                .iter()
                .find(|branch| !branch.remote && branch.reference == reference)
                .context("请选择已有的本地分支")?;
            git(root, &["switch", "--no-guess", "--", &branch.name])?;
        }
        Action::Stage { path } => {
            if !changes_for(root, Some(&path))?
                .iter()
                .any(|entry| entry.path == path)
            {
                bail!("该文件已无变更");
            }
            git(root, &["add", "-A", "--", &path])?;
        }
        Action::Unstage { path } => {
            if !changes_for(root, Some(&path))?
                .iter()
                .any(|entry| entry.path == path && !matches!(entry.index, ' ' | '?'))
            {
                bail!("该文件没有已暂存变更");
            }
            if git(root, &["rev-parse", "--verify", "HEAD"]).is_ok() {
                git(root, &["restore", "--staged", "--", &path])?;
            } else {
                git(root, &["rm", "--cached", "--", &path])?;
            }
        }
        Action::Commit { message } => {
            if message.trim().is_empty() {
                bail!("请输入提交说明");
            }
            git(root, &["commit", "-m", message.trim()])?;
        }
    }
    Ok(())
}

fn verify_remote(root: &Path, remote: &str) -> Result<()> {
    if !safe_remote_name(remote) || !git(root, &["remote"])?.lines().any(|name| name == remote) {
        bail!("请选择已配置的远端");
    }
    Ok(())
}

fn safe_remote_name(name: &str) -> bool {
    !name.is_empty() && name != "." && !name.starts_with('-')
        && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-/".contains(&byte))
}

#[tauri::command]
pub async fn manage_git_project(
    app: AppHandle,
    id: String,
    action: Action,
) -> Result<Option<sync_state::Status>, String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let guard = store.claim(&id)?;
        sync_state::notify(&app);
        let result = (|| {
            let mut db = database(&app)?;
            if matches!(action, Action::Remove) {
                db.execute("DELETE FROM repositories WHERE id = ?1", [&id])?;
                return Ok(None);
            }
            let (repo, root) = checked_root(&app, &id)?;
            let root = &root.0;
            let common = git_metadata(root)?.lock_key();
            let _repository_guard = store.claim(&common)?;
            match action {
                Action::CommitReviewed {
                    message,
                    expected_branch,
                    expected_head,
                    expected_index,
                    expected,
                    sync: true,
                } => {
                    return sync_state::commit_and_sync(
                        root,
                        &mut db,
                        &id,
                        message,
                        expected_branch,
                        expected_head,
                        expected_index,
                        expected.context("请重新打开提交确认框核对同步目标。")?,
                    )
                    .map(Some)
                }
                Action::CommitReviewed {
                    message,
                    expected_branch,
                    expected_head,
                    expected_index,
                    sync: false,
                    ..
                } => {
                    sync_state::verify_commit(
                        root,
                        &repo.state.settings,
                        &expected_branch,
                        expected_head.as_deref(),
                        &expected_index,
                    )?;
                    operation(root, Action::Commit { message })?;
                }
                Action::Commit { .. } | Action::Pull { .. } | Action::Push { .. } => {
                    bail!("请从同步或提交界面选择操作。")
                }
                action => operation(root, action)?,
            }
            sync_state::after_mutation(root, &mut db, &id)?;
            Ok(None)
        })();
        drop(guard);
        sync_state::notify(&app);
        result
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileAction {
    List,
    Preview,
    Open,
    Reveal,
}

#[tauri::command]
pub async fn git_project_file(
    app: AppHandle,
    id: String,
    path: Vec<String>,
    action: FileAction,
) -> Result<serde_json::Value, String> {
    background(move || {
        let (repo, root) = checked_root(&app, &id)?;
        let metadata = git_metadata(&root.0)?;
        let resolved = project_browser::resolve(&root, &path)?;
        metadata.check(&resolved, false)?;
        Ok(match action {
            FileAction::List => {
                let mut entries = project_browser::list(&root, &path)?;
                entries.retain(|entry| metadata.check(&resolved.join(&entry.name), false).is_ok());
                annotate_files(&root.0, &path, &mut entries)?;
                serde_json::to_value(entries)?
            }
            FileAction::Preview => serde_json::to_value(project_browser::preview(&root, &path)?)?,
            FileAction::Open => {
                if !resolved.is_dir() {
                    bail!("请选择文件夹");
                }
                super::open_directory(
                    &Path::new(&repo.local_path).join(path.iter().collect::<PathBuf>()),
                )?;
                serde_json::Value::Null
            }
            FileAction::Reveal => {
                if !resolved.is_file() {
                    bail!("请选择普通文件");
                }
                tauri_plugin_opener::reveal_item_in_dir(resolved)?;
                serde_json::Value::Null
            }
        })
    })
    .await
}

struct GitMetadata(Vec<PathBuf>);

impl GitMetadata {
    fn lock_key(&self) -> String {
        format!("git-common:{}", self.0[1].display())
    }

    fn check(&self, path: &Path, subtree: bool) -> Result<()> {
        if self
            .0
            .iter()
            .any(|dir| path.starts_with(dir) || (subtree && dir.starts_with(path)))
        {
            bail!("无法在文件整理中操作 Git 元数据。");
        }
        Ok(())
    }

    fn check_edit(&self, root: &Folder, edit: &browser_edit::Edit) -> Result<()> {
        use browser_edit::Edit::*;
        let check =
            |path: &[String], subtree| self.check(&project_browser::resolve(root, path)?, subtree);
        match edit {
            Create { directory, .. } => check(directory, false)?,
            Rename { path, .. } => check(path, true)?,
            Transfer {
                sources, directory, ..
            } => {
                check(directory, false)?;
                for path in sources {
                    check(path, true)?;
                }
            }
            Delete { sources } => {
                for path in sources {
                    check(path, true)?;
                }
            }
            Import {
                paths, directory, ..
            } => {
                check(directory, false)?;
                for path in paths {
                    self.check(&fs::canonicalize(path)?, true)?;
                }
            }
        }
        Ok(())
    }
}

fn git_metadata(root: &Path) -> Result<GitMetadata> {
    let paths = git(
        root,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-dir",
            "--git-common-dir",
        ],
    )?;
    let paths = paths
        .lines()
        .map(fs::canonicalize)
        .collect::<std::io::Result<Vec<_>>>()?;
    anyhow::ensure!(paths.len() == 2, "无法定位 Git 元数据。");
    Ok(GitMetadata(paths))
}

fn annotate_files(
    root: &Path,
    path: &[String],
    entries: &mut [project_browser::BrowseEntry],
) -> Result<()> {
    use std::collections::HashMap;
    let directory = path.join("/");
    let changes = changes_for(root, (!directory.is_empty()).then_some(&directory))?;
    let prefix = if directory.is_empty() {
        String::new()
    } else {
        format!("{directory}/")
    };
    let mut by_name = HashMap::new();
    for change in &changes {
        let Some(relative) = change.path.strip_prefix(&prefix) else {
            continue;
        };
        if let Some((name, _)) = relative.split_once('/') {
            by_name.insert(name, "含改动");
        } else {
            let status = match (change.index, change.worktree) {
                ('?', _) => "未跟踪",
                (' ', _) => "有改动",
                (_, ' ') => "已暂存",
                _ => "暂存及改动",
            };
            by_name.insert(relative, status);
        }
    }
    for entry in entries {
        entry.git_status = by_name.get(entry.name.as_str()).copied();
    }
    Ok(())
}

#[tauri::command]
pub async fn edit_git_project_files(
    app: AppHandle,
    id: String,
    edit: browser_edit::Edit,
) -> Result<(), String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let guard = store.claim(&id)?;
        let (_, root) = checked_root(&app, &id)?;
        let metadata = git_metadata(&root.0)?;
        let common = metadata.lock_key();
        let repository_guard = store.claim(&common)?;
        metadata.check_edit(&root, &edit)?;
        let result = super::operation_progress(&app, &id, "preparing", None, |progress| {
            browser_edit::apply(&root, edit, Some(progress))
        });
        let updated =
            database(&app).and_then(|mut db| sync_state::after_mutation(&root.0, &mut db, &id));
        drop(repository_guard);
        drop(guard);
        sync_state::notify(&app);
        result.and(updated)
    })
    .await
}

#[tauri::command]
pub async fn drag_git_project_files(
    window: tauri::WebviewWindow,
    id: String,
    paths: Vec<Vec<String>>,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let app = window.app_handle().clone();
        background(move || {
            let store = app.state::<SyncStore>();
            let _guard = store.claim(&id)?;
            let (_, root) = checked_root(&app, &id)?;
            let paths = browser_edit::sources(&root, &paths)?;
            let metadata = git_metadata(&root.0)?;
            let common = metadata.lock_key();
            let _repository_guard = store.claim(&common)?;
            for path in &paths {
                metadata.check(path, true)?;
                browser_edit::check_contents(path)?;
            }
            let (send, receive) = std::sync::mpsc::sync_channel(1);
            let source = window.clone();
            window.run_on_main_thread(move || {
                let _ = send.send(browser_drag::drag(&source, &paths));
            })?;
            receive.recv().context("Windows 拖放未完成")?
        })
        .await
    }
    #[cfg(not(windows))]
    {
        let _ = (window, id, paths);
        Err("拖出到系统文件管理器目前仅支持 Windows".into())
    }
}

#[cfg(test)]
#[test]
fn stages_and_syncs_commits_between_worktrees() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let local = temp.path().join("local");
    let remote = temp.path().join("remote.git");
    let other = temp.path().join("other");
    fs::create_dir(&local)?;
    fs::create_dir(&remote)?;
    git(&local, &["init", "--initial-branch=main"])?;
    git(&remote, &["init", "--bare", "--initial-branch=main"])?;
    let path = "file [1].txt";
    fs::write(local.join(path), "first\n")?;
    assert!(checked_diff(&local, path, false)?.contains("+first"));
    operation(&local, Action::Stage { path: path.into() })?;
    operation(&local, Action::Unstage { path: path.into() })?;
    assert_eq!(changes(&local)?[0].index, '?');
    operation(&local, Action::Stage { path: path.into() })?;
    assert!(checked_diff(&local, path, true)?.contains("+first"));
    for (key, value) in [
        ("user.name", "Test"),
        ("user.email", "test@example.invalid"),
        ("commit.gpgsign", "false"),
    ] {
        git(&local, &["config", key, value])?;
    }
    operation(
        &local,
        Action::Commit {
            message: "first".into(),
        },
    )?;
    operation(
        &local,
        Action::AddRemote {
            name: "origin".into(),
            url: remote.to_str().unwrap().into(),
        },
    )?;
    operation(
        &local,
        Action::Push {
            remote: "origin".into(),
            branch: "main".into(),
        },
    )?;
    git(
        temp.path(),
        &[
            "clone",
            "--",
            remote.to_str().unwrap(),
            other.to_str().unwrap(),
        ],
    )?;
    for (key, value) in [
        ("user.name", "Test"),
        ("user.email", "test@example.invalid"),
        ("commit.gpgsign", "false"),
    ] {
        git(&other, &["config", key, value])?;
    }
    fs::write(other.join(path), "second\n")?;
    operation(&other, Action::Stage { path: path.into() })?;
    operation(
        &other,
        Action::Commit {
            message: "second".into(),
        },
    )?;
    operation(
        &other,
        Action::Push {
            remote: "origin".into(),
            branch: "main".into(),
        },
    )?;
    operation(
        &local,
        Action::Pull {
            remote: "origin".into(),
            branch: "main".into(),
        },
    )?;
    assert_eq!(fs::read_to_string(local.join(path))?.trim_end(), "second");
    git(&local, &["branch", "example"])?;
    operation(
        &local,
        Action::Switch {
            reference: "refs/heads/example".into(),
        },
    )?;
    assert_eq!(current_branch(&local)?, "example");
    let history = git(
        &local,
        &["log", "-z", "--format=%H%x00%aI%x00%an%x00%s", "HEAD", "--"],
    )?;
    let fields = history.split_terminator('\0').collect::<Vec<_>>();
    assert_eq!(fields.len(), 8);
    assert_eq!(fields[3], "second");
    assert_eq!(fields[7], "first");
    Ok(())
}
