use super::{
    background, background_read, browser_drag, browser_edit, engine, folder::Folder,
    project_browser, SyncStore,
};
use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::{self, Read as IoRead},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{mpsc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

pub(crate) mod sync_state;

static REGISTERING: Mutex<()> = Mutex::new(());
static DATABASE_UPGRADE: Mutex<()> = Mutex::new(());

const EVENT: &str = "git-projects-changed";
const DIFF_PREVIEW_CHAR_LIMIT: usize = 160_000;
const READ_QUERY_TIMEOUT: Duration = Duration::from_secs(30);
const STDERR_POST_EXIT_GRACE: Duration = Duration::from_millis(100);
const PIPE_REAP_GRACE: Duration = Duration::from_millis(200);

#[cfg(test)]
mod test_telemetry {
    use std::cell::RefCell;
    use std::collections::BTreeMap;

    thread_local! {
        static COUNTS: RefCell<Option<BTreeMap<String, usize>>> = const { RefCell::new(None) };
    }

    pub(super) fn record(subcommand: Option<&str>) {
        if let Some(cmd) = subcommand {
            COUNTS.with(|cell| {
                if let Some(map) = cell.borrow_mut().as_mut() {
                    *map.entry(cmd.to_owned()).or_insert(0) += 1;
                }
            });
        }
    }

    pub(super) fn capture<T>(work: impl FnOnce() -> T) -> (T, BTreeMap<String, usize>) {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                COUNTS.with(|cell| {
                    *cell.borrow_mut() = None;
                });
            }
        }
        COUNTS.with(|cell| {
            *cell.borrow_mut() = Some(BTreeMap::new());
        });
        let _reset = Reset;
        let result = work();
        let counts = COUNTS.with(|cell| cell.borrow_mut().take().unwrap_or_default());
        (result, counts)
    }
}

/// 单次只读 Git 请求内的短生命周期缓存，共享已枚举的有效远端集合与远端地址身份，
/// 消除 `Overview`/`Changes`/`remotes` 重复拉起 `git remote` 与 `get-url` 的冗余进程。
/// 写前核验路径严禁使用此缓存，始终保持独立实时核验。
#[derive(Default)]
struct ReadCache {
    valid_remotes: Option<BTreeSet<String>>,
    identities: HashMap<String, std::result::Result<sync_state::TargetIdentity, String>>,
}

impl ReadCache {
    fn valid_remotes(&mut self, root: &Path) -> Result<&BTreeSet<String>> {
        if self.valid_remotes.is_none() {
            let set = git(root, &["remote"])?
                .lines()
                .filter(|name| safe_remote_name(name))
                .map(str::to_owned)
                .collect();
            self.valid_remotes = Some(set);
        }
        Ok(self.valid_remotes.as_ref().expect("populated valid_remotes"))
    }

    fn verify_remote(&mut self, root: &Path, remote: &str) -> Result<()> {
        if !safe_remote_name(remote) || !self.valid_remotes(root)?.contains(remote) {
            bail!("请选择已配置的远端");
        }
        Ok(())
    }

    fn remote_identity(
        &mut self,
        root: &Path,
        remote: &str,
    ) -> Result<sync_state::TargetIdentity> {
        if let Some(cached) = self.identities.get(remote) {
            return cached.clone().map_err(|msg| anyhow::anyhow!(msg));
        }
        let computed = (|| -> Result<sync_state::TargetIdentity> {
            self.verify_remote(root, remote)?;
            let (fetch, push) = remote_addresses_after_verify(root, remote)?;
            Ok(sync_state::remote_identity_from_addresses(&fetch, &push))
        })();
        match computed {
            Ok(identity) => {
                self.identities
                    .insert(remote.to_owned(), Ok(identity.clone()));
                Ok(identity)
            }
            Err(error) => {
                let message = format!("{error:#}");
                self.identities.insert(remote.to_owned(), Err(message));
                Err(error)
            }
        }
    }
}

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
pub(super) struct Change {
    pub(super) path: String,
    pub(super) index: char,
    pub(super) worktree: char,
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

fn is_read_only_local_query(args: &[&str]) -> bool {
    match args.first().copied() {
        Some(
            "status"
            | "rev-parse"
            | "for-each-ref"
            | "show-ref"
            | "symbolic-ref"
            | "check-ref-format"
            | "cat-file"
            | "rev-list"
            | "merge-base"
            | "ls-files"
            | "log"
            | "show"
            | "diff",
        ) => true,
        Some("remote") => !matches!(
            args.get(1).copied(),
            Some("add" | "remove" | "rm" | "rename" | "set-url" | "prune" | "update")
        ),
        Some("config") => args.iter().any(|arg| {
            matches!(
                *arg,
                "--get" | "--get-all" | "--get-regexp" | "--list" | "-l"
            )
        }),
        _ => false,
    }
}

fn build_git_command(path: &Path, args: &[&str]) -> Command {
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
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .env(
            "GIT_GRAFT_FILE",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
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
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // 放入独立进程组，超时/截断时可回收整个进程树（含继承管道的后代进程）。
        command.process_group(0);
    }
    command
}

/// 跨平台进程树守卫：
/// - Windows：通过 Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）绑定直接子进程及其后代；
/// - Unix：通过独立进程组（`kill(-pgid, SIGKILL)`）回收整个进程组。
struct ProcessTreeGuard {
    #[cfg(windows)]
    job: Option<windows::Win32::Foundation::HANDLE>,
    #[cfg(unix)]
    pgid: i32,
}

impl ProcessTreeGuard {
    fn attach(child: &Child) -> Self {
        #[cfg(windows)]
        {
            use std::os::windows::io::AsRawHandle;
            use windows::Win32::{
                Foundation::{CloseHandle, HANDLE},
                System::JobObjects::{
                    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                },
            };
            let job = unsafe {
                let Ok(job) = CreateJobObjectW(None, None) else {
                    return Self { job: None };
                };
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                if SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    std::ptr::from_ref(&info).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
                .is_err()
                {
                    let _ = CloseHandle(job);
                    return Self { job: None };
                }
                let proc_handle = HANDLE(child.as_raw_handle());
                if AssignProcessToJobObject(job, proc_handle).is_err() {
                    let _ = CloseHandle(job);
                    return Self { job: None };
                }
                Some(job)
            };
            Self { job }
        }
        #[cfg(unix)]
        {
            Self {
                pgid: child.id() as i32,
            }
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = child;
            Self {}
        }
    }

    fn terminate_tree(&mut self) {
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            use windows::Win32::{
                Foundation::CloseHandle, System::JobObjects::TerminateJobObject,
            };
            unsafe {
                let _ = TerminateJobObject(job, 1);
                let _ = CloseHandle(job);
            }
        }
        #[cfg(unix)]
        if self.pgid > 0 {
            extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            const SIGKILL: i32 = 9;
            unsafe {
                let _ = kill(-self.pgid, SIGKILL);
            }
            self.pgid = 0;
        }
    }

    fn terminate(&mut self, child: &mut Child) {
        self.terminate_tree();
        let _ = child.kill();
        let _ = child.wait();
    }
}

impl Drop for ProcessTreeGuard {
    fn drop(&mut self) {
        #[cfg(windows)]
        if let Some(job) = self.job.take() {
            // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE 会在关闭句柄时自动清理任何残留后代进程。
            unsafe {
                let _ = windows::Win32::Foundation::CloseHandle(job);
            }
        }
        #[cfg(unix)]
        {
            self.terminate_tree();
        }
    }
}

fn spawn_git(path: &Path, args: &[&str]) -> Result<Child> {
    #[cfg(test)]
    test_telemetry::record(args.first().copied());
    build_git_command(path, args).spawn().map_err(|error| {
        if error.kind() == io::ErrorKind::NotFound {
            anyhow::anyhow!("找不到 Git。请安装 Git 并将其加入 PATH，然后重新打开应用。")
        } else {
            anyhow::Error::new(error).context("无法运行 Git")
        }
    })
}

fn wait_child_until(
    child: &mut Child,
    tree: &mut ProcessTreeGuard,
    deadline: Instant,
) -> Result<std::process::ExitStatus> {
    loop {
        if let Some(status) = child.try_wait().context("无法等待 Git 进程结束")? {
            return Ok(status);
        }
        let now = Instant::now();
        if now >= deadline {
            tree.terminate(child);
            bail!("Git 查询超时，请检查仓库状态后重试。");
        }
        let remaining = deadline.saturating_duration_since(now);
        std::thread::sleep(remaining.min(Duration::from_millis(5)));
    }
}

/// 在有界时间内等待通道完成并回收读取线程；超时时放弃阻塞 join（避免逃逸后代永久占用调用线程）。
fn join_bounded<T>(
    rx: &mpsc::Receiver<T>,
    handle: std::thread::JoinHandle<()>,
    grace: Duration,
) {
    if rx.recv_timeout(grace).is_ok() {
        let _ = handle.join();
    }
}

fn drain_stderr_bounded(
    tree: &mut ProcessTreeGuard,
    stderr_rx: &mpsc::Receiver<()>,
    stderr_thread: std::thread::JoinHandle<()>,
    deadline: Instant,
) {
    let remaining = deadline.saturating_duration_since(Instant::now());
    let wait = remaining.min(STDERR_POST_EXIT_GRACE);
    if stderr_rx.recv_timeout(wait).is_ok() {
        let _ = stderr_thread.join();
        return;
    }
    // 直接子进程已退出但 stderr 仍无 EOF（通常被后代进程继承）：立即回收进程树并在短宽限内回收线程。
    tree.terminate_tree();
    join_bounded(stderr_rx, stderr_thread, PIPE_REAP_GRACE);
}

fn check_git_status(status: std::process::ExitStatus, allow_differences: bool) -> Result<()> {
    if !status.success() && !(allow_differences && status.code() == Some(1)) {
        // Git, helpers and hooks may echo credential-bearing URLs verbatim.
        // Keep raw diagnostics inside this process; never send them over IPC.
        bail!("Git 操作失败，请在 Git 中核对配置、凭据和仓库状态后重试。");
    }
    Ok(())
}

fn run_with_timeout(
    path: &Path,
    args: &[&str],
    allow_differences: bool,
    timeout: Option<Duration>,
) -> Result<String> {
    let mut child = spawn_git(path, args)?;
    let Some(limit) = timeout else {
        let output = child.wait_with_output().context("无法读取 Git 输出")?;
        check_git_status(output.status, allow_differences)?;
        return String::from_utf8(output.stdout).context("Git 输出不是有效 UTF-8，无法安全处理");
    };

    let mut tree = ProcessTreeGuard::attach(&child);
    let mut stdout = child.stdout.take().context("无法接管 Git 标准输出")?;
    let mut stderr = child.stderr.take().context("无法接管 Git 标准错误")?;

    let (stderr_tx, stderr_rx) = mpsc::sync_channel(1);
    let stderr_thread = std::thread::spawn(move || {
        let _ = io::copy(&mut stderr, &mut io::sink());
        let _ = stderr_tx.send(());
    });
    let (stdout_tx, stdout_rx) = mpsc::sync_channel(1);
    let stdout_thread = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let res = stdout.read_to_end(&mut bytes).map(|_| bytes);
        let _ = stdout_tx.send(res);
    });

    let deadline = Instant::now() + limit;
    let remaining = deadline.saturating_duration_since(Instant::now());
    let stdout_bytes = match stdout_rx.recv_timeout(remaining) {
        Ok(Ok(bytes)) => {
            let _ = stdout_thread.join();
            bytes
        }
        Ok(Err(err)) => {
            let _ = stdout_thread.join();
            tree.terminate(&mut child);
            join_bounded(&stderr_rx, stderr_thread, PIPE_REAP_GRACE);
            return Err(anyhow::Error::new(err).context("无法读取 Git 输出"));
        }
        Err(_) => {
            tree.terminate(&mut child);
            join_bounded(&stdout_rx, stdout_thread, PIPE_REAP_GRACE);
            join_bounded(&stderr_rx, stderr_thread, PIPE_REAP_GRACE);
            bail!("Git 查询超时，请检查仓库状态后重试。");
        }
    };

    let status = match wait_child_until(&mut child, &mut tree, deadline) {
        Ok(status) => status,
        Err(err) => {
            join_bounded(&stderr_rx, stderr_thread, PIPE_REAP_GRACE);
            return Err(err);
        }
    };
    drain_stderr_bounded(&mut tree, &stderr_rx, stderr_thread, deadline);

    check_git_status(status, allow_differences)?;
    String::from_utf8(stdout_bytes).context("Git 输出不是有效 UTF-8，无法安全处理")
}

fn run(path: &Path, args: &[&str], allow_differences: bool) -> Result<String> {
    let timeout = is_read_only_local_query(args).then_some(READ_QUERY_TIMEOUT);
    run_with_timeout(path, args, allow_differences, timeout)
}

#[derive(Debug, PartialEq, Eq)]
struct DiffPreview {
    text: String,
    truncated: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum BoundedUtf8 {
    Complete(String),
    Truncated(String),
    InvalidUtf8,
}

/// 流式按字符上限读取 UTF-8 文本：
/// - 保留多字节字符边界（跨块拆分 2/3/4 字节字符安全拼接）；
/// - 一旦收满 `char_limit` 个有效字符且流中仍有任意后续字节，无论读取分块大小如何均确定性返回 `Truncated`，
///   不再校验超出预览上限之后的字节；
/// - 上限之内出现非法 UTF-8 或流末尾截断的不完整 UTF-8 序列则返回 `InvalidUtf8`。
fn read_bounded_utf8<R: IoRead>(mut reader: R, char_limit: usize) -> io::Result<BoundedUtf8> {
    let mut out = String::new();
    let mut char_count = 0usize;
    let mut pending = [0u8; 4];
    let mut pending_len = 0usize;
    let mut buf = [0u8; 16 * 1024];

    loop {
        let read = match reader.read(&mut buf[pending_len..]) {
            Ok(0) => {
                if pending_len > 0 {
                    return Ok(BoundedUtf8::InvalidUtf8);
                }
                return Ok(BoundedUtf8::Complete(out));
            }
            Ok(n) => n,
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            Err(err) => return Err(err),
        };

        if pending_len > 0 {
            buf[..pending_len].copy_from_slice(&pending[..pending_len]);
        }
        let total = pending_len + read;
        pending_len = 0;

        if char_count >= char_limit {
            return Ok(BoundedUtf8::Truncated(out));
        }

        let mut offset = 0usize;
        while offset < total {
            match std::str::from_utf8(&buf[offset..total]) {
                Ok(valid) => {
                    for ch in valid.chars() {
                        if char_count == char_limit {
                            return Ok(BoundedUtf8::Truncated(out));
                        }
                        out.push(ch);
                        char_count += 1;
                    }
                    offset = total;
                }
                Err(err) => {
                    let valid_len = err.valid_up_to();
                    if valid_len > 0 {
                        let valid = std::str::from_utf8(&buf[offset..offset + valid_len])
                            .expect("validated UTF-8 prefix");
                        for ch in valid.chars() {
                            if char_count == char_limit {
                                return Ok(BoundedUtf8::Truncated(out));
                            }
                            out.push(ch);
                            char_count += 1;
                        }
                        offset += valid_len;
                    }
                    // 已收集满 char_limit 个有效字符且缓冲中仍有后续字节：确定性截断，避免受分块边界影响。
                    if char_count >= char_limit {
                        return Ok(BoundedUtf8::Truncated(out));
                    }
                    if err.error_len().is_some() {
                        return Ok(BoundedUtf8::InvalidUtf8);
                    }
                    let rem = total - offset;
                    pending[..rem].copy_from_slice(&buf[offset..total]);
                    pending_len = rem;
                    break;
                }
            }
        }
    }
}

fn run_preview_with_limits(
    path: &Path,
    args: &[&str],
    allow_differences: bool,
    char_limit: usize,
    timeout: Duration,
) -> Result<DiffPreview> {
    let mut child = spawn_git(path, args)?;
    let mut tree = ProcessTreeGuard::attach(&child);
    let stdout = child.stdout.take().context("无法接管 Git 标准输出")?;
    let mut stderr = child.stderr.take().context("无法接管 Git 标准错误")?;

    let (stderr_tx, stderr_rx) = mpsc::sync_channel(1);
    let stderr_thread = std::thread::spawn(move || {
        let _ = io::copy(&mut stderr, &mut io::sink());
        let _ = stderr_tx.send(());
    });
    let (stdout_tx, stdout_rx) = mpsc::sync_channel(1);
    let stdout_thread = std::thread::spawn(move || {
        let result = read_bounded_utf8(stdout, char_limit);
        let _ = stdout_tx.send(result);
    });

    let deadline = Instant::now() + timeout;
    let remaining = deadline.saturating_duration_since(Instant::now());
    let outcome = match stdout_rx.recv_timeout(remaining) {
        Ok(Ok(outcome)) => {
            let _ = stdout_thread.join();
            outcome
        }
        Ok(Err(err)) => {
            let _ = stdout_thread.join();
            tree.terminate(&mut child);
            join_bounded(&stderr_rx, stderr_thread, PIPE_REAP_GRACE);
            return Err(anyhow::Error::new(err).context("无法读取 Git 差异预览"));
        }
        Err(_) => {
            tree.terminate(&mut child);
            join_bounded(&stdout_rx, stdout_thread, PIPE_REAP_GRACE);
            join_bounded(&stderr_rx, stderr_thread, PIPE_REAP_GRACE);
            bail!("Git 查询超时，请检查仓库状态后重试。");
        }
    };

    match outcome {
        BoundedUtf8::Truncated(text) => {
            // 达到字符上限后立即回收整个进程树并有界释放管道，避免大提交或继承管道的后代持续阻塞。
            tree.terminate(&mut child);
            join_bounded(&stderr_rx, stderr_thread, PIPE_REAP_GRACE);
            Ok(DiffPreview {
                text,
                truncated: true,
            })
        }
        BoundedUtf8::Complete(text) => {
            let status = match wait_child_until(&mut child, &mut tree, deadline) {
                Ok(status) => status,
                Err(err) => {
                    join_bounded(&stderr_rx, stderr_thread, PIPE_REAP_GRACE);
                    return Err(err);
                }
            };
            drain_stderr_bounded(&mut tree, &stderr_rx, stderr_thread, deadline);
            check_git_status(status, allow_differences)?;
            Ok(DiffPreview {
                text,
                truncated: false,
            })
        }
        BoundedUtf8::InvalidUtf8 => {
            tree.terminate(&mut child);
            join_bounded(&stderr_rx, stderr_thread, PIPE_REAP_GRACE);
            bail!("Git 输出不是有效 UTF-8，无法安全处理");
        }
    }
}

fn run_preview(path: &Path, args: &[&str], allow_differences: bool) -> Result<DiffPreview> {
    run_preview_with_limits(
        path,
        args,
        allow_differences,
        DIFF_PREVIEW_CHAR_LIMIT,
        READ_QUERY_TIMEOUT,
    )
}

fn single_record(output: &str) -> Result<&str> {
    let value = output.strip_suffix('\n').context("Git 地址记录缺少结束符")?;
    if value.is_empty() || value.contains(['\n', '\r', '\0']) {
        bail!("Git 地址必须恰有一条可安全解释的记录");
    }
    Ok(value)
}

fn remote_addresses_after_verify(root: &Path, remote: &str) -> Result<(String, String)> {
    let fetch = git(root, &["remote", "get-url", "--all", "--", remote])?;
    let push = git(root, &["remote", "get-url", "--push", "--all", "--", remote])?;
    Ok((single_record(&fetch)?.into(), single_record(&push)?.into()))
}

fn remote_addresses(root: &Path, remote: &str) -> Result<(String, String)> {
    verify_remote(root, remote)?;
    remote_addresses_after_verify(root, remote)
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

fn remotes_cached(root: &Path, cache: &mut ReadCache) -> Result<Vec<Remote>> {
    let names: Vec<String> = cache.valid_remotes(root)?.iter().cloned().collect();
    names
        .into_iter()
        .map(|name| {
            let identity = cache.remote_identity(root, &name).ok();
            let url = identity
                .as_ref()
                .map(|value| value.fetch_url.clone())
                .unwrap_or_else(|| "[无法安全显示的 Git 地址]".into());
            Ok(Remote {
                name,
                url,
                identity,
            })
        })
        .collect()
}

#[cfg(test)]
fn remotes(root: &Path) -> Result<Vec<Remote>> {
    let mut cache = ReadCache::default();
    remotes_cached(root, &mut cache)
}

#[tauri::command]
pub async fn list_git_projects(app: AppHandle) -> Result<Vec<Repository>, String> {
    background_read(move || sync_state::list(&app, &database(&app)?)).await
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

fn checked_diff_preview_with_limit(
    root: &Path,
    path: &str,
    staged: bool,
    char_limit: usize,
) -> Result<DiffPreview> {
    let change = changes_for(root, Some(path))?
        .into_iter()
        .find(|entry| entry.path == path)
        .context("该文件已无变更")?;
    if change.index == '?' {
        return run_preview_with_limits(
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
            char_limit,
            READ_QUERY_TIMEOUT,
        );
    }
    let mut args = vec!["diff", "--no-ext-diff", "--no-textconv"];
    if staged {
        args.push("--cached");
    }
    args.extend(["--", path]);
    run_preview_with_limits(root, &args, false, char_limit, READ_QUERY_TIMEOUT)
}

fn checked_diff_preview(root: &Path, path: &str, staged: bool) -> Result<DiffPreview> {
    checked_diff_preview_with_limit(root, path, staged, DIFF_PREVIEW_CHAR_LIMIT)
}

#[cfg(test)]
fn checked_diff(root: &Path, path: &str, staged: bool) -> Result<String> {
    Ok(checked_diff_preview(root, path, staged)?.text)
}

fn diff_preview_json(preview: DiffPreview) -> serde_json::Value {
    serde_json::json!({"text": preview.text, "truncated": preview.truncated})
}

fn read_changes_snapshot(
    root: &Path,
    settings: &sync_state::Settings,
    cache: &mut ReadCache,
) -> Result<serde_json::Value> {
    let index = sync_state::index_tree(root)?;
    let (status, changes) = sync_state::local_status_with_changes(root, settings, Some(cache))?;
    if index != sync_state::index_tree(root)? {
        bail!("暂存区正在变化，请刷新后核对改动。");
    }
    Ok(serde_json::json!({
        "changes": changes, "status": status, "index": index,
    }))
}

#[tauri::command]
pub async fn read_git_project(
    app: AppHandle,
    id: String,
    request: Read,
) -> Result<serde_json::Value, String> {
    background_read(move || {
        let (mut repo, root) = checked_root(&app, &id)?;
        let root = root.0.as_path();
        let mut read_cache = ReadCache::default();
        if matches!(request, Read::Overview | Read::Changes) {
            if let Some((branch, target)) = sync_state::observed_invalid_explicit_target_cached(
                root,
                &repo.state.settings,
                Some(&mut read_cache),
            )? {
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
            Read::Overview => sync_state::overview_with_cache(root, &repo.state, &mut read_cache)?,
            Read::History { reference, offset } => {
                serde_json::to_value(history(root, &repo.state, &reference, offset)?)?
            }
            Read::Changes => read_changes_snapshot(root, &repo.state.settings, &mut read_cache)?,
            Read::Diff { path, staged } => diff_preview_json(checked_diff_preview(root, &path, staged)?),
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
                diff_preview_json(run_preview(root, &args, false)?)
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
    background_read(move || {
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

#[cfg(test)]
#[test]
fn read_changes_runs_single_git_status_and_overview_reuses_remotes() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let local = temp.path().join("repo");
    let r1 = temp.path().join("r1.git");
    let r2 = temp.path().join("r2.git");
    fs::create_dir(&local)?;
    fs::create_dir(&r1)?;
    fs::create_dir(&r2)?;
    git(&local, &["init", "--initial-branch=main"])?;
    git(&r1, &["init", "--bare", "--initial-branch=main"])?;
    git(&r2, &["init", "--bare", "--initial-branch=main"])?;
    for (key, value) in [
        ("user.name", "Test"),
        ("user.email", "test@example.invalid"),
        ("commit.gpgsign", "false"),
    ] {
        git(&local, &["config", key, value])?;
    }
    fs::write(local.join("tracked.txt"), "base\n")?;
    git(&local, &["add", "--", "tracked.txt"])?;
    git(&local, &["commit", "-m", "init"])?;
    git(&local, &["remote", "add", "origin", r1.to_str().unwrap()])?;
    git(&local, &["remote", "add", "mirror", r2.to_str().unwrap()])?;
    git(&local, &["push", "-u", "origin", "main"])?;

    fs::write(local.join("tracked.txt"), "modified\n")?;
    git(&local, &["add", "--", "tracked.txt"])?;
    fs::write(local.join("untracked.txt"), "fresh\n")?;

    let settings = sync_state::Settings::default();
    let (snapshot_res, changes_counts) = test_telemetry::capture(|| {
        let mut cache = ReadCache::default();
        read_changes_snapshot(&local, &settings, &mut cache)
    });
    let snapshot = snapshot_res?;
    assert_eq!(
        changes_counts.get("status").copied().unwrap_or(0),
        1,
        "Read::Changes must invoke git status only once, got counts: {changes_counts:?}"
    );
    assert_eq!(snapshot["changes"].as_array().unwrap().len(), 2);
    assert_eq!(snapshot["status"]["changed"], 2);
    assert_eq!(snapshot["status"]["staged"], 1);

    let state = sync_state::ProjectState::default();
    let (overview_res, overview_counts) = test_telemetry::capture(|| {
        let mut cache = ReadCache::default();
        sync_state::overview_with_cache(&local, &state, &mut cache)
    });
    let overview = overview_res?;
    assert_eq!(
        overview_counts.get("status").copied().unwrap_or(0),
        1,
        "Overview must invoke git status once, got counts: {overview_counts:?}"
    );
    // 2 remotes: 1 `git remote` listing + 2 * 2 `get-url` = 5 total `remote` invocations
    // (previously 1 + 3*2 + extra calls in local_status & upstream = 10+).
    assert_eq!(
        overview_counts.get("remote").copied().unwrap_or(0),
        5,
        "Overview must reuse valid remotes and cached identities within one read request: {overview_counts:?}"
    );
    assert_eq!(overview["remotes"].as_array().unwrap().len(), 2);
    Ok(())
}

#[cfg(test)]
#[test]
fn bounded_utf8_reader_preserves_multibyte_boundaries_and_truncates_streaming_diff() -> Result<()> {
    struct TinyChunkReader<'a> {
        data: &'a [u8],
        pos: usize,
        step: usize,
    }
    impl IoRead for TinyChunkReader<'_> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.pos >= self.data.len() {
                return Ok(0);
            }
            let n = (self.data.len() - self.pos).min(self.step).min(buf.len());
            buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }

    // 混合 ASCII、3字节中文与 4字节 Emoji，按 2 字节极小分块跨界读取
    let sample = "a中🚀b文🎉c";
    let complete = read_bounded_utf8(
        TinyChunkReader {
            data: sample.as_bytes(),
            pos: 0,
            step: 2,
        },
        sample.chars().count(),
    )?;
    assert_eq!(complete, BoundedUtf8::Complete(sample.to_owned()));

    let truncated = read_bounded_utf8(
        TinyChunkReader {
            data: sample.as_bytes(),
            pos: 0,
            step: 2,
        },
        4,
    )?;
    assert_eq!(truncated, BoundedUtf8::Truncated("a中🚀b".to_owned()));

    let invalid = read_bounded_utf8(&[0xff, 0xfe, 0x00][..], 10)?;
    assert_eq!(invalid, BoundedUtf8::InvalidUtf8);

    // 真实大提交 diff/show 预览流式提前截断并回收子进程
    let temp = tempfile::tempdir()?;
    let local = temp.path().join("big-diff");
    fs::create_dir(&local)?;
    git(&local, &["init", "--initial-branch=main"])?;
    for (key, value) in [
        ("user.name", "Test"),
        ("user.email", "test@example.invalid"),
        ("commit.gpgsign", "false"),
    ] {
        git(&local, &["config", key, value])?;
    }
    let big_line = "中文差异行🚀-0123456789abcdef\n";
    let payload = big_line.repeat(4000);
    fs::write(local.join("large.txt"), &payload)?;
    let preview = checked_diff_preview_with_limit(&local, "large.txt", false, 500)?;
    assert!(preview.truncated);
    assert_eq!(preview.text.chars().count(), 500);
    assert!(preview.text.contains("中文差异行🚀"));

    git(&local, &["add", "--", "large.txt"])?;
    git(&local, &["commit", "-m", "large commit"])?;
    let hash = git(&local, &["rev-parse", "HEAD"])?.trim().to_owned();
    let show_preview = run_preview_with_limits(
        &local,
        &[
            "show",
            "--no-ext-diff",
            "--no-textconv",
            "--format=fuller",
            &hash,
            "--",
        ],
        false,
        600,
        READ_QUERY_TIMEOUT,
    )?;
    assert!(show_preview.truncated);
    assert_eq!(show_preview.text.chars().count(), 600);
    Ok(())
}

#[cfg(test)]
#[test]
fn bounded_utf8_invalid_byte_past_limit_is_chunk_size_independent() -> Result<()> {
    struct ChunkReader<'a> {
        data: &'a [u8],
        pos: usize,
        step: usize,
    }
    impl IoRead for ChunkReader<'_> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.pos >= self.data.len() {
                return Ok(0);
            }
            let n = (self.data.len() - self.pos).min(self.step).min(buf.len());
            buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
            self.pos += n;
            Ok(n)
        }
    }

    // 恰好 4 个有效字符（含多字节）后紧跟非法 UTF-8 字节：任何分块大小均须确定性返回 Truncated。
    let mut past_limit_bad = "a中🚀b".as_bytes().to_vec();
    past_limit_bad.extend_from_slice(&[0xFF, 0xFE, b'x']);
    // 仅 3 个有效字符后即出现非法 UTF-8 字节：任何分块大小均须确定性返回 InvalidUtf8。
    let mut within_limit_bad = "a中🚀".as_bytes().to_vec();
    within_limit_bad.extend_from_slice(&[0xFF, 0xFE]);

    for step in [1, 2, 3, 4, 5, 7, 16, 1024] {
        let got_past = read_bounded_utf8(
            ChunkReader {
                data: &past_limit_bad,
                pos: 0,
                step,
            },
            4,
        )?;
        assert_eq!(
            got_past,
            BoundedUtf8::Truncated("a中🚀b".to_owned()),
            "step={step}"
        );

        let got_within = read_bounded_utf8(
            ChunkReader {
                data: &within_limit_bad,
                pos: 0,
                step,
            },
            4,
        )?;
        assert_eq!(got_within, BoundedUtf8::InvalidUtf8, "step={step}");
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn git_timeout_and_truncation_reap_descendants_inheriting_pipes() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let local = temp.path().join("pipe-reap");
    fs::create_dir(&local)?;
    git(&local, &["init", "--initial-branch=main"])?;

    // 1. 查询超时 + 后代进程继承 stdout/stderr 管道：须在截止时间 + 短宽限内回收并返回超时错误，不挂死。
    let start = Instant::now();
    let err = run_with_timeout(
        &local,
        &["-c", "alias.test-hang=!sh -c '(sleep 10) & wait'", "test-hang"],
        false,
        Some(Duration::from_millis(250)),
    )
    .expect_err("hanging git query must time out");
    let elapsed = start.elapsed();
    assert!(
        err.to_string().contains("超时"),
        "expected timeout error, got: {err:#}"
    );
    assert!(
        elapsed < Duration::from_secs(4),
        "timeout must reap descendant pipe holders promptly, took {elapsed:?}"
    );

    // 2. 直接子进程正常退出（stdout 已 EOF），但后台后代继续占住 stderr 管道：
    //    有界排空后回收进程树，迅速返回成功且不挂死。
    let start = Instant::now();
    let out = run_with_timeout(
        &local,
        &[
            "-c",
            "alias.test-bg-stderr=!sh -c '(sleep 10 >/dev/null) & printf ok'",
            "test-bg-stderr",
        ],
        false,
        Some(Duration::from_secs(5)),
    )?;
    let elapsed = start.elapsed();
    assert_eq!(out, "ok");
    assert!(
        elapsed < Duration::from_secs(3),
        "normal exit with leaked stderr descendant must not stall, took {elapsed:?}"
    );

    // 3. 预览提前截断 + 后台后代继承管道：截断后立即回收进程树并在短宽限内返回。
    let start = Instant::now();
    let preview = run_preview_with_limits(
        &local,
        &[
            "-c",
            "alias.test-bg-trunc=!sh -c '(sleep 10) & printf 0123456789abcdef'",
            "test-bg-trunc",
        ],
        false,
        8,
        Duration::from_secs(5),
    )?;
    let elapsed = start.elapsed();
    assert_eq!(
        preview,
        DiffPreview {
            text: "01234567".to_owned(),
            truncated: true,
        }
    );
    assert!(
        elapsed < Duration::from_secs(3),
        "truncated preview must reap descendant pipe holders promptly, took {elapsed:?}"
    );
    Ok(())
}
