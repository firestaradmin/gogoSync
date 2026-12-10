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
fn address_records_preserve_significant_bytes_and_require_single_destination() -> Result<()> {
    for value in [
        "repo.git ",
        "repo.git\u{a0}",
        "repo.git\u{2003}",
        "path with spaces.git",
    ] {
        assert_eq!(super::super::single_record(&format!("{value}\n"))?, value);
    }
    for value in ["", "one", "one\ntwo\n", "one\r\n", "\n"] {
        assert!(super::super::single_record(value).is_err());
    }
    let repos = Repositories::new()?;
    let tail = format!("{}\u{a0}", repos.remote.display());
    git(&repos.local, &["config", "remote.upstream.pushurl", &tail])?;
    let (fetch, push) = super::super::remote_addresses(&repos.local, "upstream")?;
    assert_eq!(fetch.as_bytes(), repos.remote.to_str().unwrap().as_bytes());
    assert_eq!(push.as_bytes(), tail.as_bytes());
    assert_ne!(fetch, push);
    // Only parse local configuration: do not try to transmit to this address.
    git(
        &repos.local,
        &[
            "config",
            "--add",
            "remote.upstream.pushurl",
            repos.remote.to_str().unwrap(),
        ],
    )?;
    assert!(super::super::remote_addresses(&repos.local, "upstream").is_err());
    // Multiple fetch URLs must also be rejected even when pushurl is unique.
    git(
        &repos.local,
        &[
            "config",
            "--replace-all",
            "remote.upstream.pushurl",
            repos.remote.to_str().unwrap(),
        ],
    )?;
    assert!(super::super::remote_addresses(&repos.local, "upstream").is_ok());
    git(
        &repos.local,
        &[
            "config",
            "--add",
            "remote.upstream.url",
            repos.other.to_str().unwrap(),
        ],
    )?;
    assert!(super::super::remote_addresses(&repos.local, "upstream").is_err());
    Ok(())
}

#[test]
fn unresolved_remote_names_stay_out_of_status_and_safe_local_review_survives() -> Result<()> {
    let repos = Repositories::new()?;
    fs::write(repos.local.join("review.txt"), "safe local change")?;
    git(&repos.local, &["add", "review.txt"])?;
    let fictional = "https://fixture-user:fictional-value@example.invalid/repo.git?fixture=query";
    git(&repos.local, &["config", "branch.topic.remote", fictional])?;
    let status = local_status(&repos.local, &Settings::default())?;
    assert!(status.target.is_none() && status.target_identity.is_none());
    assert_eq!(status.phase, Phase::Dirty);
    verify_commit(
        &repos.local,
        &Settings::default(),
        "topic",
        status.head.as_deref(),
        &index_tree(&repos.local)?,
    )?;
    let json = serde_json::to_string(&status)?;
    let parsed = reqwest::Url::parse(fictional)?;
    for value in [
        parsed.username(),
        parsed.password().unwrap(),
        parsed.query().unwrap(),
    ] {
        assert!(!json.contains(value));
    }
    let settings = serde_json::json!({"targets":{"topic":{"remote":fictional,"branch":"release"}}});
    let cleaned = sanitized_settings(&settings.to_string())?;
    assert!(!cleaned.contains("fictional-value"));
    let parsed: Settings = serde_json::from_str(&cleaned)?;
    assert!(parsed.targets.is_empty());
    assert!(parsed.invalid_targets.contains("topic"));
    Ok(())
}

#[test]
fn unsupported_addresses_use_fixed_display_and_shared_input_policy() -> Result<()> {
    for address in [
        "fixture-helper::fixture-input",
        "https:opaque",
        "https:org/repo.git",
        "ssh:opaque",
        "git:team/repo.git",
        "file:repo.git",
        "data:text/plain",
        "ext:cmd",
        "unknown://example.invalid/path",
        "C:relative/repo.git",
        "-host.invalid:repo.git",
        "-review-host:team/repo.git",
        "-user@example.invalid:repo.git",
        "user:pass@example.invalid:repo.git",
        "example.invalid:repo.git?token=fixture",
        "example.invalid:repo.git#fragment",
        "https://example.invalid/repo.git ",
        " https://example.invalid/repo.git",
        "review-host:team/repo.git\t",
        "review-host:team/\u{0085}repo.git",
        "https://example.invalid/repo\u{0085}.git",
        "repo\u{0085}.git",
        "review-host:team/\u{009b}repo.git",
        "   ",
    ] {
        assert_eq!(
            super::super::clean_remote_url(address),
            "[无法安全显示的 Git 地址]",
            "{address}"
        );
        assert!(super::super::remote_url(address).is_err(), "{address}");
    }
    for (address, expected_display) in [
        (
            "https://example.invalid/repo.git",
            "https://example.invalid/repo.git",
        ),
        ("repo.git", "repo.git"),
        ("repo.git ", "repo.git "),
        (" repo.git", " repo.git"),
        ("repo.git\u{a0}", "repo.git\u{a0}"),
        (
            "git@example.invalid:path/repo.git",
            "example.invalid:path/repo.git",
        ),
        ("git@my-host:repo.git", "my-host:repo.git"),
        ("git@review-host:team/repo.git", "review-host:team/repo.git"),
        (
            "git@example.invalid:org/repo.git ",
            "example.invalid:org/repo.git ",
        ),
        ("review-host:team/repo.git", "review-host:team/repo.git"),
        ("review-host:team/repo.git ", "review-host:team/repo.git "),
        ("workbox:repo.git", "workbox:repo.git"),
        (
            "example.invalid:path/repo.git",
            "example.invalid:path/repo.git",
        ),
        (
            "git.example.invalid:org/repo.git",
            "git.example.invalid:org/repo.git",
        ),
        ("192.0.2.1:team/repo.git", "192.0.2.1:team/repo.git"),
        ("localhost:repo.git", "localhost:repo.git"),
        (
            "example.invalid:org/repo.git ",
            "example.invalid:org/repo.git ",
        ),
    ] {
        assert_eq!(super::super::remote_url(address)?, address, "{address}");
        assert_eq!(
            super::super::clean_remote_url(address),
            expected_display,
            "{address}"
        );
    }
    assert!(
        super::super::remote_url("https://fixture-user@example.invalid/repo.git").is_err()
    );
    assert_eq!(
        super::super::clean_remote_url("https://fixture-user@example.invalid/repo.git"),
        "https://example.invalid/repo.git"
    );
    let repos = Repositories::new()?;
    let spaced = repos.directory.path().join("spaced-remote.git ");
    super::super::operation(
        &repos.local,
        Action::AddRemote {
            name: "scp-no-user".into(),
            url: "example.invalid:team/repo.git".into(),
        },
    )?;
    super::super::operation(
        &repos.local,
        Action::AddRemote {
            name: "scp-alias".into(),
            url: "review-host:team/repo.git".into(),
        },
    )?;
    super::super::operation(
        &repos.local,
        Action::AddRemote {
            name: "spaced-local".into(),
            url: spaced.to_str().unwrap().into(),
        },
    )?;
    assert_eq!(
        super::super::remote_addresses(&repos.local, "scp-no-user")?.0,
        "example.invalid:team/repo.git"
    );
    assert_eq!(
        super::super::remote_addresses(&repos.local, "scp-alias")?.0,
        "review-host:team/repo.git"
    );
    assert_eq!(
        super::super::remote_addresses(&repos.local, "spaced-local")?.0,
        spaced.to_str().unwrap()
    );
    Ok(())
}

#[test]
fn recreated_explicit_remote_after_invalidation_still_requires_confirmation() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    let replacement = repos.directory.path().join("replacement.git");
    git(
        repos.directory.path(),
        &[
            "clone",
            "--bare",
            "--",
            repos.remote.to_str().unwrap(),
            replacement.to_str().unwrap(),
        ],
    )?;
    let replacement_work = repos.directory.path().join("replacement-work");
    git(
        repos.directory.path(),
        &[
            "clone",
            "--",
            replacement.to_str().unwrap(),
            replacement_work.to_str().unwrap(),
        ],
    )?;
    identify(&replacement_work)?;
    commit_file(&replacement_work, "replacement.txt", "from-replacement")?;
    git(
        &replacement_work,
        &["push", "--", "origin", "refs/heads/release"],
    )?;
    let replacement_tip = git(
        &replacement,
        &["rev-parse", "--verify", "refs/heads/release"],
    )?
    .trim()
    .to_owned();

    git(
        local,
        &["remote", "add", "backup", repos.remote.to_str().unwrap()],
    )?;
    let mut db = Connection::open_in_memory()?;
    super::super::initialize(&db)?;
    db.execute(
        "INSERT INTO repositories VALUES('git-reused','Reused','path','root')",
        [],
    )?;
    let initial_settings = serde_json::json!({
        "targets": { "topic": { "remote": "backup", "branch": "release" } },
        "autoSync": true,
        "scheduledBranch": "topic",
        "syncMinutes": 5,
        "autoRefresh": false,
        "refreshMinutes": 10
    });
    db.execute(
        "INSERT INTO repository_state(id,settings) VALUES('git-reused',?1)",
        [initial_settings.to_string()],
    )?;

    // Step 1: explicit remote disappears; scheduled sync observes it and persists invalidation.
    git(local, &["remote", "remove", "backup"])?;
    let before_local = head(local);
    let tick1 = run_repo_operation(local, &mut db, "git-reused", Some(Mode::Sync), true, None)?;
    assert_eq!(tick1.phase, Phase::ConfirmTarget, "{tick1:?}");
    let persisted = read_state(&db, "git-reused")?;
    assert!(!persisted.settings.targets.contains_key("topic"));
    assert!(persisted.settings.invalid_targets.contains("topic"));

    // Step 2: reuse the same remote name for a different endpoint carrying the same branch.
    git(
        local,
        &["remote", "add", "backup", replacement.to_str().unwrap()],
    )?;
    let tick2 = run_repo_operation(local, &mut db, "git-reused", Some(Mode::Sync), true, None)?;
    assert_eq!(tick2.phase, Phase::ConfirmTarget, "{tick2:?}");
    assert_eq!(head(local), before_local);
    assert!(!local.join("replacement.txt").exists());
    assert_eq!(
        git(
            &replacement,
            &["rev-parse", "--verify", "refs/heads/release"],
        )?
        .trim(),
        replacement_tip
    );

    // Step 3: user explicitly reconfirms backup/release pointing to repos.remote via apply_edit.
    git(
        local,
        &["remote", "set-url", "backup", repos.remote.to_str().unwrap()],
    )?;
    let original_identity = remote_identity(local, "backup")?;
    apply_edit(
        local,
        &mut db,
        "git-reused",
        Edit {
            name: "Reused".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(original_identity),
            auto_sync: true,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 5,
            auto_refresh: false,
            refresh_minutes: 10,
        },
    )?;
    let confirmed_state = read_state(&db, "git-reused")?;
    assert!(!confirmed_state.settings.invalid_targets.contains("topic"));
    assert!(confirmed_state
        .settings
        .confirmed_identities
        .contains_key("topic"));

    // Step 4: even an in-place URL swap without intermediate missing-remote observation is blocked.
    git(
        local,
        &["remote", "set-url", "backup", replacement.to_str().unwrap()],
    )?;
    let swapped = run_repo_operation(local, &mut db, "git-reused", Some(Mode::Sync), true, None)?;
    assert_eq!(swapped.phase, Phase::ConfirmTarget, "{swapped:?}");
    assert_eq!(head(local), before_local);
    assert!(!local.join("replacement.txt").exists());

    // Step 5: user explicitly confirms replacement endpoint -> scheduled fast-forward now succeeds.
    let replacement_identity = remote_identity(local, "backup")?;
    apply_edit(
        local,
        &mut db,
        "git-reused",
        Edit {
            name: "Reused".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(replacement_identity),
            auto_sync: true,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 5,
            auto_refresh: false,
            refresh_minutes: 10,
        },
    )?;
    let synced = run_repo_operation(local, &mut db, "git-reused", Some(Mode::Sync), true, None)?;
    assert_eq!(synced.phase, Phase::Equal, "{synced:?}");
    assert_eq!(head(local).as_deref(), Some(replacement_tip.as_str()));
    assert_eq!(
        fs::read_to_string(local.join("replacement.txt"))?,
        "from-replacement"
    );
    Ok(())
}

#[test]
fn unbound_and_stale_edit_identity_blocks_scheduled_writes_until_confirmed() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    repos.publish_other("incoming-a.txt")?;
    let replacement = repos.directory.path().join("replacement-b.git");
    git(
        repos.directory.path(),
        &[
            "clone",
            "--bare",
            "--",
            repos.remote.to_str().unwrap(),
            replacement.to_str().unwrap(),
        ],
    )?;
    let replacement_work = repos.directory.path().join("replacement-b-work");
    git(
        repos.directory.path(),
        &[
            "clone",
            "--",
            replacement.to_str().unwrap(),
            replacement_work.to_str().unwrap(),
        ],
    )?;
    identify(&replacement_work)?;
    commit_file(&replacement_work, "incoming-b.txt", "from-b")?;
    git(
        &replacement_work,
        &["push", "--", "origin", "refs/heads/release"],
    )?;
    let replacement_tip = git(
        &replacement,
        &["rev-parse", "--verify", "refs/heads/release"],
    )?
    .trim()
    .to_owned();

    git(
        local,
        &["remote", "add", "backup", repos.remote.to_str().unwrap()],
    )?;
    let before_local = head(local);
    let mut db = Connection::open_in_memory()?;
    super::super::initialize(&db)?;
    db.execute(
        "INSERT INTO repositories VALUES('git-unbound','Unbound','path','root')",
        [],
    )?;

    // (a) Legacy explicit mapping without confirmedIdentities must not execute scheduled writes.
    let legacy_without_binding = serde_json::json!({
        "targets": { "topic": { "remote": "backup", "branch": "release" } },
        "autoSync": true,
        "scheduledBranch": "topic",
        "syncMinutes": 5,
        "autoRefresh": false,
        "refreshMinutes": 10
    });
    db.execute(
        "INSERT INTO repository_state(id,settings) VALUES('git-unbound',?1)",
        [legacy_without_binding.to_string()],
    )?;
    let unbound_tick =
        run_repo_operation(local, &mut db, "git-unbound", Some(Mode::Sync), true, None)?;
    assert_eq!(unbound_tick.phase, Phase::ConfirmTarget, "{unbound_tick:?}");
    assert_eq!(head(local), before_local);
    assert!(!local.join("incoming-a.txt").exists());
    // Read-only overview exposes candidate identities and commit-only review stays usable.
    let overview_json = overview(local, &read_state(&db, "git-unbound")?)?;
    assert_eq!(overview_json["status"]["phase"], "confirmTarget");
    assert!(overview_json["remotes"]
        .as_array()
        .unwrap()
        .iter()
        .any(|r| r["name"] == "backup" && r["identity"]["fingerprint"].is_string()));
    assert!(overview_json["upstream"]["identity"]["fingerprint"].is_string());

    // (b) Save fails when target remote has multiple fetch URLs, and must NOT clear invalidation
    // or persist an unbound scheduled setting that later self-recovers.
    db.execute(
        "UPDATE repository_state SET settings=?2 WHERE id=?1",
        params![
            "git-unbound",
            serde_json::json!({
                "targets": {},
                "invalidTargets": ["topic"],
                "autoSync": false,
                "scheduledBranch": "topic",
                "syncMinutes": 5,
                "autoRefresh": false,
                "refreshMinutes": 10
            })
            .to_string()
        ],
    )?;
    let snapshot_before_multi = remote_identity(local, "backup")?;
    git(
        local,
        &[
            "config",
            "--add",
            "remote.backup.url",
            replacement.to_str().unwrap(),
        ],
    )?;
    let failed_save = apply_edit(
        local,
        &mut db,
        "git-unbound",
        Edit {
            name: "Unbound".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(snapshot_before_multi.clone()),
            auto_sync: true,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 5,
            auto_refresh: false,
            refresh_minutes: 10,
        },
    )
    .unwrap_err();
    assert!(
        failed_save.to_string().contains("地址身份无法核验"),
        "{failed_save:#}"
    );
    let after_failed = read_state(&db, "git-unbound")?;
    assert!(after_failed.settings.invalid_targets.contains("topic"));
    assert!(!after_failed.settings.auto_sync);
    assert!(after_failed.settings.confirmed_identities.is_empty());
    // Restoring a single URL must not let scheduled sync self-recover.
    git(
        local,
        &[
            "config",
            "--replace-all",
            "remote.backup.url",
            repos.remote.to_str().unwrap(),
        ],
    )?;
    let still_blocked =
        run_repo_operation(local, &mut db, "git-unbound", Some(Mode::Sync), true, None)?;
    assert_eq!(
        still_blocked.phase,
        Phase::ConfirmTarget,
        "{still_blocked:?}"
    );
    assert_eq!(head(local), before_local);

    // (c) Edit page snapshots backup -> repos.remote, then remote swaps in-place to replacement.git;
    // saving with the stale snapshot must be rejected and preserve invalidTargets.
    let stale_snapshot = remote_identity(local, "backup")?;
    git(
        local,
        &["remote", "set-url", "backup", replacement.to_str().unwrap()],
    )?;
    let stale_err = apply_edit(
        local,
        &mut db,
        "git-unbound",
        Edit {
            name: "Unbound".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(stale_snapshot),
            auto_sync: true,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 5,
            auto_refresh: false,
            refresh_minutes: 10,
        },
    )
    .unwrap_err();
    assert!(
        stale_err.to_string().contains("远端地址已改变"),
        "{stale_err:#}"
    );
    let after_stale = read_state(&db, "git-unbound")?;
    assert!(after_stale.settings.invalid_targets.contains("topic"));
    assert_eq!(head(local), before_local);

    // (d) Saving with the fresh matching candidate identity clears invalidTargets, binds
    // confirmedIdentities, and restores scheduled fast-forward sync.
    let fresh_snapshot = remote_identity(local, "backup")?;
    apply_edit(
        local,
        &mut db,
        "git-unbound",
        Edit {
            name: "Unbound".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(fresh_snapshot.clone()),
            auto_sync: true,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 5,
            auto_refresh: false,
            refresh_minutes: 10,
        },
    )?;
    let confirmed = read_state(&db, "git-unbound")?;
    assert!(!confirmed.settings.invalid_targets.contains("topic"));
    assert_eq!(
        confirmed.settings.confirmed_identities.get("topic"),
        Some(&fresh_snapshot.fingerprint)
    );
    let synced = run_repo_operation(local, &mut db, "git-unbound", Some(Mode::Sync), true, None)?;
    assert_eq!(synced.phase, Phase::Equal, "{synced:?}");
    assert_eq!(head(local).as_deref(), Some(replacement_tip.as_str()));
    assert_eq!(fs::read_to_string(local.join("incoming-b.txt"))?, "from-b");
    Ok(())
}

#[test]
fn stale_read_invalidation_does_not_overwrite_concurrent_edit() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    git(
        local,
        &["remote", "add", "backup", repos.remote.to_str().unwrap()],
    )?;
    let mut db = Connection::open_in_memory()?;
    super::super::initialize(&db)?;
    db.execute(
        "INSERT INTO repositories VALUES('git-race','Race','path','root')",
        [],
    )?;
    let initial_settings = serde_json::json!({
        "targets": {
            "topic": { "remote": "backup", "branch": "release" },
            "other": { "remote": "upstream", "branch": "release" }
        },
        "autoSync": true,
        "scheduledBranch": "topic",
        "syncMinutes": 5,
        "autoRefresh": false,
        "refreshMinutes": 10
    });
    db.execute(
        "INSERT INTO repository_state(id,settings) VALUES('git-race',?1)",
        [initial_settings.to_string()],
    )?;

    // Reader takes a stale snapshot while backup is missing.
    git(local, &["remote", "remove", "backup"])?;
    let stale_settings = read_state(&db, "git-race")?.settings;
    let (observed_branch, observed_target) =
        observed_invalid_explicit_target(local, &stale_settings)?
            .expect("expected missing explicit target");

    // Concurrent edit saves a new explicit target and disables autoSync before reader writes.
    let upstream_identity = remote_identity(local, "upstream")?;
    apply_edit(
        local,
        &mut db,
        "git-race",
        Edit {
            name: "Race".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "upstream".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(upstream_identity.clone()),
            auto_sync: false,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 15,
            auto_refresh: true,
            refresh_minutes: 20,
        },
    )?;

    // Stale reader tries to persist invalidation; CAS must skip without overwriting new settings.
    assert!(persist_observed_invalidation(
        &mut db,
        "git-race",
        local,
        &observed_branch,
        &observed_target,
    )?
    .is_none());
    let preserved = read_state(&db, "git-race")?.settings;
    assert_eq!(
        preserved.targets.get("topic"),
        Some(&Target {
            remote: "upstream".into(),
            branch: "release".into(),
        })
    );
    assert_eq!(
        preserved.confirmed_identities.get("topic"),
        Some(&upstream_identity.fingerprint)
    );
    assert!(preserved.invalid_targets.is_empty());
    assert!(!preserved.auto_sync);
    assert_eq!(preserved.sync_minutes, 15);
    assert!(preserved.auto_refresh);
    assert_eq!(preserved.refresh_minutes, 20);
    assert_eq!(
        preserved.targets.get("other"),
        Some(&Target {
            remote: "upstream".into(),
            branch: "release".into(),
        })
    );

    // When the latest DB still holds the same missing target while another field changed
    // concurrently (e.g. autoSync turned off), persisting invalidation preserves the new fields.
    db.execute(
        "UPDATE repository_state SET settings=?2 WHERE id=?1",
        params![
            "git-race",
            serde_json::json!({
                "targets": {
                    "topic": { "remote": "backup", "branch": "release" },
                    "other": { "remote": "upstream", "branch": "release" }
                },
                "autoSync": false,
                "scheduledBranch": "topic",
                "syncMinutes": 25,
                "autoRefresh": true,
                "refreshMinutes": 10
            })
            .to_string()
        ],
    )?;
    let updated = persist_observed_invalidation(
        &mut db,
        "git-race",
        local,
        &observed_branch,
        &observed_target,
    )?
    .expect("expected targeted invalidation");
    assert!(!updated.targets.contains_key("topic"));
    assert!(updated.invalid_targets.contains("topic"));
    assert!(!updated.auto_sync);
    assert_eq!(updated.sync_minutes, 25);
    assert!(updated.auto_refresh);
    assert!(updated.targets.contains_key("other"));
    Ok(())
}

#[test]
fn unverifiable_explicit_remote_allows_disabling_auto_sync_without_forging_confirmation()
-> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    let replacement = repos.directory.path().join("replacement-c.git");
    git(
        repos.directory.path(),
        &[
            "clone",
            "--bare",
            "--",
            repos.remote.to_str().unwrap(),
            replacement.to_str().unwrap(),
        ],
    )?;
    git(
        local,
        &["remote", "add", "backup", repos.remote.to_str().unwrap()],
    )?;
    let initial_identity = remote_identity(local, "backup")?;
    let mut db = Connection::open_in_memory()?;
    super::super::initialize(&db)?;
    db.execute(
        "INSERT INTO repositories VALUES('git-disable','Disable','path','root')",
        [],
    )?;
    apply_edit(
        local,
        &mut db,
        "git-disable",
        Edit {
            name: "Disable".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(initial_identity.clone()),
            auto_sync: true,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 5,
            auto_refresh: false,
            refresh_minutes: 10,
        },
    )?;

    // Remote becomes unverifiable (two fetch URLs).
    git(
        local,
        &[
            "config",
            "--add",
            "remote.backup.url",
            replacement.to_str().unwrap(),
        ],
    )?;

    // Keeping autoSync=true while unverifiable is still rejected.
    assert!(apply_edit(
        local,
        &mut db,
        "git-disable",
        Edit {
            name: "Disable".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: None,
            auto_sync: true,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 5,
            auto_refresh: false,
            refresh_minutes: 10,
        },
    )
    .is_err());

    // Disabling autoSync while keeping the existing explicit target succeeds and preserves old binding.
    apply_edit(
        local,
        &mut db,
        "git-disable",
        Edit {
            name: "Disable".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: None,
            auto_sync: false,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 5,
            auto_refresh: false,
            refresh_minutes: 10,
        },
    )?;
    let disabled = read_state(&db, "git-disable")?.settings;
    assert!(!disabled.auto_sync);
    assert_eq!(
        disabled.targets.get("topic"),
        Some(&Target {
            remote: "backup".into(),
            branch: "release".into(),
        })
    );
    assert_eq!(
        disabled.confirmed_identities.get("topic"),
        Some(&initial_identity.fingerprint)
    );

    // Restoring a DIFFERENT single URL still fails identity confirmation and blocks re-enabling
    // autoSync without a matching expected_identity.
    git(
        local,
        &[
            "config",
            "--replace-all",
            "remote.backup.url",
            replacement.to_str().unwrap(),
        ],
    )?;
    assert_eq!(local_status(local, &disabled)?.phase, Phase::ConfirmTarget);
    assert!(apply_edit(
        local,
        &mut db,
        "git-disable",
        Edit {
            name: "Disable".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(initial_identity),
            auto_sync: true,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 5,
            auto_refresh: false,
            refresh_minutes: 10,
        },
    )
    .is_err());
    let fresh_identity = remote_identity(local, "backup")?;
    apply_edit(
        local,
        &mut db,
        "git-disable",
        Edit {
            name: "Disable".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(fresh_identity.clone()),
            auto_sync: true,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 5,
            auto_refresh: false,
            refresh_minutes: 10,
        },
    )?;
    let reenabled = read_state(&db, "git-disable")?.settings;
    assert!(reenabled.auto_sync);
    assert_eq!(
        reenabled.confirmed_identities.get("topic"),
        Some(&fresh_identity.fingerprint)
    );
    Ok(())
}

#[test]
fn reenabling_auto_sync_requires_checking_out_and_verifying_scheduled_branch() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    git(
        local,
        &["remote", "add", "backup", repos.remote.to_str().unwrap()],
    )?;
    git(local, &["branch", "stable"])?;
    // Leave topic without a Git upstream so switching to topic mirrors the review scenario.
    git(local, &["config", "--unset", "branch.topic.remote"])?;
    git(local, &["config", "--unset", "branch.topic.merge"])?;
    git(local, &["switch", "stable"])?;

    let mut db = Connection::open_in_memory()?;
    super::super::initialize(&db)?;
    db.execute(
        "INSERT INTO repositories VALUES('git-cross','Cross','path','root')",
        [],
    )?;
    let backup_identity = remote_identity(local, "backup")?;
    apply_edit(
        local,
        &mut db,
        "git-cross",
        Edit {
            name: "Cross".into(),
            branch: "stable".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(backup_identity.clone()),
            auto_sync: true,
            scheduled_branch: Some("stable".into()),
            sync_minutes: 5,
            auto_refresh: false,
            refresh_minutes: 10,
        },
    )?;

    // Case 3: while autoSync is ALREADY enabled on stable, routine edits from topic may keep stable.
    git(local, &["switch", "topic"])?;
    apply_edit(
        local,
        &mut db,
        "git-cross",
        Edit {
            name: "Cross Renamed".into(),
            branch: "topic".into(),
            target: None,
            expected_identity: None,
            auto_sync: true,
            scheduled_branch: Some("stable".into()),
            sync_minutes: 15,
            auto_refresh: true,
            refresh_minutes: 20,
        },
    )?;
    let kept = read_state(&db, "git-cross")?.settings;
    assert!(kept.auto_sync);
    assert_eq!(kept.scheduled_branch.as_deref(), Some("stable"));
    assert_eq!(kept.sync_minutes, 15);
    assert_eq!(
        kept.confirmed_identities.get("stable"),
        Some(&backup_identity.fingerprint)
    );

    // Disable autoSync on stable after backup becomes ambiguous (two fetch URLs).
    git(local, &["switch", "stable"])?;
    git(
        local,
        &[
            "config",
            "--add",
            "remote.backup.url",
            repos.other.to_str().unwrap(),
        ],
    )?;
    apply_edit(
        local,
        &mut db,
        "git-cross",
        Edit {
            name: "Cross Renamed".into(),
            branch: "stable".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: None,
            auto_sync: false,
            scheduled_branch: Some("stable".into()),
            sync_minutes: 15,
            auto_refresh: true,
            refresh_minutes: 20,
        },
    )?;
    assert!(!read_state(&db, "git-cross")?.settings.auto_sync);

    // Case 1: switch to topic (no upstream) and try re-enabling autoSync while keeping stable.
    git(local, &["switch", "topic"])?;
    let cross_err = apply_edit(
        local,
        &mut db,
        "git-cross",
        Edit {
            name: "Cross Renamed".into(),
            branch: "topic".into(),
            target: None,
            expected_identity: None,
            auto_sync: true,
            scheduled_branch: Some("stable".into()),
            sync_minutes: 15,
            auto_refresh: true,
            refresh_minutes: 20,
        },
    )
    .unwrap_err();
    assert!(
        cross_err.to_string().contains("请先检出所选定时分支"),
        "{cross_err:#}"
    );
    assert!(!read_state(&db, "git-cross")?.settings.auto_sync);

    // Case 2a: re-enabling on current branch topic with a verified explicit target succeeds.
    let upstream_identity = remote_identity(local, "upstream")?;
    apply_edit(
        local,
        &mut db,
        "git-cross",
        Edit {
            name: "Cross Renamed".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "upstream".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(upstream_identity.clone()),
            auto_sync: true,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 15,
            auto_refresh: true,
            refresh_minutes: 20,
        },
    )?;
    let on_topic = read_state(&db, "git-cross")?.settings;
    assert!(on_topic.auto_sync);
    assert_eq!(on_topic.scheduled_branch.as_deref(), Some("topic"));
    assert_eq!(
        on_topic.confirmed_identities.get("topic"),
        Some(&upstream_identity.fingerprint)
    );

    // Case 2b: disable again, fix backup back to a single URL, switch to stable, and verify re-enable.
    apply_edit(
        local,
        &mut db,
        "git-cross",
        Edit {
            name: "Cross Renamed".into(),
            branch: "topic".into(),
            target: Some(Target {
                remote: "upstream".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(upstream_identity),
            auto_sync: false,
            scheduled_branch: Some("topic".into()),
            sync_minutes: 15,
            auto_refresh: true,
            refresh_minutes: 20,
        },
    )?;
    git(
        local,
        &[
            "config",
            "--replace-all",
            "remote.backup.url",
            repos.remote.to_str().unwrap(),
        ],
    )?;
    git(local, &["switch", "stable"])?;
    let verified_stable = remote_identity(local, "backup")?;
    apply_edit(
        local,
        &mut db,
        "git-cross",
        Edit {
            name: "Cross Renamed".into(),
            branch: "stable".into(),
            target: Some(Target {
                remote: "backup".into(),
                branch: "release".into(),
            }),
            expected_identity: Some(verified_stable.clone()),
            auto_sync: true,
            scheduled_branch: Some("stable".into()),
            sync_minutes: 15,
            auto_refresh: true,
            refresh_minutes: 20,
        },
    )?;
    let restored_stable = read_state(&db, "git-cross")?.settings;
    assert!(restored_stable.auto_sync);
    assert_eq!(restored_stable.scheduled_branch.as_deref(), Some("stable"));
    assert_eq!(
        restored_stable.confirmed_identities.get("stable"),
        Some(&verified_stable.fingerprint)
    );
    Ok(())
}

#[test]
fn invalidated_explicit_target_never_falls_back_to_git_upstream() -> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    repos.publish_other("remote-change.txt")?;
    let before_local = head(local);
    let before_remote = repos.remote_tip();
    let mut db = Connection::open_in_memory()?;
    super::super::initialize(&db)?;
    db.execute(
        "INSERT INTO repositories VALUES('git-migrated','Migrated','path','root')",
        [],
    )?;
    let legacy_settings = serde_json::json!({
        "targets": {
            "topic": { "remote": "中文远端", "branch": "custom" },
            "kept": { "remote": "upstream", "branch": "release" }
        },
        "autoSync": true,
        "scheduledBranch": "topic",
        "syncMinutes": 5,
        "autoRefresh": false,
        "refreshMinutes": 10
    });
    db.execute(
        "INSERT INTO repository_state(id,settings) VALUES('git-migrated',?1)",
        [legacy_settings.to_string()],
    )?;
    db.pragma_update(None, "user_version", 1)?;
    db.execute("UPDATE credential_cleanup SET phase=0 WHERE id=1", [])?;
    super::super::initialize(&db)?;

    let state = read_state(&db, "git-migrated")?;
    assert!(!state.settings.targets.contains_key("topic"));
    assert_eq!(
        state.settings.targets.get("kept"),
        Some(&Target {
            remote: "upstream".into(),
            branch: "release".into(),
        })
    );
    assert!(state.settings.invalid_targets.contains("topic"));
    assert!(state.settings.auto_sync);
    assert_eq!(state.settings.scheduled_branch.as_deref(), Some("topic"));

    let checked = check(local, &state.settings);
    assert_eq!(checked.phase, Phase::ConfirmTarget, "{checked:?}");
    assert!(checked.target.is_none() && checked.target_identity.is_none());
    assert!(checked.remote_error.is_some());
    assert!(checked.remote_head.is_none());

    let scheduled_result = scheduled_sync(local, &state.settings, Mode::Sync)?;
    assert_eq!(
        scheduled_result.phase,
        Phase::ConfirmTarget,
        "{scheduled_result:?}"
    );
    for mode in [Mode::Sync, Mode::Pull, Mode::Push] {
        let result = synchronized(local, &state.settings, mode, None);
        assert_eq!(result.phase, Phase::ConfirmTarget, "{result:?}");
    }
    assert_eq!(head(local), before_local);
    assert_eq!(repos.remote_tip(), before_remote);
    assert!(!local.join("remote-change.txt").exists());

    // Local commit-only review stays usable while commit-and-sync refuses unconfirmed targets.
    fs::write(local.join("local-only.txt"), "reviewed")?;
    git(local, &["add", "local-only.txt"])?;
    let dirty = local_status(local, &state.settings)?;
    assert_eq!(dirty.phase, Phase::Dirty);
    assert!(dirty.remote_error.is_some());
    let index = index_tree(local)?;
    let expected = Expected {
        branch: dirty.branch.clone(),
        target: dirty.target.clone(),
        target_identity: dirty.target_identity.clone(),
    };
    assert!(commit_and_sync(
        local,
        &mut db,
        "git-migrated",
        "blocked".into(),
        "topic".into(),
        before_local.clone(),
        index.clone(),
        expected,
    )
    .is_err());
    assert_eq!(head(local), before_local);
    verify_commit(local, &state.settings, "topic", before_local.as_deref(), &index)?;
    super::super::operation(
        local,
        Action::Commit {
            message: "commit only".into(),
        },
    )?;
    assert_ne!(head(local), before_local);
    assert_eq!(repos.remote_tip(), before_remote);

    // A syntactically valid explicit target whose remote was deleted must not fall back either.
    let mut removed_target = Settings::default();
    removed_target.targets.insert(
        "topic".into(),
        Target {
            remote: "deleted-remote".into(),
            branch: "custom".into(),
        },
    );
    let removed_status = synchronized(local, &removed_target, Mode::Sync, None);
    assert_eq!(removed_status.phase, Phase::ConfirmTarget, "{removed_status:?}");
    assert_eq!(repos.remote_tip(), before_remote);
    Ok(())
}

#[test]
fn unverifiable_target_identity_blocks_fast_forward_and_writes_while_keeping_commit_only()
-> Result<()> {
    let repos = Repositories::new()?;
    let local = &repos.local;
    let settings = Settings::default();
    repos.publish_other("incoming.txt")?;
    let before_local = head(local);
    let before_remote = repos.remote_tip();

    // Configure an ambiguous fetch URL set alongside a single push URL.
    git(
        local,
        &[
            "config",
            "remote.upstream.pushurl",
            repos.remote.to_str().unwrap(),
        ],
    )?;
    git(
        local,
        &[
            "config",
            "--add",
            "remote.upstream.url",
            repos.other.to_str().unwrap(),
        ],
    )?;

    let local_view = local_status(local, &settings)?;
    assert_eq!(local_view.phase, Phase::ConfirmTarget, "{local_view:?}");
    assert_eq!(
        local_view.target,
        Some(Target {
            remote: "upstream".into(),
            branch: "release".into(),
        })
    );
    assert!(local_view.target_identity.is_none());
    assert!(local_view.remote_error.is_some());

    let listed = remotes(local)?;
    assert_eq!(
        listed.iter().find(|r| r.name == "upstream").unwrap().url,
        "[无法安全显示的 Git 地址]"
    );

    let refreshed = check(local, &settings);
    assert_eq!(refreshed.phase, Phase::ConfirmTarget, "{refreshed:?}");
    assert!(refreshed.remote_head.is_none() && refreshed.behind.is_none());

    let unverified_expected = Expected {
        branch: "topic".into(),
        target: local_view.target.clone(),
        target_identity: None,
    };
    let mut scheduled_settings = settings.clone();
    scheduled_settings.auto_sync = true;
    scheduled_settings.scheduled_branch = Some("topic".into());
    let scheduled_result = scheduled_sync(local, &scheduled_settings, Mode::Sync)?;
    assert_eq!(
        scheduled_result.phase,
        Phase::ConfirmTarget,
        "{scheduled_result:?}"
    );
    for (mode, expected) in [
        (Mode::Sync, None),
        (Mode::Pull, None),
        (Mode::Pull, Some(&unverified_expected)),
        (Mode::Push, Some(&unverified_expected)),
    ] {
        let result = synchronized(local, &settings, mode, expected);
        assert_eq!(result.phase, Phase::ConfirmTarget, "{result:?}");
    }
    assert_eq!(head(local), before_local);
    assert!(!local.join("incoming.txt").exists());

    // Overview must not mask the unverified identity with an older cached Behind status.
    let mut stale = Status::new();
    stale.phase = Phase::Behind;
    stale.branch = "topic".into();
    stale.head = before_local.clone();
    stale.target = local_view.target.clone();
    let overview_json = overview(
        local,
        &ProjectState {
            settings: settings.clone(),
            status: Some(stale),
            ..Default::default()
        },
    )?;
    assert_eq!(overview_json["status"]["phase"], "confirmTarget");

    // Dirty worktree still allows read-only refresh and commit-only, while refusing commit-and-sync.
    let mut db = Connection::open_in_memory()?;
    super::super::initialize(&db)?;
    db.execute(
        "INSERT INTO repositories VALUES('git-unverified','Unverified','path','root')",
        [],
    )?;
    fs::write(local.join("note.txt"), "local work")?;
    git(local, &["add", "note.txt"])?;
    let dirty_refresh = check(local, &settings);
    assert_eq!(dirty_refresh.phase, Phase::Dirty);
    assert!(dirty_refresh.remote_error.is_some());
    assert!(dirty_refresh.remote_head.is_none());
    let index = index_tree(local)?;
    assert!(commit_and_sync(
        local,
        &mut db,
        "git-unverified",
        "blocked".into(),
        "topic".into(),
        before_local.clone(),
        index.clone(),
        unverified_expected,
    )
    .is_err());
    assert_eq!(head(local), before_local);
    verify_commit(local, &settings, "topic", before_local.as_deref(), &index)?;
    super::super::operation(
        local,
        Action::Commit {
            message: "local commit".into(),
        },
    )?;
    assert_ne!(head(local), before_local);
    assert_eq!(repos.remote_tip(), before_remote);

    // Restoring a single fetch+push URL makes normal sync work again (diverged here due to local commit).
    git(
        local,
        &[
            "config",
            "--replace-all",
            "remote.upstream.url",
            repos.remote.to_str().unwrap(),
        ],
    )?;
    let restored = check(local, &settings);
    assert_eq!(restored.phase, Phase::Diverged, "{restored:?}");
    assert!(restored.target_identity.is_some());
    Ok(())
}

#[test]
fn credential_cleanup_retries_busy_wal_without_invalidating_new_status() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let file = directory.path().join("retry.sqlite3");
    let db = Connection::open(&file)?;
    super::super::initialize(&db)?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.execute(
        "INSERT INTO repositories VALUES('test','Test','path','root')",
        [],
    )?;
    db.execute(
        "INSERT INTO repository_state(id,status) VALUES('test','fictional-legacy-cache')",
        [],
    )?;
    db.pragma_update(None, "user_version", 0)?;
    db.execute("UPDATE credential_cleanup SET phase=0 WHERE id=1", [])?;
    let reader = Connection::open(&file)?;
    reader.execute_batch("BEGIN;")?;
    let _: String =
        reader.query_row("SELECT status FROM repository_state", [], |row| row.get(0))?;
    let blocked = super::super::initialize(&db).unwrap_err();
    assert!(
        blocked.to_string().contains("凭据清理尚未完成"),
        "{blocked}"
    );
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))?,
        0
    );
    assert_eq!(
        db.query_row("SELECT phase FROM credential_cleanup", [], |row| row
            .get::<_, i64>(0))?,
        1
    );
    assert!(read_state(&db, "test")?.status.is_none());
    let mut safe = Status::new();
    safe.phase = Phase::Equal;
    safe.message = Some("new safe cache".into());
    save_check(&db, "test", &safe, false)?;
    reader.execute_batch("COMMIT;")?;
    let workers: Vec<_> = (0..2)
        .map(|_| {
            let file = file.clone();
            std::thread::spawn(move || -> Result<()> {
                let connection = Connection::open(file)?;
                super::super::initialize(&connection)?;
                assert_eq!(
                    read_state(&connection, "test")?
                        .status
                        .unwrap()
                        .message
                        .as_deref(),
                    Some("new safe cache")
                );
                Ok(())
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap()?;
    }
    super::super::initialize(&db)?;
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))?,
        2
    );
    assert_eq!(
        read_state(&db, "test")?.status.unwrap().message.as_deref(),
        Some("new safe cache")
    );
    Ok(())
}

#[test]
fn credential_identity_is_redacted_and_changes_invalidate_history() -> Result<()> {
    let repos = Repositories::new()?;
    let initial = check(&repos.local, &Settings::default());
    let state = ProjectState {
        status: Some(initial),
        ..Default::default()
    };
    assert!(history_target(&repos.local, &state)?.is_some());
    let fake = "https://fixture-user:fixture-password@example.invalid/repo.git?access_token=fixture-token#fixture-fragment";
    git(&repos.local, &["remote", "set-url", "upstream", fake])?;
    let identity = target_identity(
        &repos.local,
        &Target {
            remote: "upstream".into(),
            branch: "release".into(),
        },
    )?;
    let status = local_status(&repos.local, &Settings::default())?;
    let json = serde_json::to_string(&status)?;
    for secret in [
        "fixture-user",
        "fixture-password",
        "fixture-token",
        "fixture-fragment",
    ] {
        assert!(!json.contains(secret));
    }
    assert_eq!(identity.fetch_url, "https://example.invalid/repo.git");
    assert!(history_target(&repos.local, &state)?.is_none());
    assert!(history_target(&repos.local, &ProjectState::default())?.is_none());
    let db = Connection::open_in_memory()?;
    super::super::initialize(&db)?;
    db.execute(
        "INSERT INTO repositories VALUES('test','Test','path','root')",
        [],
    )?;
    save_check(&db, "test", &status, false)?;
    let persisted: String =
        db.query_row("SELECT status FROM repository_state", [], |row| row.get(0))?;
    assert_eq!(json, persisted);
    git(&repos.local, &["remote", "set-url", "upstream", "https://fixture-user:changed-password@example.invalid/repo.git?access_token=changed-token"])?;
    assert_ne!(
        local_status(&repos.local, &Settings::default())?.target_identity,
        Some(identity)
    );
    // A local failing hook simulates diagnostics with fictional credentials;
    // no credential-bearing transport is contacted.
    let hook = repos.local.join(".git/hooks/pre-commit");
    fs::write(&hook, format!("#!/bin/sh\necho '{fake}' >&2\nexit 1\n"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755))?;
    }
    let error = git(&repos.local, &["commit", "--allow-empty", "-m", "fixture"]).unwrap_err();
    let rendered = format!("{error:#}");
    for secret in ["fixture-user", "fixture-password", "fixture-token"] {
        assert!(!rendered.contains(secret));
    }
    Ok(())
}

#[test]
fn upgrade_erases_legacy_credential_status_from_sqlite() -> Result<()> {
    let directory = tempfile::tempdir()?;
    let file = directory.path().join("legacy.sqlite3");
    let db = Connection::open(&file)?;
    super::super::initialize(&db)?;
    db.pragma_update(None, "journal_mode", "WAL")?;
    db.execute(
        "INSERT INTO repositories VALUES('test','Test','path','root')",
        [],
    )?;
    db.execute("INSERT INTO repository_state(id,status) VALUES('test',?1)", [r#"{"targetIdentity":{"fetchUrl":"https://fake-user:fake-password@example.invalid/repo?token=fake-token"},"message":"fake-password"}"#])?;
    db.pragma_update(None, "user_version", 0)?;
    db.execute("DELETE FROM credential_cleanup", [])?;
    db.execute("INSERT INTO credential_cleanup VALUES(1,0)", [])?;
    super::super::initialize(&db)?;
    assert!(read_state(&db, "test")?.status.is_none());
    let wal = directory.path().join("legacy.sqlite3-wal");
    if wal.exists() {
        let bytes = fs::read(wal)?;
        assert!(!bytes
            .windows("fake-token".len())
            .any(|window| window == b"fake-token"));
    }
    super::super::initialize(&db)?;
    drop(db);
    let bytes = fs::read(file)?;
    for secret in ["fake-user", "fake-password", "fake-token"] {
        assert!(!bytes
            .windows(secret.len())
            .any(|window| window == secret.as_bytes()));
    }
    Ok(())
}

#[test]
fn git_children_enforce_original_graph_policy() -> Result<()> {
    let repos = Repositories::new()?;
    let hook = repos.local.join(".git/hooks/pre-commit");
    let null_file = if cfg!(windows) { "NUL" } else { "/dev/null" };
    // A benign hook checks the actual environment of the production Git child.
    // No replacement graph or rewrite payload is constructed.
    fs::write(&hook, format!("#!/bin/sh\ntest \"$GIT_NO_REPLACE_OBJECTS\" = 1 && test \"$GIT_GRAFT_FILE\" = '{null_file}'\n"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755))?;
    }
    git(
        &repos.local,
        &["commit", "--allow-empty", "-m", "original graph policy"],
    )?;
    assert_eq!(
        synchronized(&repos.local, &Settings::default(), Mode::Sync, None).phase,
        Phase::Equal
    );
    Ok(())
}

#[test]
fn configured_rewrites_are_refused_before_conditional_push() -> Result<()> {
    let repos = Repositories::new()?;
    let initial = check(&repos.local, &Settings::default());
    commit_file(&repos.local, "safe.txt", "safe")?;
    // An unused fictional rewrite is enough to exercise the fail-closed policy.
    // Both real fixture bare repositories must remain unchanged.
    git(
        &repos.local,
        &[
            "config",
            "url.fixture-unused.pushInsteadOf",
            "fixture-unused:",
        ],
    )?;
    let result = synchronized(&repos.local, &Settings::default(), Mode::Sync, None);
    assert_eq!(result.phase, Phase::Failed);
    assert!(result.message.unwrap().contains("重写规则"));
    assert_eq!(repos.remote_tip(), initial.remote_head);
    assert_eq!(head(&repos.other), initial.remote_head);
    git(
        &repos.local,
        &["config", "--remove-section", "url.fixture-unused"],
    )?;
    assert_eq!(
        synchronized(&repos.local, &Settings::default(), Mode::Sync, None).phase,
        Phase::Equal
    );
    Ok(())
}

#[test]
fn confirmation_blocks_target_and_url_changes_including_absent_target() -> Result<()> {
    for change in ["branch", "url", "pushurl", "absent"] {
        let repos = Repositories::new()?;
        let local = &repos.local;
        let mut db = Connection::open_in_memory()?;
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
            &mut db,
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
    assert!(status.target.is_none() && status.target_identity.is_none());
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
    let mut db = Connection::open_in_memory()?;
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
        &mut db,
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
    let mut db = Connection::open_in_memory()?;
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
        &mut db,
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

#[test]
fn lightweight_git_schedule_query_ignores_status_json_and_running_repos() -> Result<()> {
    let db = Connection::open_in_memory()?;
    super::super::initialize(&db)?;
    for (id, settings, last_attempt, last_check, status) in [
        (
            "due-sync",
            serde_json::json!({"autoSync": true, "syncMinutes": 10, "autoRefresh": true, "refreshMinutes": 5}),
            Some(1000i64),
            Some(1000i64),
            Some("{corrupted-status-blob"),
        ),
        (
            "due-refresh",
            serde_json::json!({"autoSync": false, "syncMinutes": 10, "autoRefresh": true, "refreshMinutes": 5}),
            None,
            Some(1200i64),
            Some("{also-corrupted"),
        ),
        (
            "not-due",
            serde_json::json!({"autoSync": true, "syncMinutes": 10, "autoRefresh": true, "refreshMinutes": 5}),
            Some(1500i64),
            Some(1500i64),
            None,
        ),
        (
            "running",
            serde_json::json!({"autoSync": true, "syncMinutes": 10, "autoRefresh": false, "refreshMinutes": 5}),
            Some(1000i64),
            None,
            None,
        ),
    ] {
        db.execute(
            "INSERT INTO repositories(id, name, path, root) VALUES(?1, ?1, ?1, ?1)",
            [id],
        )?;
        db.execute(
            "INSERT INTO repository_state(id, settings, updated, last_attempt, last_check, status) VALUES(?1, ?2, 1, ?3, ?4, ?5)",
            params![id, settings.to_string(), last_attempt, last_check, status],
        )?;
    }

    let running: std::collections::HashSet<String> = ["running".to_string()].into_iter().collect();
    let due = due_schedule_entries(&db, &running, 1700)?;
    assert_eq!(
        due,
        vec![
            ScheduledGitWork {
                id: "due-sync".into(),
                mode: Some(Mode::Sync),
            },
            ScheduledGitWork {
                id: "due-refresh".into(),
                mode: None,
            },
        ]
    );
    Ok(())
}
