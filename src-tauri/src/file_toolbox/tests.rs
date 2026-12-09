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
