use super::*;
use std::{fs, path::PathBuf};

struct Repositories {
    directory: tempfile::TempDir,
    remote: PathBuf,
    local: PathBuf,
    other: PathBuf,
}

impl Repositories {
    fn new() -> Result<Self> {
        let directory = tempfile::tempdir()?;
        let remote = directory.path().join("remote.git");
        let seed = directory.path().join("seed");
        fs::create_dir(&remote)?;
        fs::create_dir(&seed)?;
        git(&remote, &["init", "--bare", "--initial-branch=release"])?;
        git(&seed, &["init", "--initial-branch=release"])?;
        identify(&seed)?;
        commit_file(&seed, "shared.txt", "initial")?;
        git(
            &seed,
            &["push", "--", remote.to_str().unwrap(), "refs/heads/release"],
        )?;
        let local = directory.path().join("A");
        let other = directory.path().join("B");
        for repo in [&local, &other] {
            git(
                directory.path(),
                &[
                    "clone",
                    "--",
                    remote.to_str().unwrap(),
                    repo.to_str().unwrap(),
                ],
            )?;
            identify(repo)?;
        }
        git(&local, &["remote", "rename", "origin", "upstream"])?;
        git(&local, &["remote", "add", "first", "missing.git"])?;
        git(&local, &["branch", "-m", "topic"])?;
        Ok(Self {
            directory,
            remote,
            local,
            other,
        })
    }

    fn remote_tip(&self) -> Option<String> {
        git(
            &self.remote,
            &["rev-parse", "--verify", "refs/heads/release"],
        )
        .ok()
        .map(|value| value.trim().into())
    }

    fn publish_other(&self, name: &str) -> Result<()> {
        commit_file(&self.other, name, name)?;
        git(&self.other, &["push", "--", "origin", "refs/heads/release"])?;
        Ok(())
    }
}

fn identify(path: &Path) -> Result<()> {
    for (key, value) in [
        ("user.name", "GogoSync Test"),
        ("user.email", "fixture@example.invalid"),
        ("commit.gpgsign", "false"),
        ("core.hooksPath", ".git/hooks"),
    ] {
        git(path, &["config", key, value])?;
    }
    Ok(())
}

fn commit_file(repo: &Path, name: &str, contents: &str) -> Result<()> {
    fs::write(repo.join(name), contents)?;
    git(repo, &["add", "--", name])?;
    git(repo, &["commit", "-m", name])?;
    Ok(())
}

#[test]
fn migrated_projects_keep_identity_and_real_upstream() -> Result<()> {
    let repos = Repositories::new()?;
    let db = Connection::open_in_memory()?;
    db.execute_batch("CREATE TABLE repositories(id TEXT PRIMARY KEY,name TEXT NOT NULL,path TEXT NOT NULL,root TEXT NOT NULL UNIQUE)")?;
    db.execute(
        "INSERT INTO repositories VALUES('git-legacy','Legacy','old-local','saved-root')",
        [],
    )?;
    super::super::initialize(&db)?;
    super::super::initialize(&db)?;
    let recovered = db.query_row("SELECT id,name,path,root FROM repositories", [], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, String>(3)?,
        ))
    })?;
    assert_eq!(
        (&*recovered.0, &*recovered.1, &*recovered.2, &*recovered.3),
        ("git-legacy", "Legacy", "old-local", "saved-root")
    );
    let state = read_state(&db, "git-legacy")?;
    assert!(!state.settings.auto_sync && !state.settings.auto_refresh);
    assert_eq!(state.settings.refresh_minutes, 10);
    let status = check(&repos.local, &state.settings);
    assert_eq!(status.phase, Phase::Equal, "{status:?}");
    assert_eq!(
        status.target,
        Some(Target {
            remote: "upstream".into(),
            branch: "release".into()
        })
    );
    save_check(&db, "git-legacy", &status, true)?;
    let persisted = read_state(&db, "git-legacy")?;
    assert!(!due(persisted.last_attempt, 1, now()));
    assert!(due(persisted.last_check, 1, now() + 61));
    assert!(matches!(
        persisted.status,
        Some(Status {
            phase: Phase::Equal,
            ..
        })
    ));
    db.execute("DELETE FROM repositories WHERE id='git-legacy'", [])?;
    assert!(read_state(&db, "git-legacy")?.status.is_none());
    Ok(())
}

#[test]
fn read_only_refresh_checks_new_remote_tip_without_touching_files_or_index() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    let settings = Settings::default();
    git(local, &["branch", "sentinel"])?;
    git(
        local,
        &[
            "config",
            "--replace-all",
            "remote.upstream.fetch",
            "+refs/heads/release:refs/heads/sentinel",
        ],
    )?;
    let shared = local.join("shared.txt");
    fs::write(&shared, "staged")?;
    git(local, &["add", "shared.txt"])?;
    fs::write(&shared, "unstaged")?;
    fs::write(local.join("fresh.txt"), "untouched")?;
    let index = fs::read(local.join(".git/index"))?;
    let before = git(local, &["show-ref", "--heads"])?;
    repos.publish_other("remote.txt")?;
    let reviewed = check(local, &settings);
    assert_eq!(reviewed.phase, Phase::Dirty, "{reviewed:?}");
    assert_eq!(
        (reviewed.changed, reviewed.staged, reviewed.behind),
        (2, 1, Some(1))
    );
    let denied = synchronized(local, &settings, Mode::Sync, None);
    assert_eq!(denied.phase, Phase::Dirty, "{denied:?}");
    assert_eq!(git(local, &["show-ref", "--heads"])?, before);
    assert_eq!(fs::read(local.join(".git/index"))?, index);
    assert_eq!(fs::read_to_string(shared)?, "unstaged");
    assert_eq!(fs::read_to_string(local.join("fresh.txt"))?, "untouched");
    assert!(!local.join("remote.txt").exists());
    assert!(git(local, &["for-each-ref", "refs/gogosync/check"])?.is_empty());
    Ok(())
}

#[test]
fn sync_fast_forwards_pushes_and_stops_on_divergence() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    let settings = Settings::default();
    git(local, &["config", "branch.topic.mergeOptions", "--squash"])?;
    repos.publish_other("remote.txt")?;
    let pulled = synchronized(local, &settings, Mode::Sync, None);
    assert_eq!(pulled.phase, Phase::Equal, "{pulled:?}");
    assert_eq!(head(local), repos.remote_tip());
    assert!(changes(local)?.is_empty());
    assert_eq!(fs::read_to_string(local.join("remote.txt"))?, "remote.txt");
    commit_file(local, "local.txt", "local")?;
    let pending = check(local, &settings);
    assert_eq!(pending.phase, Phase::Ahead);
    let pushed = synchronized(local, &settings, Mode::Sync, None);
    assert_eq!(pushed.phase, Phase::Equal, "{pushed:?}");
    assert_eq!(head(local), repos.remote_tip());
    git(&repos.other, &["pull", "--ff-only"])?;
    commit_file(local, "divergent-a.txt", "A")?;
    repos.publish_other("divergent-b.txt")?;
    let (before_local, before_remote) = (head(local), repos.remote_tip());
    let paused = synchronized(local, &settings, Mode::Sync, None);
    assert_eq!(paused.phase, Phase::Diverged, "{paused:?}");
    assert_eq!((paused.ahead, paused.behind), (Some(1), Some(1)));
    assert_eq!(
        (head(local), repos.remote_tip()),
        (before_local, before_remote)
    );
    assert!(!local.join("divergent-b.txt").exists());
    Ok(())
}

fn confirmed(root: &Path) -> Result<Expected> {
    let status = local_status(root, &Settings::default())?;
    Ok(Expected {
        branch: status.branch,
        target: status.target,
        target_identity: status.target_identity,
    })
}

#[test]
fn confirmation_blocks_target_and_url_changes_including_absent_target() -> Result<()> {
    for change in ["branch", "url", "pushurl", "absent"] {
        let repos = Repositories::new()?;
        let local = &repos.local;
        let db = Connection::open_in_memory()?;
        super::super::initialize(&db)?;
        db.execute(
            "INSERT INTO repositories VALUES('test','Test','path','root')",
            [],
        )?;
        fs::write(local.join("staged.txt"), "reviewed")?;
        git(local, &["add", "staged.txt"])?;
        if change == "absent" {
            git(local, &["config", "--unset", "branch.topic.merge"])?;
        }
        let expected = confirmed(local)?;
        let before = head(local);
        let index = index_tree(local)?;
        match change {
            "branch" => {
                git(local, &["config", "branch.topic.merge", "refs/heads/other"])?;
            }
            "url" => {
                git(
                    local,
                    &[
                        "remote",
                        "set-url",
                        "upstream",
                        repos.other.to_str().unwrap(),
                    ],
                )?;
            }
            "pushurl" => {
                git(
                    local,
                    &[
                        "config",
                        "remote.upstream.pushurl",
                        repos.other.to_str().unwrap(),
                    ],
                )?;
            }
            _ => {
                git(
                    local,
                    &["config", "branch.topic.merge", "refs/heads/release"],
                )?;
            }
        }
        let error = commit_and_sync(
            local,
            &db,
            "test",
            "reviewed".into(),
            "topic".into(),
            before.clone(),
            index.clone(),
            expected,
        )
        .unwrap_err();
        assert!(
            error.to_string().contains("同步目标已改变"),
            "{change}: {error}"
        );
        assert_eq!(head(local), before);
        assert_eq!(index_tree(local)?, index);
        assert_eq!(repos.remote_tip(), before);
    }
    Ok(())
}

#[test]
fn removed_remote_does_not_hide_staged_changes_or_block_local_commit_review() -> Result<()> {
    let repos = Repositories::new()?;
    fs::write(repos.local.join("reviewed.txt"), "reviewed")?;
    git(&repos.local, &["add", "reviewed.txt"])?;
    // Leave the upstream configuration pointing at a remote that no longer exists.
    git(
        &repos.local,
        &["config", "--remove-section", "remote.upstream"],
    )?;
    let status = local_status(&repos.local, &Settings::default())?;
    assert_eq!(status.phase, Phase::Dirty);
    assert_eq!(status.staged, 1);
    assert!(status.target_identity.is_none() && status.remote_error.is_some());
    verify_commit(
        &repos.local,
        &Settings::default(),
        "topic",
        status.head.as_deref(),
        &index_tree(&repos.local)?,
    )?;
    Ok(())
}

#[test]
fn commit_hook_target_change_preserves_commit_and_refuses_sync() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    let db = Connection::open_in_memory()?;
    super::super::initialize(&db)?;
    db.execute(
        "INSERT INTO repositories VALUES('test','Test','path','root')",
        [],
    )?;
    fs::write(local.join("staged.txt"), "reviewed")?;
    git(local, &["add", "staged.txt"])?;
    let before = head(local);
    let expected = confirmed(local)?;
    let hook = local.join(".git/hooks/post-commit");
    fs::write(
        &hook,
        "#!/bin/sh\ngit config branch.topic.merge refs/heads/other\n",
    )?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755))?;
    }
    let status = commit_and_sync(
        local,
        &db,
        "test",
        "reviewed".into(),
        "topic".into(),
        before.clone(),
        index_tree(local)?,
        expected,
    )?;
    assert_eq!(status.phase, Phase::Failed);
    assert!(status
        .message
        .unwrap()
        .contains("提交成功。当前分支或同步目标已改变"));
    assert_ne!(head(local), before);
    assert_eq!(repos.remote_tip(), before);
    assert!(git(&repos.remote, &["show-ref", "--verify", "refs/heads/other"]).is_err());
    Ok(())
}

#[test]
fn exact_push_lease_rejects_deleted_recreated_and_changed_tips() -> Result<()> {
    for race in [
        "deleted",
        "recreated",
        "advanced",
        "non-fast-forward",
        "publish-race",
    ] {
        let repos = Repositories::new()?;
        let local = &repos.local;
        let checked = check(local, &Settings::default());
        let target = checked.target.unwrap();
        let identity = checked.target_identity.unwrap();
        let original = checked.remote_head.unwrap();
        commit_file(local, "local.txt", "local")?;
        let next = head(local).unwrap();
        match race {
            "deleted" => {
                git(&repos.remote, &["update-ref", "-d", "refs/heads/release"])?;
            }
            "recreated" | "advanced" => {
                if race == "recreated" {
                    git(&repos.remote, &["update-ref", "-d", "refs/heads/release"])?;
                }
                repos.publish_other("other.txt")?;
            }
            "non-fast-forward" => {
                repos.publish_other("other.txt")?;
            }
            _ => {}
        }
        let remote_before = repos.remote_tip();
        let observed = if race == "publish-race" {
            None
        } else if race == "non-fast-forward" {
            // Have the object locally: the explicit ancestor guard must reject it.
            verified_tip(local, &target)?;
            remote_before.as_deref()
        } else {
            Some(original.as_str())
        };
        assert!(
            conditional_push(local, &target, &identity, &next, observed).is_err(),
            "{race}"
        );
        assert_eq!(repos.remote_tip(), remote_before, "{race}");
        assert_eq!(head(local).as_deref(), Some(next.as_str()));
    }
    Ok(())
}

#[test]
fn offline_and_deleted_branch_never_use_cached_tip_to_write() -> Result<()> {
    let repos = Repositories::new()?;
    let settings = Settings::default();
    let initial = check(&repos.local, &settings);
    assert_eq!(initial.phase, Phase::Equal);
    let moved = repos.directory.path().join("moved.git");
    fs::rename(&repos.remote, &moved)?;
    commit_file(&repos.local, "pending.txt", "local")?;
    let head_before = head(&repos.local);
    let offline = with_previous(
        synchronized(&repos.local, &settings, Mode::Sync, None),
        Some(initial.clone()),
    );
    assert_eq!(offline.phase, Phase::Failed, "{offline:?}");
    assert_eq!(offline.verified_at, initial.verified_at);
    assert!(offline.remote_head.is_none());
    assert_eq!(head_before, head(&repos.local));
    fs::rename(moved, &repos.remote)?;
    assert_eq!(check(&repos.local, &settings).phase, Phase::Ahead);

    git(&repos.remote, &["update-ref", "-d", "refs/heads/release"])?;
    let removed = synchronized(&repos.local, &settings, Mode::Sync, None);
    assert_eq!(removed.phase, Phase::MissingBranch, "{removed:?}");
    assert!(repos.remote_tip().is_none());
    assert_eq!(head_before, head(&repos.local));
    let expected = Expected {
        branch: "topic".into(),
        target: removed.target,
        target_identity: removed.target_identity,
    };
    let published = synchronized(&repos.local, &settings, Mode::Publish, Some(&expected));
    assert_eq!(published.phase, Phase::Equal, "{published:?}");
    assert_eq!(repos.remote_tip(), head_before);
    Ok(())
}

#[test]
fn rejected_push_preserves_reviewed_commit_for_retry() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    let db = Connection::open_in_memory()?;
    super::super::initialize(&db)?;
    db.execute(
        "INSERT INTO repositories VALUES('git-test','Test','path','root')",
        [],
    )?;
    let hooks = repos.remote.join("hooks");
    git(
        &repos.remote,
        &["config", "core.hooksPath", hooks.to_str().unwrap()],
    )?;
    let hook = hooks.join("pre-receive");
    fs::write(&hook, "#!/bin/sh\nexit 1\n")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755))?;
    }
    fs::write(local.join("local.txt"), "reviewed")?;
    git(local, &["add", "local.txt"])?;
    let before = head(local);
    let index = index_tree(local)?;
    let status = commit_and_sync(
        local,
        &db,
        "git-test",
        "reviewed".into(),
        "topic".into(),
        before.clone(),
        index,
        Expected {
            branch: "topic".into(),
            target: configured_target(local, "topic", &Settings::default())?,
            target_identity: local_status(local, &Settings::default())?.target_identity,
        },
    )?;
    assert_eq!(status.phase, Phase::Failed, "{status:?}");
    assert!(status.message.unwrap().contains("提交成功。推送失败"));
    let after = head(local);
    assert_ne!(after, before);
    assert_eq!(repos.remote_tip(), before);
    assert_eq!(read_state(&db, "git-test")?.status.unwrap().head, after);
    fs::remove_file(hook)?;
    assert_eq!(
        synchronized(local, &Settings::default(), Mode::Sync, None).phase,
        Phase::Equal
    );
    assert_eq!(repos.remote_tip(), after);
    assert_eq!(head(local), after);
    Ok(())
}

#[test]
fn review_keeps_existing_index_and_blocks_repository_operations() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    let settings = Settings::default();
    let before = head(local);
    let empty = index_tree(local)?;
    fs::write(local.join("shared.txt"), "reviewed")?;
    git(local, &["add", "shared.txt"])?;
    fs::write(local.join("shared.txt"), "outside review")?;
    assert!(verify_commit(local, &settings, "topic", before.as_deref(), &empty).is_err());
    let index = index_tree(local)?;
    verify_commit(local, &settings, "topic", before.as_deref(), &index)?;
    super::super::operation(
        local,
        Action::Commit {
            message: "reviewed only".into(),
        },
    )?;
    assert_eq!(git(local, &["show", "HEAD:shared.txt"])?, "reviewed");
    assert_eq!(
        fs::read_to_string(local.join("shared.txt"))?,
        "outside review"
    );
    git(local, &["restore", "shared.txt"])?;
    git(local, &["branch", "feature"])?;
    commit_file(local, "trunk.txt", "trunk")?;
    git(local, &["switch", "feature"])?;
    commit_file(local, "side.txt", "side")?;
    git(local, &["switch", "topic"])?;
    git(local, &["merge", "--no-ff", "--no-commit", "feature"])?;
    let active = synchronized(local, &settings, Mode::Sync, None);
    assert_eq!(active.phase, Phase::InProgress, "{active:?}");
    assert!(active.message.unwrap().contains("merge"));
    git(local, &["merge", "--abort"])?;
    let linked = repos.directory.path().join("linked");
    git(
        local,
        &["worktree", "add", linked.to_str().unwrap(), "feature"],
    )?;
    git(&linked, &["bisect", "start"])?;
    assert_eq!(check(&linked, &settings).phase, Phase::InProgress);
    git(&linked, &["bisect", "reset"])?;
    git(&linked, &["switch", "--detach"])?;
    assert_eq!(check(&linked, &settings).phase, Phase::Detached);
    Ok(())
}

#[test]
fn history_includes_real_merge_parents_and_per_file_changes() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    git(local, &["branch", "feature"])?;
    commit_file(local, "trunk.txt", "trunk")?;
    git(local, &["switch", "feature"])?;
    commit_file(local, "side.txt", "side")?;
    git(local, &["tag", "-a", "v1", "-m", "version"])?;
    git(local, &["switch", "topic"])?;
    git(
        local,
        &["merge", "--no-ff", "-m", "merge the feature", "feature"],
    )?;
    repos.publish_other("upstream.txt")?;
    let state = ProjectState {
        status: Some(check(local, &Settings::default())),
        ..Default::default()
    };
    let commits = super::super::history(local, &state, "", 0)?;
    let merge = commits
        .iter()
        .find(|commit| commit.subject == "merge the feature")
        .unwrap();
    assert_eq!(merge.parents.len(), 2);
    assert!(commits
        .iter()
        .any(|commit| commit.refs.iter().any(|item| item.name == "v1")));
    assert!(commits
        .iter()
        .any(|commit| commit.subject == "upstream.txt"));
    let files = super::super::commit_files(local, &merge.hash)?;
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].path, "side.txt");
    let filter = super::super::history(local, &state, "refs/heads/feature", 0)?;
    assert_eq!(filter[0].subject, "side.txt");
    Ok(())
}

#[test]
fn linked_worktrees_share_an_operation_lock_and_protected_metadata() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    let linked = repos.directory.path().join("linked");
    git(local, &["branch", "linked-test"])?;
    git(
        local,
        &["worktree", "add", linked.to_str().unwrap(), "linked-test"],
    )?;
    let main = super::super::git_metadata(local)?;
    let worktree = super::super::git_metadata(&linked)?;
    let other = super::super::git_metadata(&repos.other)?;
    let directory = repos.directory.path().join("application");
    let store = SyncStore::new(&directory)?;
    let main_key = main.lock_key();
    let linked_key = worktree.lock_key();
    let other_key = other.lock_key();
    let active = store.claim(&main_key)?;
    assert!(store.try_claim(&linked_key, true)?.is_none());
    assert!(store.try_claim(&other_key, true)?.is_some());
    drop(active);
    assert!(store.try_claim(&linked_key, true)?.is_some());

    let separate = repos.directory.path().join("separate");
    fs::create_dir(&separate)?;
    let data = separate.join("private-git-data");
    git(
        &separate,
        &["init", "--separate-git-dir", data.to_str().unwrap()],
    )?;
    let metadata = super::super::git_metadata(&separate)?;
    let root = super::super::Folder(fs::canonicalize(&separate)?);
    assert!(metadata
        .check_edit(
            &root,
            &super::super::browser_edit::Edit::Delete {
                sources: vec![vec!["private-git-data".into()]],
            }
        )
        .is_err());
    Ok(())
}
