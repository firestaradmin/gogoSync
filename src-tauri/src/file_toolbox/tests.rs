use super::*;
use serde_json::{json, Value};
use std::time::Instant;

fn file(root: &Path, name: &str, bytes: &[u8]) -> PathBuf {
    let path = root.join(name);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(&path, bytes).unwrap();
    path
}

fn request(source: &Path, target: &Path, fields: Value) -> organize::Request {
    let mut args = json!({
        "source": source, "target": target, "action": "copy", "kind": "all",
        "extensions": "", "minimum": null, "maximum": null, "rescan": true,
    });
    args.as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    serde_json::from_value(args).unwrap()
}

fn rule(mut args: Value) -> rename::Rule {
    args["preserveExtension"] = json!(true);
    serde_json::from_value(args).unwrap()
}

#[test]
fn rename_numbering_supports_swaps_chains_and_case_only_names() {
    let root = tempfile::tempdir().unwrap();
    let journal = root.path().join("journal");
    let one = file(root.path(), "1.txt", b"one");
    let two = file(root.path(), "2.txt", b"two");
    let original = vec![two.clone(), one.clone()];
    let numbering = || rule(json!({"mode":"number", "start":2, "step":-1, "digits":1}));
    let first = Job::new();
    let first_plan = rename::prepare(&first, original.clone(), numbering()).unwrap();
    let plan = first.report.lock().unwrap();
    assert!(plan.rows[0].source.ends_with("1.txt") && plan.rows[0].target.ends_with("2.txt"));
    drop(plan);
    let second = Job::new();
    rename::prepare(&second, original.into_iter().rev().collect(), numbering()).unwrap();
    assert_eq!(
        first.report.lock().unwrap().rows[0].target,
        second.report.lock().unwrap().rows[0].target
    );
    rename::execute(&first, first_plan, &journal);
    assert_eq!(fs::read(&one).unwrap(), b"two");
    assert_eq!(fs::read(&two).unwrap(), b"one");

    let job = Job::new();
    let plan = rename::prepare(
        &job,
        vec![one.clone(), two.clone()],
        rule(json!({"mode":"number", "start":2, "step":1, "digits":1})),
    )
    .unwrap();
    rename::execute(&job, plan, &journal);
    assert!(!one.exists());
    assert_eq!(fs::read(&two).unwrap(), b"two");
    assert_eq!(fs::read(root.path().join("3.txt")).unwrap(), b"one");

    let lowercase = file(root.path(), "a.txt", b"letters");
    let job = Job::new();
    let plan = rename::prepare(
        &job,
        vec![lowercase],
        rule(json!({"mode":"replace","find":"a","replacement":"A"})),
    )
    .unwrap();
    rename::execute(&job, plan, &journal);
    assert!(fs::read_dir(root.path())
        .unwrap()
        .any(|entry| entry.unwrap().file_name() == "A.txt"));
}

#[test]
fn rename_rolls_back_chain_without_overwriting_late_target() {
    let root = tempfile::tempdir().unwrap();
    let one = file(root.path(), "1.txt", b"one");
    // NTFS tunneling can adopt the vacated target's creation time during rename.
    std::thread::sleep(std::time::Duration::from_millis(30));
    let two = file(root.path(), "2.txt", b"two");
    let job = Job::new();
    let plan = rename::prepare(
        &job,
        vec![one.clone(), two.clone()],
        rule(json!({"mode":"number", "start":2, "step":1, "digits":1})),
    )
    .unwrap();
    let occupied = file(root.path(), "3.txt", b"external");
    rename::execute(&job, plan, &root.path().join("journal"));
    assert_eq!(job.report.lock().unwrap().counts.failed, 2);
    assert_eq!(fs::read(&one).unwrap(), b"one");
    assert_eq!(fs::read(&two).unwrap(), b"two");
    assert_eq!(fs::read(occupied).unwrap(), b"external");
}

#[test]
fn rename_preserves_graphemes_and_reports_conflicts_or_changed_identity() {
    let root = tempfile::tempdir().unwrap();
    let name = "中e\u{301}👩‍💻";
    let path = file(root.path(), &format!("{name}.txt"), b"body");
    let job = Job::new();
    let plan = rename::prepare(
        &job,
        vec![path.clone()],
        rule(json!({
            "mode":"insert", "start":7, "step":1, "digits":2, "position":2,
        })),
    )
    .unwrap();
    assert!(job.report.lock().unwrap().rows[0]
        .target
        .ends_with("中e\u{301}07👩‍💻.txt"));
    rename::execute(&job, plan, &root.path().join("journal"));
    assert_eq!(
        fs::read(root.path().join("中e\u{301}07👩‍💻.txt")).unwrap(),
        b"body"
    );

    let inputs = vec![
        file(root.path(), "a1.txt", b"one"),
        file(root.path(), "a2.txt", b"two"),
    ];
    let job = Job::new();
    rename::prepare(
        &job,
        inputs.clone(),
        rule(json!({"mode":"remove","count":1,"tail":true})),
    )
    .unwrap();
    assert_eq!(job.report.lock().unwrap().counts.failed, 2);
    let job = Job::new();
    rename::prepare(
        &job,
        vec![inputs[0].clone()],
        rule(json!({"mode":"replace","find":"a1","replacement":"CON"})),
    )
    .unwrap();
    assert_eq!(job.report.lock().unwrap().counts.failed, 1);

    let job = Job::new();
    let old_time = fs::metadata(&inputs[0]).unwrap().modified().unwrap();
    let plan = rename::prepare(
        &job,
        vec![inputs[0].clone()],
        rule(json!({"mode":"suffix","text":"-renamed"})),
    )
    .unwrap();
    fs::rename(&inputs[0], root.path().join("unselected.txt")).unwrap();
    fs::write(&inputs[0], b"new").unwrap();
    fs::File::options()
        .write(true)
        .open(&inputs[0])
        .unwrap()
        .set_modified(old_time)
        .unwrap();
    rename::execute(&job, plan, &root.path().join("journal"));
    assert_eq!(job.report.lock().unwrap().counts.failed, 1);
    assert_eq!(fs::read(&inputs[0]).unwrap(), b"new");
}

#[test]
fn organize_filters_recursively_preserves_paths_and_reports_late_conflicts() {
    let root = tempfile::tempdir().unwrap();
    let target = root.path().join("output");
    fs::create_dir(&target).unwrap();
    let source = root.path().join("input");
    file(&source, "one/同名.txt", b"111");
    file(&source, "two/同名.TXT", b"222");
    file(&source, "limit.txt", b"123456");
    file(&source, "image.png", b"345");
    file(&source, ".git/private.txt", b"555");
    file(&source, ".gogosync/private.txt", b"555");
    file(&source, ".gogosync-tmp-marker", b"555");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&source, source.join("loop")).unwrap();
    let job = Job::new();
    let plan = organize::prepare(
        &job,
        request(
            &source,
            &target,
            json!({"kind":"document", "extensions":".TXT", "minimum":3, "maximum":3}),
        ),
    )
    .unwrap();
    assert_eq!(job.report.lock().unwrap().counts.ready, 2);
    let existing = file(&target, "existing.txt", b"external");
    // Target directories created between preview and apply are rejected.
    let late = file(&target, "two/同名.TXT", b"external");
    organize::execute(&job, plan, &root.path().join("journal"));
    assert_eq!(job.report.lock().unwrap().counts.done, 1);
    assert_eq!(job.report.lock().unwrap().counts.failed, 1);
    assert_eq!(fs::read(target.join("one/同名.txt")).unwrap(), b"111");
    assert_eq!(fs::read(late).unwrap(), b"external");
    assert_eq!(fs::read(existing).unwrap(), b"external");
    assert!(source.join("one/同名.txt").exists());
    assert!(!target.join(".git").exists());
    assert!(organize::prepare(&Job::new(), request(&source, &source, json!({}))).is_err());
    assert!(organize::prepare(
        &Job::new(),
        request(&source, &source.join("one"), json!({}))
    )
    .is_err());
}

#[test]
fn organize_move_is_single_use_and_cancellation_preserves_unstarted_files() {
    let root = tempfile::tempdir().unwrap();
    let target = root.path().join("out");
    fs::create_dir(&target).unwrap();
    let source = root.path().join("in");
    let original = file(&source, "one.txt", b"source");
    let job = Job::new();
    let args = || request(&source, &target, json!({"action":"move"}));
    let plan = organize::prepare(&job, args()).unwrap();
    job.cancel.store(true, Relaxed);
    organize::execute(&job, plan, &root.path().join("journal"));
    job.finish(Ok(None));
    assert_eq!(job.report.lock().unwrap().counts.cancelled, 1);
    assert!(original.is_file());
    let job = Job::new();
    let plan = organize::prepare(&job, args()).unwrap();
    organize::execute(&job, plan, &root.path().join("journal"));
    assert_eq!(job.report.lock().unwrap().counts.done, 1);
    assert_eq!(fs::read(target.join("one.txt")).unwrap(), b"source");
    assert!(!original.exists());
}

#[test]
fn renamed_parent_is_rejected_even_when_original_file_identity_is_preserved() {
    let root = tempfile::tempdir().unwrap();
    let parent = root.path().join("input");
    let input = file(&parent, "one.txt", b"one");
    let job = Job::new();
    let plan = rename::prepare(
        &job,
        vec![input.clone()],
        rule(json!({"mode":"prefix","text":"new-"})),
    )
    .unwrap();
    let old_parent = root.path().join("moved-parent");
    fs::rename(&parent, &old_parent).unwrap();
    fs::create_dir(&parent).unwrap();
    fs::rename(old_parent.join("one.txt"), &input).unwrap();
    rename::execute(&job, plan, &root.path().join("journal"));
    assert_eq!(job.report.lock().unwrap().counts.failed, 1);
    assert_eq!(fs::read(input).unwrap(), b"one");
    assert!(!parent.join("new-one.txt").exists());
}

#[test]
fn interrupted_rename_journal_is_read_only_and_finds_staged_or_published_files() {
    let root = tempfile::tempdir().unwrap();
    let journal = root.path().join("journal");
    let source = file(root.path(), "one.txt", b"original");
    let temporary = root.path().join(".gogosync-tmp-test");
    let target = root.path().join("two.txt");
    let stamp = Stamp::read(&source).unwrap();
    recovery::save(
        &journal,
        &Job::new(),
        &[recovery::Item {
            source: &source,
            temporary: Some(&temporary),
            target: &target,
            copy: None,
            source_stamp: &stamp,
            copy_stamp: None,
        }],
    )
    .unwrap();
    stamp.move_to(&source, &temporary).unwrap();
    for _ in 0..2 {
        let page = recovery::inspect(&journal).unwrap();
        let page = serde_json::to_value(page).unwrap();
        assert!(page["entries"][0]["message"]
            .as_str()
            .unwrap()
            .contains(".gogosync-tmp-test"));
        assert_eq!(fs::read(&temporary).unwrap(), b"original");
        assert!(!source.exists());
    }
    stamp.move_to(&temporary, &target).unwrap();
    for _ in 0..2 {
        let page = serde_json::to_value(recovery::inspect(&journal).unwrap()).unwrap();
        assert!(page["entries"][0]["message"]
            .as_str()
            .unwrap()
            .contains("two.txt"));
        assert_eq!(fs::read(&target).unwrap(), b"original");
        assert!(!source.exists());
    }
}

#[cfg(windows)]
#[test]
fn protected_handles_reject_source_replacement_and_directory_redirection() {
    let root = tempfile::tempdir().unwrap();
    let parent = root.path().join("in");
    let input = file(&parent, "one.txt", b"one");
    let stamp = Stamp::read(&input).unwrap();
    let protected = stamp.file(&input, true, true).unwrap();
    assert!(fs::rename(&input, parent.join("other.txt")).is_err());
    assert!(fs::write(&input, b"two").is_err());
    drop(protected);
    let published = stamp.file(&input, false, false).unwrap();
    assert!(fs::remove_file(&input).is_err());
    assert!(fs::write(&input, b"two").is_err());
    drop(published);
    let guards = protect_directories(&parent).unwrap();
    assert!(fs::rename(&parent, root.path().join("redirected")).is_err());
    drop(guards);
    fs::rename(&parent, root.path().join("redirected")).unwrap();
}

#[test]
#[ignore = "set GOGOSYNC_TEST_OTHER_VOLUME to a temporary parent directory on another volume"]
fn organize_cross_volume_moves_only_verified_files() {
    let root = tempfile::tempdir().unwrap();
    let other =
        tempfile::tempdir_in(std::env::var_os("GOGOSYNC_TEST_OTHER_VOLUME").unwrap()).unwrap();
    let source = root.path().join("in");
    let input = file(&source, "direct.txt", &vec![93_u8; 2 * 1024 * 1024]);
    assert_ne!(
        directory_id(&source).unwrap().0,
        directory_id(other.path()).unwrap().0
    );
    #[cfg(windows)]
    let named = {
        let named = file(&source, "streams.txt", b"data");
        fs::write(source.join("streams.txt:metadata"), b"extra data").unwrap();
        named
    };
    let job = Job::new();
    let plan = organize::prepare(
        &job,
        request(&source, other.path(), json!({"action":"move"})),
    )
    .unwrap();
    let journal = root.path().join("journal");
    organize::execute(&job, plan, &journal);
    let report = job.report.lock().unwrap();
    for item in &report.rows {
        println!("{} {:?} {}", item.source, item.status, item.message);
    }
    assert_eq!(report.counts.done, 1);
    assert!(!input.exists());
    assert_eq!(
        fs::read(other.path().join("direct.txt")).unwrap(),
        vec![93_u8; 2 * 1024 * 1024]
    );
    #[cfg(windows)]
    {
        assert_eq!(report.counts.failed, 1);
        assert!(named.exists());
        assert_eq!(
            fs::read(source.join("streams.txt:metadata")).unwrap(),
            b"extra data"
        );
        assert!(!other.path().join("streams.txt").exists());
    }
}

#[test]
#[ignore = "local throughput sample"]
fn measures_organize_scan_and_first_page() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("in");
    let target = root.path().join("out");
    fs::create_dir(&target).unwrap();
    for count in [100, 10_000] {
        for index in 0..count {
            file(
                &source,
                &format!("{}/测试 {index:05}.txt", index % 10),
                b"a",
            );
        }
        let job = Arc::new(Job::new());
        let worker = Arc::clone(&job);
        let args = request(&source, &target, json!({}));
        let start = Instant::now();
        let handle = std::thread::spawn(move || {
            let plan = organize::prepare(&worker, args).unwrap();
            worker.finish(Ok(Some(Plan::Organize(plan))));
        });
        let first_page = loop {
            {
                let report = job.report.lock().unwrap();
                if !report.rows.is_empty() {
                    assert!(report.rows[..report.rows.len().min(PAGE_SIZE)].len() <= 80);
                    break start.elapsed();
                }
            }
            assert!(!handle.is_finished());
            std::thread::sleep(std::time::Duration::from_millis(2));
        };
        handle.join().unwrap();
        assert_eq!(job.report.lock().unwrap().counts.ready, count);
        println!(
            "{count} files: first page {first_page:?}, full preview {:?}",
            start.elapsed()
        );
    }
}

#[test]
fn cross_volume_move_verifies_published_target_on_protected_handle_until_source_cleanup() {
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("in");
    let target = root.path().join("out");
    fs::create_dir(&target).unwrap();
    let payload = vec![0x5a_u8; 256 * 1024 + 17];
    let input = file(&source, "nested/report.bin", &payload);
    let journal = root.path().join("journal");

    let job = Job::new();
    let plan = organize::prepare(&job, request(&source, &target, json!({"action": "move"})))
        .unwrap();
    assert_eq!(job.report.lock().unwrap().counts.ready, 1);

    let saw_publish_hook = Arc::new(AtomicBool::new(false));
    let saw_cleanup_hook = Arc::new(AtomicBool::new(false));
    let saw_publish_clone = Arc::clone(&saw_publish_hook);
    let saw_cleanup_clone = Arc::clone(&saw_cleanup_hook);

    let _guard = organize::hooks::install(
        true,
        Some(Box::new(move |point, src, dst| {
            match point {
                organize::hooks::Point::AfterPublishBeforeVerify => {
                    saw_publish_clone.store(true, Relaxed);
                    assert!(src.exists(), "source must still exist before verify");
                    assert!(dst.exists(), "published target must exist before verify");
                }
                organize::hooks::Point::AfterVerifyBeforeSourceCleanup => {
                    saw_cleanup_clone.store(true, Relaxed);
                    assert!(src.exists(), "source must still exist until cleanup runs");
                    #[cfg(windows)]
                    {
                        assert!(
                            fs::write(dst, b"overwrite").is_err(),
                            "published target must be write-protected until source cleanup finishes"
                        );
                        assert!(
                            fs::remove_file(dst).is_err(),
                            "published target must be delete-protected until source cleanup finishes"
                        );
                    }
                }
                _ => {}
            }
            Ok(())
        })),
    );
    organize::execute(&job, plan, &journal);
    drop(_guard);

    assert!(saw_publish_hook.load(Relaxed));
    assert!(saw_cleanup_hook.load(Relaxed));
    let report = job.report.lock().unwrap();
    assert_eq!(report.counts.done, 1);
    assert_eq!(report.counts.failed, 0);
    assert!(!input.exists(), "source should be removed after verified publish");
    assert_eq!(fs::read(target.join("nested/report.bin")).unwrap(), payload);
    assert_eq!(
        fs::read_dir(&journal)
            .unwrap()
            .filter_map(Result::ok)
            .count(),
        0,
        "recovery journal should be removed after committed move"
    );
}

#[test]
fn cross_volume_move_preserves_source_and_reports_when_final_verify_fails() {
    // Case 1: Published target bytes are tampered after publish while keeping identical size and mtime.
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("in");
    let target = root.path().join("out");
    fs::create_dir(&target).unwrap();
    let original = b"original-payload-bytes-0123456789";
    let tampered = b"TAMPERED-payload-bytes-0123456789";
    assert_eq!(original.len(), tampered.len());
    let input = file(&source, "doc.txt", original);
    let journal = root.path().join("journal");

    let job = Job::new();
    let plan = organize::prepare(&job, request(&source, &target, json!({"action": "move"})))
        .unwrap();
    let _guard = organize::hooks::install(
        true,
        Some(Box::new(move |point, _src, dst| {
            if point == organize::hooks::Point::AfterPublishBeforeVerify {
                let mtime = fs::metadata(dst)?.modified()?;
                let mut f = fs::File::options().write(true).open(dst)?;
                use std::io::Write;
                f.write_all(tampered)?;
                f.sync_all()?;
                f.set_modified(mtime)?;
            }
            Ok(())
        })),
    );
    organize::execute(&job, plan, &journal);
    drop(_guard);

    {
        let report = job.report.lock().unwrap();
        assert_eq!(report.counts.done, 0);
        assert_eq!(report.counts.failed, 1);
        assert!(
            report.rows[0].message.contains("副本已写入，源文件未移除"),
            "unexpected message: {}",
            report.rows[0].message
        );
        assert!(
            report.rows[0].message.contains("已发布目标内容校验失败"),
            "unexpected message: {}",
            report.rows[0].message
        );
    }
    assert_eq!(
        fs::read(&input).unwrap(),
        original,
        "source must remain intact on final digest mismatch"
    );
    assert_eq!(
        fs::read(target.join("doc.txt")).unwrap(),
        tampered,
        "published target path must be preserved rather than deleted"
    );
    let page = serde_json::to_value(recovery::inspect(&journal).unwrap()).unwrap();
    assert_eq!(page["entries"].as_array().unwrap().len(), 1);
    assert!(page["entries"][0]["message"]
        .as_str()
        .unwrap()
        .contains("doc.txt"));

    // Case 2 (Windows): External writer holds target open so write-protected handle cannot be acquired.
    #[cfg(windows)]
    {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("in");
        let target = root.path().join("out");
        fs::create_dir(&target).unwrap();
        let input = file(&source, "locked.txt", b"safe-source-data");
        let journal = root.path().join("journal");
        let held_writer: Arc<Mutex<Option<fs::File>>> = Arc::new(Mutex::new(None));
        let held_clone = Arc::clone(&held_writer);

        let job = Job::new();
        let plan =
            organize::prepare(&job, request(&source, &target, json!({"action": "move"})))
                .unwrap();
        let _guard = organize::hooks::install(
            true,
            Some(Box::new(move |point, _src, dst| {
                if point == organize::hooks::Point::AfterPublishBeforeVerify {
                    let writer = fs::File::options().write(true).open(dst)?;
                    *held_clone.lock().unwrap() = Some(writer);
                }
                Ok(())
            })),
        );
        organize::execute(&job, plan, &journal);
        drop(_guard);
        drop(held_writer.lock().unwrap().take());

        let report = job.report.lock().unwrap();
        assert_eq!(report.counts.done, 0);
        assert_eq!(report.counts.failed, 1);
        assert!(report.rows[0].message.contains("副本已写入，源文件未移除"));
        assert_eq!(fs::read(&input).unwrap(), b"safe-source-data");
        assert_eq!(fs::read(target.join("locked.txt")).unwrap(), b"safe-source-data");
    }
}

#[test]
fn cross_volume_move_interruption_after_publish_before_source_cleanup_keeps_both_and_journal() {
    if std::env::var_os("GOGOSYNC_TEST_CRASH_CHILD").is_some() {
        let source = PathBuf::from(std::env::var_os("GOGOSYNC_TEST_CRASH_SOURCE").unwrap());
        let target = PathBuf::from(std::env::var_os("GOGOSYNC_TEST_CRASH_TARGET").unwrap());
        let journal = PathBuf::from(std::env::var_os("GOGOSYNC_TEST_CRASH_JOURNAL").unwrap());
        let job = Job::new();
        let plan =
            organize::prepare(&job, request(&source, &target, json!({"action": "move"})))
                .unwrap();
        let _guard = organize::hooks::install(
            true,
            Some(Box::new(|point, _src, _dst| {
                if point == organize::hooks::Point::AfterVerifyBeforeSourceCleanup {
                    std::process::exit(86);
                }
                Ok(())
            })),
        );
        organize::execute(&job, plan, &journal);
        panic!("child should have exited before source cleanup");
    }

    // 1. In-process controllable interruption before source cleanup.
    let root = tempfile::tempdir().unwrap();
    let source = root.path().join("in");
    let target = root.path().join("out");
    fs::create_dir(&target).unwrap();
    let input = file(&source, "phase.txt", b"both-kept-bytes");
    let journal = root.path().join("journal");

    let job = Job::new();
    let plan = organize::prepare(&job, request(&source, &target, json!({"action": "move"})))
        .unwrap();
    let _guard = organize::hooks::install(
        true,
        Some(Box::new(|point, _src, _dst| {
            if point == organize::hooks::Point::AfterVerifyBeforeSourceCleanup {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "模拟发布后删源前中断",
                ));
            }
            Ok(())
        })),
    );
    organize::execute(&job, plan, &journal);
    drop(_guard);

    {
        let report = job.report.lock().unwrap();
        assert_eq!(report.counts.done, 0);
        assert_eq!(report.counts.failed, 1);
        assert!(report.rows[0].message.contains("副本已写入，源文件未移除"));
    }
    assert_eq!(fs::read(&input).unwrap(), b"both-kept-bytes");
    assert_eq!(fs::read(target.join("phase.txt")).unwrap(), b"both-kept-bytes");
    for _ in 0..2 {
        let page = serde_json::to_value(recovery::inspect(&journal).unwrap()).unwrap();
        let msg = page["entries"][0]["message"].as_str().unwrap();
        assert!(msg.contains(&display_path(&fs::canonicalize(&input).unwrap())));
        assert!(msg.contains(&display_path(
            &fs::canonicalize(target.join("phase.txt")).unwrap()
        )));
    }

    // 2. Real subprocess termination after publish & verification, before source cleanup.
    let crash_root = tempfile::tempdir().unwrap();
    let crash_source = crash_root.path().join("in");
    let crash_target = crash_root.path().join("out");
    fs::create_dir(&crash_target).unwrap();
    let crash_input = file(&crash_source, "crash.bin", b"survives-process-exit");
    let crash_journal = crash_root.path().join("journal");

    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--exact")
        .arg("file_toolbox::tests::cross_volume_move_interruption_after_publish_before_source_cleanup_keeps_both_and_journal")
        .env("GOGOSYNC_TEST_CRASH_CHILD", "1")
        .env("GOGOSYNC_TEST_CRASH_SOURCE", &crash_source)
        .env("GOGOSYNC_TEST_CRASH_TARGET", &crash_target)
        .env("GOGOSYNC_TEST_CRASH_JOURNAL", &crash_journal)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(86));
    assert_eq!(fs::read(&crash_input).unwrap(), b"survives-process-exit");
    assert_eq!(
        fs::read(crash_target.join("crash.bin")).unwrap(),
        b"survives-process-exit"
    );
    for _ in 0..2 {
        let page = serde_json::to_value(recovery::inspect(&crash_journal).unwrap()).unwrap();
        let msg = page["entries"][0]["message"].as_str().unwrap();
        assert!(msg.contains(&display_path(&fs::canonicalize(&crash_input).unwrap())));
        assert!(msg.contains(&display_path(
            &fs::canonicalize(crash_target.join("crash.bin")).unwrap()
        )));
        assert_eq!(fs::read(&crash_input).unwrap(), b"survives-process-exit");
        assert_eq!(
            fs::read(crash_target.join("crash.bin")).unwrap(),
            b"survives-process-exit"
        );
    }
}

#[test]
fn rename_rollback_preserves_late_occupant_at_original_name_without_overwriting() {
    let root = tempfile::tempdir().unwrap();
    let one = file(root.path(), "1.txt", b"one");
    std::thread::sleep(std::time::Duration::from_millis(30));
    let two = file(root.path(), "2.txt", b"two");
    let three = root.path().join("3.txt");
    let journal = root.path().join("journal");

    let job = Job::new();
    let plan = rename::prepare(
        &job,
        vec![one.clone(), two.clone()],
        rule(json!({"mode": "number", "start": 2, "step": 1, "digits": 1})),
    )
    .unwrap();

    let staged_one = Arc::new(Mutex::new(None::<PathBuf>));
    let staged_clone = Arc::clone(&staged_one);
    let one_clone = one.clone();
    let three_clone = three.clone();
    let _guard = rename::hooks::on_after_stage(Box::new(move |sources, temporaries, _targets| {
        if let Some(pos) = sources
            .iter()
            .position(|path| path.file_name() == one_clone.file_name())
        {
            *staged_clone.lock().unwrap() = Some(temporaries[pos].clone());
        }
        // Occupy BOTH the vacated original name (1.txt) and the final target name (3.txt).
        fs::write(&one_clone, b"late-source-occupant")?;
        fs::write(&three_clone, b"late-target-occupant")?;
        Ok(())
    }));
    rename::execute(&job, plan, &journal);
    drop(_guard);

    let staged_one = staged_one.lock().unwrap().clone().unwrap();
    {
        let report = job.report.lock().unwrap();
        assert_eq!(report.counts.done, 0);
        assert_eq!(report.counts.failed, 2);
        assert!(
            report.rows[0].message.contains("无法恢复原名"),
            "row 0 should explain original-name rollback conflict: {}",
            report.rows[0].message
        );
        assert!(
            report.rows[0]
                .message
                .contains(&display_path(&staged_one)),
            "row 0 should point to staged temp file: {}",
            report.rows[0].message
        );
    }
    assert_eq!(
        fs::read(&one).unwrap(),
        b"late-source-occupant",
        "occupant at original name must not be overwritten during rollback"
    );
    assert_eq!(
        fs::read(&staged_one).unwrap(),
        b"one",
        "original file must remain preserved at its staged temporary path"
    );
    assert_eq!(
        fs::read(&two).unwrap(),
        b"two",
        "unblocked sibling in the chain should roll back cleanly"
    );
    assert_eq!(
        fs::read(&three).unwrap(),
        b"late-target-occupant",
        "occupant at final target must not be overwritten"
    );
    let page = serde_json::to_value(recovery::inspect(&journal).unwrap()).unwrap();
    let messages: Vec<_> = page["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["message"].as_str().unwrap())
        .collect();
    assert!(messages
        .iter()
        .any(|msg| msg.contains(&display_path(&staged_one))));
}

#[test]
fn internal_and_reserved_names_are_blocked_in_preview_execution_and_directory_creation() {
    let root = tempfile::tempdir().unwrap();
    let journal = root.path().join("journal");

    // 1. Rename preview & execution: internal targets (.git, .gogosync, .gogosync-tmp-* case variants, COM0)
    //    are rejected while ordinary files in the same batch succeed.
    for forbidden in [
        ".git",
        ".GIT",
        ".gogosync",
        ".GOGOSYNC",
        ".gogosync-tmp-abc",
        ".GOGOSYNC-TMP-sample",
        "COM0",
    ] {
        let dir = root.path().join(format!("rename-target-{}", uuid::Uuid::new_v4()));
        let bad = file(&dir, "target.txt", b"bad");
        let good = file(&dir, "keep.txt", b"good");
        let job = Job::new();
        let rename_rule: rename::Rule = serde_json::from_value(json!({
            "preserveExtension": false,
            "mode": "replace",
            "find": "target.txt",
            "replacement": forbidden,
        }))
        .unwrap();
        let plan = rename::prepare(&job, vec![bad.clone(), good.clone()], rename_rule).unwrap();
        {
            let report = job.report.lock().unwrap();
            let bad_row = report
                .rows
                .iter()
                .find(|row| row.source.ends_with("target.txt"))
                .unwrap();
            assert_eq!(bad_row.status, Status::Failed, "target {forbidden} must fail preview");
            assert!(!bad_row.message.is_empty());
        }
        rename::execute(&job, plan, &journal);
        assert!(bad.exists(), "source for {forbidden} must remain untouched");
        assert!(!dir.join(forbidden).exists(), "{forbidden} must never be created");
        assert_eq!(fs::read(&good).unwrap(), b"good");
    }

    // Rename batch with one forbidden target and one valid renamed sibling: valid sibling proceeds.
    {
        let dir = root.path().join("rename-mixed");
        let bad = file(&dir, "bad.txt", b"bad");
        let ok = file(&dir, "ok.txt", b"ok");
        let job = Job::new();
        let rename_rule: rename::Rule = serde_json::from_value(json!({
            "preserveExtension": false,
            "mode": "prefix",
            "text": ".GOGOSYNC-TMP-",
        }))
        .unwrap();
        rename::prepare(&job, vec![bad.clone()], rename_rule).unwrap();
        assert_eq!(job.report.lock().unwrap().counts.failed, 1);

        let protected_src = file(&dir, ".GOGOSYNC-TMP-sample", b"temp");
        let job = Job::new();
        let plan = rename::prepare(
            &job,
            vec![protected_src.clone(), ok.clone()],
            rule(json!({"mode": "prefix", "text": "done-"})),
        )
        .unwrap();
        assert_eq!(job.report.lock().unwrap().counts.ready, 1);
        assert_eq!(job.report.lock().unwrap().counts.failed, 1);
        rename::execute(&job, plan, &journal);
        assert_eq!(job.report.lock().unwrap().counts.done, 1);
        assert!(protected_src.exists());
        assert_eq!(fs::read(dir.join("done-ok.txt")).unwrap(), b"ok");
    }

    // 2. Direct execution guard on rename: even bypassing preview, execution refuses internal target.
    {
        let dir = root.path().join("rename-exec-guard");
        let src = file(&dir, "plain.txt", b"plain");
        let canonical_dir = fs::canonicalize(&dir).unwrap();
        let canonical_src = canonical_dir.join("plain.txt");
        let stamp = Stamp::read(&canonical_src).unwrap();
        let parent_identity = directory_id(&canonical_dir).unwrap();
        let job = Job::new();
        job.append(vec![Row::new(&canonical_src, Some(&canonical_dir.join(".git")), Some(5))]);
        let entry = Entry {
            row: 0,
            source: canonical_src.clone(),
            target: canonical_dir.join(".git"),
            stamp,
            parent_identity,
        };
        rename::execute(&job, vec![vec![entry]], &journal);
        assert_eq!(job.report.lock().unwrap().counts.failed, 1);
        assert!(src.exists());
        assert!(!dir.join(".git").exists());
    }

    // 3. Organize preview & execution: case variants of .git, .gogosync, .gogosync-tmp-* are skipped
    //    while ordinary sibling files succeed.
    {
        let source = root.path().join("org-in");
        let target = root.path().join("org-out");
        fs::create_dir(&target).unwrap();
        file(&source, "ok.txt", b"ok");
        file(&source, ".GOGOSYNC-TMP-sample", b"skip-1");
        file(&source, ".GOGOSYNC-TMP-dir/inside.txt", b"skip-2");
        file(&source, ".GIT/head.txt", b"skip-3");
        file(&source, ".GOGOSYNC/state.txt", b"skip-4");

        let job = Job::new();
        let plan = organize::prepare(&job, request(&source, &target, json!({}))).unwrap();
        {
            let report = job.report.lock().unwrap();
            assert_eq!(report.counts.ready, 1);
            assert_eq!(report.counts.skipped, 4);
        }
        organize::execute(&job, plan, &journal);
        assert_eq!(job.report.lock().unwrap().counts.done, 1);
        assert_eq!(fs::read(target.join("ok.txt")).unwrap(), b"ok");
        assert!(!target.join(".GOGOSYNC-TMP-sample").exists());
        assert!(!target.join(".GOGOSYNC-TMP-dir").exists());
        assert!(!target.join(".GIT").exists());
        assert!(!target.join(".GOGOSYNC").exists());
    }

    // 4. Direct directory-creation guard on organize: creating any nested directory containing
    //    a protected/reserved segment is blocked with zero directories created.
    {
        let source = root.path().join("org-dir-guard-in");
        let target = root.path().join("org-dir-guard-out");
        fs::create_dir(&target).unwrap();
        let src = file(&source, "ok.txt", b"data");
        let canonical_src = fs::canonicalize(&src).unwrap();
        let canonical_target = fs::canonicalize(&target).unwrap();
        let target_id = directory_id(&canonical_target).unwrap();
        let parent_identity = directory_id(canonical_src.parent().unwrap()).unwrap();
        let stamp = Stamp::read(&canonical_src).unwrap();

        let target_semantics = directory_semantics(&canonical_target).unwrap();
        let bad_dir = canonical_target.join("safe-prefix").join(".GOGOSYNC-TMP-sub");
        let bad_dest = bad_dir.join("ok.txt");
        let mut dirs: organize::Directories = std::collections::HashMap::new();
        dirs.insert(
            Vec::new(),
            organize::PlannedDir {
                identity: Some(target_id),
                semantics: target_semantics,
            },
        );
        let prefix_key = vec![segment_key(
            target_semantics,
            std::ffi::OsStr::new("safe-prefix"),
        )];
        let mut bad_key = prefix_key.clone();
        bad_key.push(segment_key(
            target_semantics,
            std::ffi::OsStr::new(".GOGOSYNC-TMP-sub"),
        ));
        dirs.insert(
            prefix_key,
            organize::PlannedDir {
                identity: None,
                semantics: target_semantics,
            },
        );
        dirs.insert(
            bad_key,
            organize::PlannedDir {
                identity: None,
                semantics: target_semantics,
            },
        );

        let job = Job::new();
        job.append(vec![Row::new(&canonical_src, Some(&bad_dest), Some(4))]);
        let transfer = organize::Transfer::for_test(
            vec![Entry {
                row: 0,
                source: canonical_src,
                target: bad_dest,
                stamp,
                parent_identity,
            }],
            false,
            canonical_target.clone(),
            dirs,
        );
        organize::execute(&job, transfer, &journal);
        assert_eq!(job.report.lock().unwrap().counts.failed, 1);
        assert!(
            !target.join("safe-prefix").exists(),
            "no ancestor directory should be created when a deeper segment is protected"
        );
    }
}

#[test]
fn organize_pins_verified_target_root_and_ancestors_before_creating_subdirectories() {
    let root = tempfile::tempdir().unwrap();
    let journal = root.path().join("journal");

    // Case 1: Existing intermediate target directory is replaced (on Windows: with an NTFS junction
    //         pointing outside the target root) after preview; zero directories are created outside.
    {
        let source = root.path().join("src1");
        let target = root.path().join("dst1");
        let outside = root.path().join("outside1");
        fs::create_dir_all(target.join("existing")).unwrap();
        fs::create_dir(&outside).unwrap();
        file(&source, "existing/deep/child/item.txt", b"payload");

        let job = Job::new();
        let plan = organize::prepare(&job, request(&source, &target, json!({}))).unwrap();
        assert_eq!(job.report.lock().unwrap().counts.ready, 1);

        let moved = root.path().join("moved-existing1");
        fs::rename(target.join("existing"), &moved).unwrap();
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd")
                .args(["/c", "mklink", "/J"])
                .arg(target.join("existing"))
                .arg(&outside)
                .status()
                .unwrap();
            assert!(status.success(), "mklink /J failed");
        }
        #[cfg(not(windows))]
        std::os::unix::fs::symlink(&outside, target.join("existing")).unwrap();

        organize::execute(&job, plan, &journal);
        assert_eq!(job.report.lock().unwrap().counts.done, 0);
        assert_eq!(job.report.lock().unwrap().counts.failed, 1);
        assert!(
            !outside.join("deep").exists(),
            "zero directories may be created outside the verified target root"
        );
        #[cfg(windows)]
        let _ = fs::remove_dir(target.join("existing"));
    }

    // Case 2: Target root itself is replaced with a junction to outside after preview.
    {
        let source = root.path().join("src2");
        let target = root.path().join("dst2");
        let outside = root.path().join("outside2");
        fs::create_dir(&target).unwrap();
        fs::create_dir(&outside).unwrap();
        file(&source, "level1/level2/item.txt", b"payload");

        let job = Job::new();
        let plan = organize::prepare(&job, request(&source, &target, json!({}))).unwrap();
        assert_eq!(job.report.lock().unwrap().counts.ready, 1);

        let moved = root.path().join("moved-dst2");
        fs::rename(&target, &moved).unwrap();
        #[cfg(windows)]
        {
            let status = std::process::Command::new("cmd")
                .args(["/c", "mklink", "/J"])
                .arg(&target)
                .arg(&outside)
                .status()
                .unwrap();
            assert!(status.success(), "mklink /J failed");
        }
        #[cfg(not(windows))]
        std::os::unix::fs::symlink(&outside, &target).unwrap();

        organize::execute(&job, plan, &journal);
        assert_eq!(job.report.lock().unwrap().counts.done, 0);
        assert_eq!(job.report.lock().unwrap().counts.failed, 1);
        assert!(
            !outside.join("level1").exists(),
            "zero directories may be created when target root was replaced"
        );
        #[cfg(windows)]
        let _ = fs::remove_dir(&target);
    }
}

#[test]
fn unicode_names_follow_target_directory_semantics_and_keep_duplicate_protection() {
    let root = tempfile::tempdir().unwrap();
    let journal = root.path().join("journal");

    // 1. Batch rename with coexisting real Unicode files: straße/strasse, NFC/NFD é, ligature ﬁ/FI.
    {
        let dir = root.path().join("unicode-rename");
        let sharp = file(&dir, "straße.txt", b"sharp-s");
        let double = file(&dir, "strasse.txt", b"double-s");
        let nfc = file(&dir, "caf\u{00e9}.txt", b"nfc-bytes");
        let nfd = file(&dir, "cafe\u{0301}.txt", b"nfd-bytes");
        let lig = file(&dir, "\u{fb01}.txt", b"ligature");
        let ascii_fi = file(&dir, "FI.txt", b"ascii-fi");

        let job = Job::new();
        let plan = rename::prepare(
            &job,
            vec![
                sharp.clone(),
                double.clone(),
                nfc.clone(),
                nfd.clone(),
                lig.clone(),
                ascii_fi.clone(),
            ],
            rule(json!({"mode": "prefix", "text": "p_"})),
        )
        .unwrap();
        assert_eq!(
            job.report.lock().unwrap().counts.ready,
            6,
            "coexisting Unicode files must not trigger false conflict"
        );
        rename::execute(&job, plan, &journal);
        assert_eq!(job.report.lock().unwrap().counts.done, 6);
        assert_eq!(fs::read(dir.join("p_straße.txt")).unwrap(), b"sharp-s");
        assert_eq!(fs::read(dir.join("p_strasse.txt")).unwrap(), b"double-s");
        assert_eq!(fs::read(dir.join("p_caf\u{00e9}.txt")).unwrap(), b"nfc-bytes");
        assert_eq!(fs::read(dir.join("p_cafe\u{0301}.txt")).unwrap(), b"nfd-bytes");
        assert_eq!(fs::read(dir.join("p_\u{fb01}.txt")).unwrap(), b"ligature");
        assert_eq!(fs::read(dir.join("p_FI.txt")).unwrap(), b"ascii-fi");
    }

    // 2. Real duplicate target protection: renaming straße.txt -> strasse.txt when strasse.txt exists must be rejected.
    {
        let dir = root.path().join("unicode-existing-collision");
        let sharp = file(&dir, "straße.txt", b"sharp-s");
        let double = file(&dir, "strasse.txt", b"double-s");
        let job = Job::new();
        rename::prepare(
            &job,
            vec![sharp.clone()],
            rule(json!({"mode": "replace", "find": "ß", "replacement": "ss"})),
        )
        .unwrap();
        assert_eq!(job.report.lock().unwrap().counts.failed, 1);
        assert_eq!(fs::read(&sharp).unwrap(), b"sharp-s");
        assert_eq!(fs::read(&double).unwrap(), b"double-s");
    }

    // 3. Real Windows case-folding Unicode pairs (ö.txt vs Ö.txt):
    //    - Colliding targets in the same batch are rejected.
    //    - Case-only Unicode rename (ö.txt -> Ö.txt) succeeds via staging.
    #[cfg(windows)]
    {
        let dir = root.path().join("unicode-case-fold");
        let a = file(&dir, "a_ö.txt", b"lower");
        let b = file(&dir, "b_Ö.txt", b"upper");
        let job = Job::new();
        rename::prepare(
            &job,
            vec![a.clone(), b.clone()],
            rule(json!({"mode": "remove", "count": 2, "tail": false})),
        )
        .unwrap();
        assert_eq!(
            job.report.lock().unwrap().counts.failed,
            2,
            "ö.txt and Ö.txt collide under NTFS case-insensitive semantics"
        );

        let single = file(&dir, "ö.txt", b"umlaut");
        let job = Job::new();
        let plan = rename::prepare(
            &job,
            vec![single.clone()],
            rule(json!({"mode": "replace", "find": "ö", "replacement": "Ö"})),
        )
        .unwrap();
        assert_eq!(job.report.lock().unwrap().counts.ready, 1);
        rename::execute(&job, plan, &journal);
        assert_eq!(job.report.lock().unwrap().counts.done, 1);
        assert!(fs::read_dir(&dir)
            .unwrap()
            .any(|entry| entry.unwrap().file_name() == "Ö.txt"));
        assert_eq!(fs::read(dir.join("Ö.txt")).unwrap(), b"umlaut");
    }

    // 4. Organize with coexisting Unicode files and real case-folding existing target protection.
    {
        let source = root.path().join("unicode-org-in");
        let target = root.path().join("unicode-org-out");
        fs::create_dir(&target).unwrap();
        file(&source, "straße.txt", b"sharp-s");
        file(&source, "strasse.txt", b"double-s");
        file(&source, "caf\u{00e9}.txt", b"nfc-bytes");
        file(&source, "cafe\u{0301}.txt", b"nfd-bytes");
        #[cfg(windows)]
        {
            file(&source, "ö.txt", b"incoming");
            file(&target, "Ö.txt", b"existing-upper");
        }

        let job = Job::new();
        let plan = organize::prepare(&job, request(&source, &target, json!({}))).unwrap();
        {
            let report = job.report.lock().unwrap();
            assert_eq!(report.counts.ready, 4);
            #[cfg(windows)]
            assert_eq!(report.counts.skipped, 1);
        }
        organize::execute(&job, plan, &journal);
        assert_eq!(job.report.lock().unwrap().counts.done, 4);
        assert_eq!(fs::read(target.join("straße.txt")).unwrap(), b"sharp-s");
        assert_eq!(fs::read(target.join("strasse.txt")).unwrap(), b"double-s");
        assert_eq!(fs::read(target.join("caf\u{00e9}.txt")).unwrap(), b"nfc-bytes");
        assert_eq!(fs::read(target.join("cafe\u{0301}.txt")).unwrap(), b"nfd-bytes");
        #[cfg(windows)]
        assert_eq!(fs::read(target.join("Ö.txt")).unwrap(), b"existing-upper");
    }
}

#[cfg(windows)]
fn set_ntfs_junction_in_place(dir: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::{
        ffi::OsStrExt,
        fs::OpenOptionsExt,
        io::AsRawHandle,
    };
    use windows::Win32::{
        Foundation::{GENERIC_WRITE, HANDLE},
        Storage::FileSystem::{
            FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE,
            FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_WRITE_ATTRIBUTES,
        },
        System::IO::DeviceIoControl,
    };
    const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00A4;
    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;

    let canonical_target = fs::canonicalize(target)?;
    let display_target = display_path(&canonical_target);
    let substitute = format!(r"\??\{display_target}");
    let sub_units: Vec<u16> = std::ffi::OsStr::new(&substitute).encode_wide().collect();
    let print_units: Vec<u16> = std::ffi::OsStr::new(&display_target).encode_wide().collect();
    let sub_bytes = sub_units.len() * size_of::<u16>();
    let print_bytes = print_units.len() * size_of::<u16>();
    let data_len = 8 + sub_bytes + 2 + print_bytes + 2;
    let mut buf = vec![0_u8; 8 + data_len];
    buf[0..4].copy_from_slice(&IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes());
    buf[4..6].copy_from_slice(&(data_len as u16).to_le_bytes());
    buf[8..10].copy_from_slice(&0_u16.to_le_bytes());
    buf[10..12].copy_from_slice(&(sub_bytes as u16).to_le_bytes());
    buf[12..14].copy_from_slice(&((sub_bytes + 2) as u16).to_le_bytes());
    buf[14..16].copy_from_slice(&(print_bytes as u16).to_le_bytes());
    let mut offset = 16;
    for unit in sub_units {
        buf[offset..offset + 2].copy_from_slice(&unit.to_le_bytes());
        offset += 2;
    }
    offset += 2; // NUL terminator
    for unit in print_units {
        buf[offset..offset + 2].copy_from_slice(&unit.to_le_bytes());
        offset += 2;
    }

    let handle_file = fs::OpenOptions::new()
        .access_mode((GENERIC_WRITE.0 | FILE_WRITE_ATTRIBUTES.0) as u32)
        .share_mode((FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE).0)
        .custom_flags((FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT).0)
        .open(dir)?;
    let mut returned = 0_u32;
    unsafe {
        DeviceIoControl(
            HANDLE(handle_file.as_raw_handle()),
            FSCTL_SET_REPARSE_POINT,
            Some(buf.as_ptr().cast()),
            buf.len() as u32,
            None,
            0,
            Some(&mut returned),
            None,
        )
    }
    .map_err(|error| io::Error::from_raw_os_error(error.code().0 & 0xffff))
}

#[cfg(windows)]
fn ntfs_short_alias(path: &Path) -> Option<PathBuf> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows::{
        core::PCWSTR,
        Win32::Storage::FileSystem::{FindClose, FindFirstFileW, WIN32_FIND_DATAW},
    };
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut data = WIN32_FIND_DATAW::default();
    let search = unsafe { FindFirstFileW(PCWSTR(wide.as_ptr()), &mut data) }.ok()?;
    let _ = unsafe { FindClose(search) };
    let len = data
        .cAlternateFileName
        .iter()
        .position(|&c| c == 0)
        .unwrap_or(data.cAlternateFileName.len());
    if len == 0 {
        return None;
    }
    let short_name = std::ffi::OsString::from_wide(&data.cAlternateFileName[..len]);
    Some(path.parent()?.join(short_name))
}

#[cfg(windows)]
#[test]
fn organize_handle_relative_ops_reject_in_place_ancestor_junction_with_zero_escape() {
    let root = tempfile::tempdir().unwrap();
    let journal = root.path().join("journal");

    // Case 1: Empty pinned intermediate ancestor is converted IN-PLACE into an NTFS junction
    // right before child subdirectory creation. The hook independently asserts the junction
    // is active and points to `outside` before returning Ok(()), so any row failure is proven
    // to come from product logic rejecting the escape with zero directories created outside.
    {
        let source = root.path().join("src1");
        let target = root.path().join("dst1");
        let outside = root.path().join("outside1");
        fs::create_dir_all(target.join("existing")).unwrap();
        fs::create_dir(&outside).unwrap();
        let canonical_outside = fs::canonicalize(&outside).unwrap();
        file(&source, "existing/deep/nested/file.txt", b"must-not-escape");

        let job = Job::new();
        let plan = organize::prepare(&job, request(&source, &target, json!({}))).unwrap();
        assert_eq!(job.report.lock().unwrap().counts.ready, 1);

        let junction_verified = Arc::new(AtomicBool::new(false));
        let verified_clone = Arc::clone(&junction_verified);
        let existing_dir = target.join("existing");
        let outside_clone = outside.clone();
        let expected_outside = canonical_outside.clone();
        let _guard = organize::hooks::install(
            false,
            Some(Box::new(move |point, _src, _dst| {
                if point == organize::hooks::Point::BeforeCreateSubdir
                    && !verified_clone.load(Relaxed)
                {
                    set_ntfs_junction_in_place(&existing_dir, &outside_clone)
                        .expect("fixture must convert empty pinned ancestor into NTFS junction");
                    let meta = fs::symlink_metadata(&existing_dir)
                        .expect("fixture must read junction metadata");
                    assert!(
                        link(&meta),
                        "fixture ancestor must carry FILE_ATTRIBUTE_REPARSE_POINT"
                    );
                    assert_eq!(
                        fs::canonicalize(&existing_dir)
                            .expect("fixture junction must resolve to target"),
                        expected_outside,
                        "fixture junction must resolve to the dedicated outside directory"
                    );
                    verified_clone.store(true, Relaxed);
                }
                Ok(())
            })),
        );
        organize::execute(&job, plan, &journal);
        drop(_guard);

        assert!(
            junction_verified.load(Relaxed),
            "in-place junction fixture must have been installed and verified before product check"
        );
        {
            let report = job.report.lock().unwrap();
            assert_eq!(report.counts.done, 0);
            assert_eq!(report.counts.failed, 1);
            assert!(
                report.rows[0].message.contains("无法创建目标子目录"),
                "failure must come from product subdir creation check: {}",
                report.rows[0].message
            );
        }
        assert!(
            !outside.join("deep").exists(),
            "handle-relative subdir creation must create zero directories outside target"
        );
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        let _ = fs::remove_dir(target.join("existing"));
    }

    // Case 2: Empty pinned target directory is converted IN-PLACE into an NTFS junction
    // right before handle-relative temporary file staging. Independently assert the junction
    // is active and points to `outside` before returning Ok(()), then verify product rejection
    // and zero files created outside.
    {
        let source = root.path().join("src2");
        let target = root.path().join("dst2");
        let outside = root.path().join("outside2");
        fs::create_dir(&target).unwrap();
        fs::create_dir(&outside).unwrap();
        let canonical_outside = fs::canonicalize(&outside).unwrap();
        file(&source, "item.txt", b"must-not-stage-outside");

        let job = Job::new();
        let plan = organize::prepare(&job, request(&source, &target, json!({}))).unwrap();
        assert_eq!(job.report.lock().unwrap().counts.ready, 1);

        let junction_verified = Arc::new(AtomicBool::new(false));
        let verified_clone = Arc::clone(&junction_verified);
        let target_clone = target.clone();
        let outside_clone = outside.clone();
        let expected_outside = canonical_outside.clone();
        let _guard = organize::hooks::install(
            false,
            Some(Box::new(move |point, _src, _dst| {
                if point == organize::hooks::Point::BeforeCreateTempFile
                    && !verified_clone.load(Relaxed)
                {
                    set_ntfs_junction_in_place(&target_clone, &outside_clone)
                        .expect("fixture must convert empty pinned target into NTFS junction");
                    let meta = fs::symlink_metadata(&target_clone)
                        .expect("fixture must read target junction metadata");
                    assert!(
                        link(&meta),
                        "fixture target must carry FILE_ATTRIBUTE_REPARSE_POINT"
                    );
                    assert_eq!(
                        fs::canonicalize(&target_clone)
                            .expect("fixture target junction must resolve"),
                        expected_outside,
                        "fixture target junction must resolve to the dedicated outside directory"
                    );
                    verified_clone.store(true, Relaxed);
                }
                Ok(())
            })),
        );
        organize::execute(&job, plan, &journal);
        drop(_guard);

        assert!(
            junction_verified.load(Relaxed),
            "in-place target junction fixture must have been installed and verified"
        );
        {
            let report = job.report.lock().unwrap();
            assert_eq!(report.counts.done, 0);
            assert_eq!(report.counts.failed, 1);
            assert!(
                !report.rows[0].message.is_empty(),
                "product handle-relative temp creation must report rejection reason"
            );
        }
        assert_eq!(
            fs::read_dir(&outside).unwrap().count(),
            0,
            "handle-relative temp staging must create zero files outside target"
        );
        let _ = fs::remove_dir(&target);
    }
}

#[cfg(windows)]
#[test]
fn rename_blocks_short_aliases_and_unverifiable_long_names_while_siblings_succeed() {
    let root = tempfile::tempdir().unwrap();
    let journal = root.path().join("journal");

    // 1. Real NTFS 8.3 short aliases for internal files (.git, .gogosync, .gogosync-tmp-secret)
    //    and an internal ancestor directory (.git\config) are rejected in both preview and
    //    direct handle-bound execution, while ordinary sibling files in the same batch succeed.
    {
        let dir = root.path().join("short-alias-batch");
        let git_file = file(&dir, ".git", b"git-meta");
        let sync_file = file(&dir, ".gogosync", b"sync-meta");
        let tmp_file = file(&dir, ".gogosync-tmp-secret", b"tmp-meta");
        let mut tested_real_alias = 0_usize;

        for (index, protected_path) in [git_file, sync_file, tmp_file].iter().enumerate() {
            let Some(alias_path) = ntfs_short_alias(protected_path) else {
                continue;
            };
            tested_real_alias += 1;
            let normal = file(&dir, &format!("normal_{index}.txt"), b"ok");
            let job = Job::new();
            let plan = rename::prepare(
                &job,
                vec![alias_path.clone(), normal.clone()],
                rule(json!({"mode": "prefix", "text": "done_"})),
            )
            .unwrap();
            {
                let report = job.report.lock().unwrap();
                assert_eq!(
                    report.counts.failed, 1,
                    "short alias {} for {} must fail preview",
                    alias_path.display(),
                    protected_path.display()
                );
                assert_eq!(report.counts.ready, 1, "ordinary sibling must remain ready");
            }
            rename::execute(&job, plan, &journal);
            assert_eq!(job.report.lock().unwrap().counts.done, 1);
            assert!(
                protected_path.exists(),
                "protected file {} must remain untouched",
                protected_path.display()
            );
            assert_eq!(
                fs::read(dir.join(format!("done_normal_{index}.txt"))).unwrap(),
                b"ok"
            );

            // Direct execution bypass test: even if an Entry carries the 8.3 alias path directly,
            // execution binds canonical long-name verification onto the rename handle and refuses.
            let canonical_dir = fs::canonicalize(&dir).unwrap();
            let alias_in_canonical = canonical_dir.join(alias_path.file_name().unwrap());
            let stamp = Stamp::read(&alias_in_canonical).unwrap();
            let parent_identity = directory_id(&canonical_dir).unwrap();
            let bypass_target = canonical_dir.join(format!("escaped_{index}.txt"));
            let job = Job::new();
            job.append(vec![Row::new(
                &alias_in_canonical,
                Some(&bypass_target),
                Some(stamp.size),
            )]);
            let entry = Entry {
                row: 0,
                source: alias_in_canonical,
                target: bypass_target.clone(),
                stamp,
                parent_identity,
            };
            rename::execute(&job, vec![vec![entry]], &journal);
            assert_eq!(job.report.lock().unwrap().counts.failed, 1);
            assert!(!bypass_target.exists(), "short alias bypass must not rename");
            assert!(protected_path.exists());
        }

        // Also test an 8.3 short alias for an internal ancestor directory (.git/config).
        let repo_dir = root.path().join("short-alias-ancestor");
        let git_cfg = file(&repo_dir, ".git/config", b"[core]");
        if let Some(git_dir_alias) = ntfs_short_alias(&repo_dir.join(".git")) {
            let alias_cfg = git_dir_alias.join("config");
            let ok_file = file(&repo_dir, "keep.txt", b"keep");
            let job = Job::new();
            let plan = rename::prepare(
                &job,
                vec![alias_cfg, ok_file],
                rule(json!({"mode": "prefix", "text": "ok_"})),
            )
            .unwrap();
            assert_eq!(job.report.lock().unwrap().counts.failed, 1);
            assert_eq!(job.report.lock().unwrap().counts.ready, 1);
            rename::execute(&job, plan, &journal);
            assert_eq!(job.report.lock().unwrap().counts.done, 1);
            assert!(git_cfg.exists());
            assert_eq!(fs::read(repo_dir.join("ok_keep.txt")).unwrap(), b"keep");
        }
        println!("tested real NTFS 8.3 short aliases: {tested_real_alias}");
    }

    // 2. Fail-closed when canonical long name cannot be determined: rejected in both preview
    //    and execution while ordinary sibling files in the same batch continue and succeed.
    {
        let dir = root.path().join("unverifiable-preview");
        let blocked = file(&dir, "unverifiable.txt", b"stay");
        let ok = file(&dir, "sibling.txt", b"go");
        let _hook = windows_file::test_hooks::fail_long_name_for_suffix("unverifiable.txt");
        let job = Job::new();
        let plan = rename::prepare(
            &job,
            vec![blocked.clone(), ok.clone()],
            rule(json!({"mode": "prefix", "text": "ok_"})),
        )
        .unwrap();
        {
            let report = job.report.lock().unwrap();
            assert_eq!(report.counts.failed, 1);
            assert_eq!(report.counts.ready, 1);
            let failed_row = report
                .rows
                .iter()
                .find(|row| row.status == Status::Failed)
                .unwrap();
            assert!(
                failed_row.message.contains("无法确认文件的规范长名称"),
                "unexpected failure message: {}",
                failed_row.message
            );
        }
        rename::execute(&job, plan, &journal);
        drop(_hook);
        assert_eq!(job.report.lock().unwrap().counts.done, 1);
        assert_eq!(fs::read(&blocked).unwrap(), b"stay");
        assert_eq!(fs::read(dir.join("ok_sibling.txt")).unwrap(), b"go");
    }

    {
        let dir = root.path().join("unverifiable-exec");
        let blocked = file(&dir, "exec_blocked.txt", b"stay");
        let ok = file(&dir, "exec_ok.txt", b"go");
        let job = Job::new();
        let plan = rename::prepare(
            &job,
            vec![blocked.clone(), ok.clone()],
            rule(json!({"mode": "prefix", "text": "ok_"})),
        )
        .unwrap();
        assert_eq!(job.report.lock().unwrap().counts.ready, 2);

        let _hook = windows_file::test_hooks::fail_long_name_for_suffix("exec_blocked.txt");
        rename::execute(&job, plan, &journal);
        drop(_hook);
        let report = job.report.lock().unwrap();
        assert_eq!(report.counts.done, 1);
        assert_eq!(report.counts.failed, 1);
        assert_eq!(fs::read(&blocked).unwrap(), b"stay");
        assert!(!dir.join("ok_exec_blocked.txt").exists());
        assert_eq!(fs::read(dir.join("ok_exec_ok.txt")).unwrap(), b"go");
    }
}

#[test]
fn case_semantics_overlapping_roots_fallback_and_ordinal_keys() {
    let root = tempfile::tempdir().unwrap();

    // 1. Overlapping root detection prioritizes real directory identity & ancestor chains,
    //    so distinct sibling directories under a case-sensitive parent are never falsely
    //    marked as overlapping due to whole-path case folding.
    {
        let alpha = root.path().join("alpha");
        let beta = root.path().join("beta");
        let child = alpha.join("child");
        fs::create_dir_all(&child).unwrap();
        fs::create_dir(&beta).unwrap();
        let alpha = fs::canonicalize(&alpha).unwrap();
        let beta = fs::canonicalize(&beta).unwrap();
        let child = fs::canonicalize(&child).unwrap();
        let alpha_id = directory_id(&alpha).unwrap();
        let beta_id = directory_id(&beta).unwrap();
        let child_id = directory_id(&child).unwrap();

        assert!(!organize::roots_overlap(&alpha, alpha_id, &beta, beta_id).unwrap());
        assert!(organize::roots_overlap(&alpha, alpha_id, &alpha, alpha_id).unwrap());
        assert!(organize::roots_overlap(&alpha, alpha_id, &child, child_id).unwrap());
        assert!(organize::roots_overlap(&child, child_id, &alpha, alpha_id).unwrap());

        // Simulate two distinct sibling directories whose paths differ only in case
        // (e.g. parent\data vs parent\DATA inside a case-sensitive NTFS directory):
        // distinct directory identities and disjoint ancestor chains must not overlap.
        let parent = fs::canonicalize(root.path()).unwrap();
        let lower_sibling = parent.join("data");
        let upper_sibling = parent.join("DATA");
        fs::create_dir(&lower_sibling).unwrap();
        let lower_id = directory_id(&lower_sibling).unwrap();
        let distinct_upper_id = (lower_id.0, lower_id.1.wrapping_add(1).max(1));
        assert!(
            !organize::roots_overlap(&lower_sibling, lower_id, &upper_sibling, distinct_upper_id)
                .unwrap()
        );
    }

    // 2. Windows FileCaseSensitiveInfo fallback only applies to explicit unsupported-query errors;
    //    access/sharing/device errors must propagate instead of silently downgrading.
    #[cfg(windows)]
    {
        assert!(!windows_file::directory_case_sensitive_from_result(Ok(0)).unwrap());
        assert!(windows_file::directory_case_sensitive_from_result(Ok(1)).unwrap());
        for unsupported in [1, 50, 87, 120] {
            let err = io::Error::from_raw_os_error(unsupported);
            assert!(windows_file::is_query_unsupported(&err));
            assert!(!windows_file::directory_case_sensitive_from_result(Err(err)).unwrap());
        }
        for fatal in [5, 31, 32] {
            let err = io::Error::from_raw_os_error(fatal);
            assert!(!windows_file::is_query_unsupported(&err));
            assert!(windows_file::directory_case_sensitive_from_result(Err(err)).is_err());
        }
    }

    // 3. NameKey follows directory case sensitivity and Windows ordinal comparison (not locale).
    {
        use std::collections::HashSet;
        let key_ci = |s: &str| segment_key(DirCaseSemantics::CaseInsensitive, std::ffi::OsStr::new(s));
        let key_cs = |s: &str| segment_key(DirCaseSemantics::CaseSensitive, std::ffi::OsStr::new(s));

        assert_eq!(key_ci("a.txt"), key_ci("A.txt"));
        assert_eq!(key_ci("ö.txt"), key_ci("Ö.txt"));
        assert_eq!(key_ci("σ.txt"), key_ci("Σ.txt"));
        assert_ne!(key_ci("straße.txt"), key_ci("strasse.txt"));
        assert_ne!(key_ci("caf\u{00e9}.txt"), key_ci("cafe\u{0301}.txt"));
        assert_ne!(key_ci("\u{fb01}.txt"), key_ci("FI.txt"));
        #[cfg(windows)]
        {
            assert_ne!(key_ci("\u{00b5}.txt"), key_ci("\u{039c}.txt"));
            assert_ne!(key_ci("\u{03c2}.txt"), key_ci("\u{03a3}.txt"));
        }

        let mut set = HashSet::new();
        assert!(set.insert(key_ci("ö.txt")));
        assert!(!set.insert(key_ci("Ö.txt")));
        assert!(set.insert(key_ci("straße.txt")));
        assert!(set.insert(key_ci("strasse.txt")));

        assert_ne!(key_cs("a.txt"), key_cs("A.txt"));
        assert_ne!(key_cs("ö.txt"), key_cs("Ö.txt"));
    }
}

#[test]
fn organize_case_equivalent_parent_dirs_share_planned_directory_and_succeed() {
    use std::collections::{HashMap, HashSet};

    // 1. On a case-insensitive target root, two planned rows whose parent directories differ
    //    only by case (`Sub/a.txt` and `sub/b.txt`) share the same semantic directory plan key
    //    and both succeed in execution (Copy and Move), landing in the single created target dir.
    for move_action in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("src");
        let target = root.path().join("dst");
        let journal = root.path().join("journal");
        fs::create_dir(&target).unwrap();
        let canonical_target = fs::canonicalize(&target).unwrap();
        let target_id = directory_id(&canonical_target).unwrap();
        let target_semantics = directory_semantics(&canonical_target).unwrap();
        if target_semantics != DirCaseSemantics::CaseInsensitive {
            // Only test the case-insensitive target merging path on case-insensitive target volumes.
            continue;
        }

        let src_a = fs::canonicalize(file(&source, "dir_a/a.txt", b"from-Sub")).unwrap();
        let src_b = fs::canonicalize(file(&source, "dir_b/b.txt", b"from-sub")).unwrap();
        let stamp_a = Stamp::read(&src_a).unwrap();
        let stamp_b = Stamp::read(&src_b).unwrap();
        let parent_a = directory_id(src_a.parent().unwrap()).unwrap();
        let parent_b = directory_id(src_b.parent().unwrap()).unwrap();

        let dest_a = canonical_target.join("Sub").join("a.txt");
        let dest_b = canonical_target.join("sub").join("b.txt");
        let dup_a = canonical_target.join("SUB").join("A.txt");

        let mut directories: organize::Directories = HashMap::from([(
            Vec::new(),
            organize::PlannedDir {
                identity: Some(target_id),
                semantics: target_semantics,
            },
        )]);
        let mut claimed = HashSet::new();

        let (key_a, avail_a) =
            organize::plan_destination(&canonical_target, &dest_a, &mut directories).unwrap();
        assert!(avail_a && claimed.insert(key_a));

        let (key_b, avail_b) =
            organize::plan_destination(&canonical_target, &dest_b, &mut directories).unwrap();
        assert!(avail_b && claimed.insert(key_b));

        // Sub and sub must share ONE planned directory entry under the case-insensitive root.
        assert_eq!(
            directories.len(),
            2,
            "case-equivalent parent directories Sub and sub must share one planned directory entry"
        );

        // Real filename collision across case-equivalent parent dirs is still rejected.
        let (key_dup, _) =
            organize::plan_destination(&canonical_target, &dup_a, &mut directories).unwrap();
        assert!(
            !claimed.insert(key_dup),
            "SUB/A.txt must still collide with Sub/a.txt on case-insensitive target"
        );

        let job = Job::new();
        job.append(vec![
            Row::new(&src_a, Some(&dest_a), Some(stamp_a.size)),
            Row::new(&src_b, Some(&dest_b), Some(stamp_b.size)),
        ]);
        let transfer = organize::Transfer::for_test(
            vec![
                Entry {
                    row: 0,
                    source: src_a.clone(),
                    target: dest_a,
                    stamp: stamp_a,
                    parent_identity: parent_a,
                },
                Entry {
                    row: 1,
                    source: src_b.clone(),
                    target: dest_b,
                    stamp: stamp_b,
                    parent_identity: parent_b,
                },
            ],
            move_action,
            canonical_target.clone(),
            directories,
        );

        let _hook = organize::hooks::install(move_action, None);
        organize::execute(&job, transfer, &journal);
        drop(_hook);

        let report = job.report.lock().unwrap();
        assert_eq!(report.counts.done, 2, "both rows must succeed: {:?}", report.rows.iter().map(|r| (&r.status, &r.message)).collect::<Vec<_>>());
        assert_eq!(report.counts.failed, 0);
        assert_eq!(report.counts.skipped, 0);
        drop(report);

        let subdirs: Vec<_> = fs::read_dir(&target)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(subdirs.len(), 1, "only one merged subdirectory should exist");
        let merged_dir = target.join(&subdirs[0]);
        assert_eq!(fs::read(merged_dir.join("a.txt")).unwrap(), b"from-Sub");
        assert_eq!(fs::read(merged_dir.join("b.txt")).unwrap(), b"from-sub");

        if move_action {
            assert!(!src_a.exists());
            assert!(!src_b.exists());
            assert_eq!(
                fs::read_dir(&journal)
                    .unwrap()
                    .filter_map(Result::ok)
                    .count(),
                0,
                "recovery journal should be cleaned up after committed move"
            );
        } else {
            assert_eq!(fs::read(&src_a).unwrap(), b"from-Sub");
            assert_eq!(fs::read(&src_b).unwrap(), b"from-sub");
        }
    }

    // 2. Under a case-sensitive target root, `Sub/a.txt` and `sub/b.txt` remain distinct
    //    planned directory entries and `Sub/a.txt` vs `Sub/A.txt` do not collide.
    {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("cs-dst");
        fs::create_dir(&target).unwrap();
        let mut directories: organize::Directories = HashMap::from([(
            Vec::new(),
            organize::PlannedDir {
                identity: Some((1, 1)),
                semantics: DirCaseSemantics::CaseSensitive,
            },
        )]);
        let mut claimed = HashSet::new();
        let (k1, a1) =
            organize::plan_destination(&target, &target.join("Sub/a.txt"), &mut directories)
                .unwrap();
        let (k2, a2) =
            organize::plan_destination(&target, &target.join("sub/b.txt"), &mut directories)
                .unwrap();
        let (k3, a3) =
            organize::plan_destination(&target, &target.join("Sub/A.txt"), &mut directories)
                .unwrap();
        assert!(a1 && claimed.insert(k1));
        assert!(a2 && claimed.insert(k2));
        assert!(a3 && claimed.insert(k3));
        assert_eq!(
            directories.len(),
            3,
            "case-sensitive target root must keep Sub and sub as distinct directory entries"
        );
    }
}

#[test]
fn status_index_pagination_matches_linear_scan_across_appends_updates_and_cancel() {
    let job = Job::new();
    let total_rows = 2_600usize;
    let mut batch = Vec::with_capacity(total_rows);
    for idx in 0..total_rows {
        let mut row = Row::new(
            Path::new(&format!("src-{idx:05}.txt")),
            Some(Path::new(&format!("dst-{idx:05}.txt"))),
            Some(idx as u64),
        );
        if idx % 17 == 0 {
            row = row.with(Status::Skipped, "skip");
        } else if idx % 19 == 0 {
            row = row.with(Status::Failed, "pre-fail");
        }
        batch.push(row);
    }
    job.append(batch);
    let v_after_append = job.report.lock().unwrap().version;
    assert!(v_after_append > 0);

    // 乱序更新状态，跨越多块边界触发分块插入/删除
    for idx in (0..total_rows).step_by(3).rev() {
        let next = if idx % 6 == 0 {
            Status::Done
        } else if idx % 9 == 0 {
            Status::Failed
        } else {
            Status::Skipped
        };
        job.update(idx, next, format!("updated-{idx}"));
    }
    let v_after_updates = job.report.lock().unwrap().version;
    assert!(v_after_updates > v_after_append);

    let assert_matches_linear = |job: &Job| {
        let report = job.report.lock().unwrap();
        for filter in [
            None,
            Some(Status::Ready),
            Some(Status::Skipped),
            Some(Status::Failed),
            Some(Status::Done),
            Some(Status::Cancelled),
        ] {
            let expected_all: Vec<&Row> = match filter {
                Some(status) => report
                    .rows
                    .iter()
                    .filter(|row| row.status == status)
                    .collect(),
                None => report.rows.iter().collect(),
            };
            for offset in [0, PAGE_SIZE, PAGE_SIZE * 5, expected_all.len().saturating_sub(10), expected_all.len() + 10] {
                let page = report.page(offset, filter, false, total_rows);
                assert_eq!(page.version, report.version);
                assert_eq!(page.visible, expected_all.len(), "filter={filter:?}");
                let expected_slice: Vec<(&str, Status, &str)> = expected_all
                    .iter()
                    .skip(offset)
                    .take(PAGE_SIZE)
                    .map(|row| (row.source.as_str(), row.status, row.message.as_str()))
                    .collect();
                let actual_slice: Vec<(&str, Status, &str)> = page
                    .rows
                    .iter()
                    .map(|row| (row.source.as_str(), row.status, row.message.as_str()))
                    .collect();
                assert_eq!(
                    actual_slice, expected_slice,
                    "mismatch for filter={filter:?}, offset={offset}"
                );
            }
        }
    };

    assert_matches_linear(&job);

    // 模拟取消：所有剩余 Ready 行合并归入 Cancelled，仍须保持行号升序与计数一致
    job.cancel.store(true, Relaxed);
    job.finish(Ok(None));
    let v_after_cancel = job.report.lock().unwrap().version;
    assert!(v_after_cancel > v_after_updates);
    assert_eq!(job.report.lock().unwrap().counts.ready, 0);
    assert_matches_linear(&job);
}
