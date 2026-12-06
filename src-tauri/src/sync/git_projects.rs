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

static REGISTERING: Mutex<()> = Mutex::new(());

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Repository {
    id: String,
    name: String,
    local_path: String,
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
struct Remote {
    name: String,
    url: String,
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
    date: String,
    author: String,
    subject: String,
}

fn database(app: &AppHandle) -> Result<Connection> {
    let directory = app.path().app_data_dir()?;
    fs::create_dir_all(&directory)?;
    let db = Connection::open(directory.join("git-projects.sqlite3"))?;
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS repositories (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, root TEXT NOT NULL UNIQUE
    )",
    )?;
    Ok(db)
}

fn repository(app: &AppHandle, id: &str) -> Result<(Repository, String)> {
    database(app)?
        .query_row(
            "SELECT name, path, root FROM repositories WHERE id = ?1",
            [id],
            |row| {
                Ok((
                    Repository {
                        id: id.into(),
                        name: row.get(0)?,
                        local_path: row.get(1)?,
                    },
                    row.get(2)?,
                ))
            },
        )
        .context("找不到此 Git 项目")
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
        ])
        .args(args)
        .stdin(Stdio::null())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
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
        let message = String::from_utf8_lossy(&output.stderr);
        bail!(
            "Git 操作失败\n{}",
            message.trim().chars().take(4000).collect::<String>()
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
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

fn remote_url(value: &str) -> Result<&str> {
    let url = value.trim();
    if url.is_empty() || url.contains(['\r', '\n']) {
        bail!("请输入有效的 Git 远端地址");
    }
    if let Ok(parsed) = reqwest::Url::parse(url) {
        if parsed.password().is_some()
            || matches!(parsed.scheme(), "http" | "https") && !parsed.username().is_empty()
        {
            bail!("请通过 Git 凭据管理器登录，远端地址中不可填写密码或访问令牌");
        }
    }
    Ok(url)
}

fn clean_remote_url(url: &str) -> String {
    if let Ok(mut parsed) = reqwest::Url::parse(url) {
        if matches!(parsed.scheme(), "http" | "https") {
            let _ = parsed.set_username("");
        }
        let _ = parsed.set_password(None);
        parsed.set_query(None);
        return parsed.into();
    }
    url.to_owned()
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
        .trim()
        .strip_prefix("refs/heads/")
        .unwrap_or_default()
        .to_owned())
}

fn remotes(root: &Path) -> Result<Vec<Remote>> {
    git(root, &["remote"])?
        .lines()
        .map(|name| {
            let url = git(root, &["remote", "get-url", "--", name])?;
            Ok(Remote {
                name: name.into(),
                url: clean_remote_url(url.trim_end()),
            })
        })
        .collect()
}

#[tauri::command]
pub async fn list_git_projects(app: AppHandle) -> Result<Vec<Repository>, String> {
    background(move || {
        let db = database(&app)?;
        let mut statement = db.prepare(
            "SELECT id, name, path FROM repositories ORDER BY name COLLATE NOCASE, path",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(Repository {
                id: row.get(0)?,
                name: row.get(1)?,
                local_path: row.get(2)?,
            })
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    })
    .await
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
        };
        let db = database(&app)?;
        if db.execute(
            "INSERT OR IGNORE INTO repositories VALUES (?1, ?2, ?3, ?4)",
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
    CommitDiff { hash: String },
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
        let (_, root) = checked_root(&app, &id)?;
        let root = root.0.as_path();
        Ok(match request {
            Read::Overview => serde_json::json!({
                "branch": current_branch(root)?, "branches": branches(root)?, "remotes": remotes(root)?,
            }),
            Read::History { reference, offset } => {
                let reference = if reference.is_empty() {
                    if git(root, &["rev-parse", "--verify", "HEAD"]).is_err() { return Ok(serde_json::json!([])); }
                    "HEAD".into()
                } else {
                    if !branches(root)?.iter().any(|branch| branch.reference == reference) { bail!("该分支已不存在"); }
                    reference
                };
                let log = git(root, &["log", "-z", "-n", "40", &format!("--skip={offset}"),
                    "--format=%H%x00%aI%x00%an%x00%s", &reference, "--"])?;
                let fields: Vec<_> = log.split_terminator('\0').collect();
                serde_json::to_value(fields.chunks_exact(4).map(|fields| Commit {
                    hash: fields[0].into(), date: fields[1].into(), author: fields[2].into(), subject: fields[3].into(),
                }).collect::<Vec<_>>())?
            }
            Read::Changes => serde_json::to_value(changes(root)?)?,
            Read::Diff { path, staged } => diff_preview(checked_diff(root, &path, staged)?),
            Read::CommitDiff { hash } => {
                if !matches!(hash.len(), 40 | 64) || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                    bail!("无效的提交 ID");
                }
                diff_preview(git(root, &["show", "--no-ext-diff", "--no-textconv", "--format=fuller", &hash, "--"])?)
            }
        })
    }).await
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Action {
    Remove,
    AddRemote { name: String, url: String },
    Fetch { remote: String },
    Pull { remote: String, branch: String },
    Push { remote: String, branch: String },
    Switch { reference: String },
    Stage { path: String },
    Unstage { path: String },
    Commit { message: String },
}

fn operation(root: &Path, action: Action) -> Result<()> {
    match action {
        Action::Remove => unreachable!(),
        Action::AddRemote { name, url } => {
            git(
                root,
                &["remote", "add", "--", name.trim(), remote_url(&url)?],
            )?;
        }
        Action::Fetch { remote } => {
            verify_remote(root, &remote)?;
            git(root, &["fetch", "--", &remote])?;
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
    if !remotes(root)?.iter().any(|entry| entry.name == remote) {
        bail!("请选择已配置的远端");
    }
    Ok(())
}

#[tauri::command]
pub async fn manage_git_project(app: AppHandle, id: String, action: Action) -> Result<(), String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let _guard = store.claim(&id)?;
        if matches!(action, Action::Remove) {
            database(&app)?.execute("DELETE FROM repositories WHERE id = ?1", [&id])?;
            return Ok(());
        }
        let (_, root) = checked_root(&app, &id)?;
        operation(&root.0, action)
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
        Ok(match action {
            FileAction::List => serde_json::to_value(project_browser::list(&root, &path)?)?,
            FileAction::Preview => serde_json::to_value(project_browser::preview(&root, &path)?)?,
            FileAction::Open => {
                if !project_browser::resolve(&root, &path)?.is_dir() {
                    bail!("请选择文件夹");
                }
                super::open_directory(
                    &Path::new(&repo.local_path).join(path.iter().collect::<PathBuf>()),
                )?;
                serde_json::Value::Null
            }
            FileAction::Reveal => {
                let file = project_browser::resolve(&root, &path)?;
                if !file.is_file() {
                    bail!("请选择普通文件");
                }
                tauri_plugin_opener::reveal_item_in_dir(file)?;
                serde_json::Value::Null
            }
        })
    })
    .await
}

#[tauri::command]
pub async fn edit_git_project_files(
    app: AppHandle,
    id: String,
    edit: browser_edit::Edit,
) -> Result<(), String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let _guard = store.claim(&id)?;
        let (_, root) = checked_root(&app, &id)?;
        super::operation_progress(&app, &id, "preparing", None, |progress| {
            browser_edit::apply(&root, edit, Some(progress))
        })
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
            for path in &paths {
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
