use std::collections::HashMap;
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use chrono::{DateTime, Months, Utc};
use rusqlite::Connection;
use tauri::{AppHandle, Manager};
use uuid::Uuid;

use super::{endpoint_password, engine, verified_local, SyncStore};

const DEFAULT_MONTHS: u32 = 3;
const MAX_MONTHS: u32 = 1200;
const CHECK_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
const RETRY_INTERVAL: Duration = Duration::from_secs(60 * 60);

pub(super) fn initialize(db: &Connection) -> Result<()> {
    db.execute(
        "CREATE TABLE IF NOT EXISTS sync_trash_settings (
            id INTEGER PRIMARY KEY CHECK(id=1), months INTEGER NOT NULL
        )",
        [],
    )?;
    db.execute(
        "INSERT OR IGNORE INTO sync_trash_settings(id,months) VALUES(1,?1)",
        [DEFAULT_MONTHS],
    )?;
    Ok(())
}

pub(super) fn retention(db: &Connection) -> Result<u32> {
    Ok(db.query_row(
        "SELECT months FROM sync_trash_settings WHERE id=1",
        [],
        |row| row.get(0),
    )?)
}

pub(super) fn set_retention(db: &Connection, months: u32) -> Result<()> {
    if months > MAX_MONTHS {
        bail!("回收区保留月数必须在 0 到 {MAX_MONTHS} 之间");
    }
    db.execute(
        "UPDATE sync_trash_settings SET months=?1 WHERE id=1",
        [months],
    )?;
    Ok(())
}

fn cutoff(time: DateTime<Utc>, months: u32) -> Result<i64> {
    Ok(time
        .checked_sub_months(Months::new(months))
        .context("无法计算回收区保留期限")?
        .timestamp())
}

pub(super) fn batch_created(batch: &str, entry: &engine::FileEntry) -> Option<i64> {
    let valid_id = |name: &str| {
        Uuid::parse_str(name).is_ok_and(|id| id.get_version_num() == 4 && id.to_string() == name)
    };
    if valid_id(batch) {
        // Older clients used a UUID without a timestamp.
        return entry
            .modified
            .and_then(|value| i64::try_from(value.div_euclid(1_000_000_000)).ok())
            .or_else(|| {
                DateTime::parse_from_rfc2822(entry.remote_modified.as_deref()?)
                    .ok()
                    .map(|date| date.timestamp())
            });
    }
    let (stamp, id) = batch.split_once('-')?;
    let time: i64 = stamp.parse().ok()?;
    (time > 0 && time.to_string() == stamp && valid_id(id)).then_some(time)
}

pub(super) fn start(app: AppHandle) -> Result<()> {
    thread::Builder::new()
        .name("gogosync-trash-cleanup".into())
        .spawn(move || {
            let mut deadlines = HashMap::new();
            let mut previous_months = None;
            thread::sleep(Duration::from_secs(30));
            loop {
                if let Err(error) = sweep(&app, &mut deadlines, &mut previous_months) {
                    eprintln!("[sync-trash] {error:#}");
                }
                thread::sleep(Duration::from_secs(60));
            }
        })?;
    Ok(())
}

fn sweep(
    app: &AppHandle,
    deadlines: &mut HashMap<String, Instant>,
    previous_months: &mut Option<u32>,
) -> Result<()> {
    let Some(_operation) = super::try_acquire_sync_operation() else {
        return Ok(());
    };
    let store = app.state::<SyncStore>();
    let db = store.connect()?;
    let months = retention(&db)?;
    if *previous_months != Some(months) {
        deadlines.clear();
        *previous_months = Some(months);
    }
    if months == 0 {
        return Ok(());
    }
    let now = DateTime::from_timestamp(super::now() as i64, 0).context("当前时间无效")?;
    let cutoff = cutoff(now, months)?;
    let ids = db
        .prepare("SELECT id FROM projects")?
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    deadlines.retain(|id, _| ids.contains(id));
    for id in ids {
        if deadlines
            .get(&id)
            .is_some_and(|deadline| *deadline > Instant::now())
        {
            continue;
        }
        if retention(&db)? != months {
            break;
        }
        let Some(guard) = store.try_claim(&id, true)? else {
            continue;
        };
        let Ok(project) = SyncStore::get(&db, &id) else {
            continue;
        };
        let result = verified_local(&project).and_then(|(local, _)| {
            engine::cleanup_trash(&project, &local, endpoint_password, cutoff, || {
                Ok(retention(&db)? == months)
            })
        });
        drop(guard);
        super::notify(app);
        let delay = match result {
            Ok(()) => CHECK_INTERVAL,
            Err(error) => {
                eprintln!("[sync-trash] {}: {error:#}", project.name);
                RETRY_INTERVAL
            }
        };
        deadlines.insert(id, Instant::now() + delay);
    }
    Ok(())
}

#[test]
fn uses_calendar_months_and_ignores_unrecognized_batches() -> Result<()> {
    use chrono::TimeZone;
    let end_of_may = Utc.with_ymd_and_hms(2026, 5, 31, 12, 0, 0).unwrap();
    assert_eq!(
        cutoff(end_of_may, 3)?,
        Utc.with_ymd_and_hms(2026, 2, 28, 12, 0, 0)
            .unwrap()
            .timestamp()
    );
    let id = Uuid::new_v4();
    let entry = engine::FileEntry {
        modified: Some(56_000_000_000),
        ..Default::default()
    };
    assert_eq!(batch_created(&format!("100-{id}"), &entry), Some(100));
    assert_eq!(batch_created(&id.to_string(), &entry), Some(56));
    assert_eq!(batch_created("backup", &entry), None);
    assert_eq!(batch_created(&id.to_string(), &Default::default()), None);
    let db = Connection::open_in_memory()?;
    initialize(&db)?;
    assert_eq!(retention(&db)?, 3);
    set_retention(&db, 0)?;
    initialize(&db)?;
    assert_eq!(retention(&db)?, 0);
    assert!(set_retention(&db, MAX_MONTHS + 1).is_err());
    Ok(())
}
