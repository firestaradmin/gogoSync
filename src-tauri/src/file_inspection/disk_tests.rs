use super::*;
use std::{fs::File, path::Path, time::Instant};

fn sized(path: &Path, size: u64) {
    File::create(path).unwrap().set_len(size).unwrap();
}

#[test]
fn sums_nested_directories_and_pages_children_without_rescanning() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path();
    fs::create_dir_all(path.join("large/deep")).unwrap();
    sized(&path.join("large/blob"), 900);
    sized(&path.join("large/deep/blob"), 100);
    sized(&path.join("direct"), 20);
    for index in 0..70 {
        let child = path.join(format!("small-{index:02}"));
        fs::create_dir(&child).unwrap();
        sized(&child.join("blob"), 1);
    }

    let snapshot = scan(path.to_path_buf(), &mut Job::for_test()).unwrap();
    let page = snapshot.page(snapshot.id, 0, 0).unwrap();
    assert_eq!(page.usage.bytes, 1090);
    assert_eq!(page.usage.files, 73);
    assert_eq!(page.usage.directories, 72);
    assert_eq!(page.direct_bytes, 20);
    assert_eq!(page.chart.len(), 1);
    assert_eq!(page.children.len(), PAGE_SIZE);
    assert_eq!(page.next_offset, Some(PAGE_SIZE));
    assert_eq!(page.previous_offset, None);

    let child_id = page.children[0].id;
    sized(&path.join("large/new"), 300);
    let child = snapshot.page(snapshot.id, child_id, 0).unwrap();
    assert_eq!(child.parent_id, Some(0));
    assert_eq!(child.usage.bytes, 1000);
    assert_eq!(child.direct_bytes, 900);
    assert_eq!(child.children[0].usage.bytes, 100);
    let next = snapshot.page(snapshot.id, 0, PAGE_SIZE + 1).unwrap();
    assert_eq!(next.previous_offset, Some(0));
    assert_eq!(next.children.len(), 31);
    assert_eq!(next.children[0].rank, PAGE_SIZE);
    assert_eq!(next.next_offset, None);
}

#[test]
fn skips_links_without_counting_targets_twice() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    fs::create_dir(root.join("child")).unwrap();
    sized(&root.join("child/file"), 12);
    let link = root.join("child/back");
    #[cfg(unix)]
    std::os::unix::fs::symlink(root, &link).unwrap();
    #[cfg(windows)]
    if std::os::windows::fs::symlink_dir(root, &link).is_err() {
        let result = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command",
                "New-Item -ItemType Junction -Path $env:GOGO_TEST_JUNCTION -Target $env:GOGO_TEST_JUNCTION_TARGET -ErrorAction Stop | Out-Null"])
            .env("GOGO_TEST_JUNCTION", &link)
            .env("GOGO_TEST_JUNCTION_TARGET", root)
            .output()
            .unwrap();
        if !result.status.success() {
            eprintln!("skipping link fixture because junction creation is unavailable");
            return;
        }
    }
    let snapshot = scan(root.to_path_buf(), &mut Job::for_test()).unwrap();
    let page = snapshot.page(snapshot.id, 0, 0).unwrap();
    assert_eq!(page.usage.bytes, 12);
    assert_eq!(page.usage.skipped, 1);
    assert_eq!(page.usage.directories, 1);
    assert_eq!(page.children[0].usage.skipped, 1);
    #[cfg(windows)]
    fs::remove_dir(link).unwrap();
}

#[test]
fn rejects_bad_root_and_honors_cancel() {
    let fixture = tempfile::tempdir().unwrap();
    let missing = fixture.path().join("missing");
    assert!(scan(missing, &mut Job::for_test()).is_err());
    let mut job = Job::for_test();
    job.status.store(
        super::super::CANCELLED,
        std::sync::atomic::Ordering::Relaxed,
    );
    assert_eq!(
        scan(fixture.path().to_path_buf(), &mut job)
            .err()
            .as_deref(),
        Some(super::super::CANCEL_MESSAGE)
    );
}

#[test]
fn starting_new_disk_scan_supersedes_previous_scan_at_checkpoint() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    fs::create_dir(root.join("alpha")).unwrap();
    sized(&root.join("alpha/file.bin"), 64);

    let state = super::super::DiskUsageState::default();
    let first_id = Uuid::new_v4();
    let second_id = Uuid::new_v4();
    let mut first_job = Job::for_test_in(&state, first_id);
    state.register_disk_scan(first_id, first_job.status.clone());

    // 启动第二次根目录扫描时，自动标记第一次扫描为 SUPERSEDED，使其在下一检查点立即停止读盘
    let mut second_job = Job::for_test_in(&state, second_id);
    state.register_disk_scan(second_id, second_job.status.clone());

    assert_eq!(
        first_job
            .status
            .load(std::sync::atomic::Ordering::Relaxed),
        super::super::SUPERSEDED
    );
    assert_eq!(
        scan(root.to_path_buf(), &mut first_job).err().as_deref(),
        Some(super::super::SUPERSEDED_MESSAGE)
    );

    let snapshot = scan(root.to_path_buf(), &mut second_job).unwrap();
    let page = snapshot.page(second_id, 0, 0).unwrap();
    assert_eq!(page.usage.bytes, 64);
    assert_eq!(page.usage.files, 1);
}

#[cfg(windows)]
#[test]
#[ignore = "requires changing permissions on a temporary Windows directory"]
fn reports_unreadable_subdirectory_as_partial() {
    use std::process::Command;

    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    let denied = root.join("denied");
    fs::create_dir(&denied).unwrap();
    sized(&root.join("visible"), 8);
    sized(&denied.join("hidden"), 99);
    let who = Command::new("whoami.exe")
        .args(["/user", "/fo", "csv", "/nh"])
        .output()
        .unwrap();
    assert!(who.status.success());
    let csv = String::from_utf8_lossy(&who.stdout);
    let sid = format!(
        "*{}",
        csv.trim().rsplit(',').next().unwrap().trim_matches('"')
    );
    let blocked = Command::new("icacls.exe")
        .arg(&denied)
        .args(["/deny", &format!("{sid}:(RD)")])
        .output()
        .unwrap();
    assert!(blocked.status.success());
    let snapshot = scan(root.to_path_buf(), &mut Job::for_test());
    let restored = Command::new("icacls.exe")
        .arg(&denied)
        .args(["/remove:d", &sid])
        .output()
        .unwrap();
    assert!(restored.status.success());
    let snapshot = snapshot.unwrap();
    let page = snapshot.page(snapshot.id, 0, 0).unwrap();
    assert_eq!(page.usage.bytes, 8);
    assert_eq!(page.usage.errors, 1);
    assert_eq!(page.children[0].usage.errors, 1);
    assert_eq!(page.issues.len(), 1);
}

#[test]
#[ignore = "representative local performance fixture"]
fn many_files_performance() {
    let fixture = tempfile::tempdir().unwrap();
    let root = fixture.path();
    for directory in 0..100 {
        let child = root.join(format!("directory-{directory:03}"));
        fs::create_dir(&child).unwrap();
        for file in 0..250 {
            sized(&child.join(format!("file-{file:03}")), 512);
        }
    }
    let start = Instant::now();
    let snapshot = scan(root.to_path_buf(), &mut Job::for_test()).unwrap();
    let scanned = start.elapsed();
    let start = Instant::now();
    let page = snapshot.page(snapshot.id, 0, 0).unwrap();
    let paged = start.elapsed();
    assert_eq!(page.usage.files, 25_000);
    assert_eq!(page.usage.bytes, 25_000 * 512);
    assert_eq!(snapshot.directories.len(), 101);
    eprintln!("25,000 files scanned in {scanned:?}, root page assembled in {paged:?}");
}
