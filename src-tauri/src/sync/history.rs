use anyhow::{bail, Context, Result};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use serde_json::Value;

const DEFAULT_LIMIT: u32 = 100;
const PAGE_SIZE: usize = 50;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogSummary {
    id: i64,
    attempt: Option<u64>,
    failed: bool,
    protocol: Option<String>,
    uploaded: u64,
    downloaded: u64,
    conflicts: u64,
    skipped: u64,
    deleted: u64,
    moved: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LogPage {
    entries: Vec<LogSummary>,
    next_before_id: Option<i64>,
}

#[derive(Serialize)]
pub struct LogDetail {
    attempt: Option<u64>,
    report: Option<Value>,
    error: Option<String>,
}

pub(super) fn initialize(db: &mut Connection) -> Result<()> {
    let tx = db.transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS sync_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            attempt INTEGER,
            report TEXT,
            error TEXT,
            CHECK ((report IS NOT NULL) <> (error IS NOT NULL))
         );
         CREATE INDEX IF NOT EXISTS sync_logs_project ON sync_logs(project_id, id DESC);
         CREATE TABLE IF NOT EXISTS sync_log_settings (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            retention INTEGER NOT NULL CHECK (retention > 0)
         );",
    )?;
    if tx.execute(
        "INSERT OR IGNORE INTO sync_log_settings(id, retention) VALUES (1, ?1)",
        [DEFAULT_LIMIT],
    )? != 0
    {
        // The legacy timestamp belongs to the most recent attempt, which may have failed.
        tx.execute_batch(
            "INSERT INTO sync_logs(project_id, attempt, report)
             SELECT id, CASE WHEN last_error IS NULL THEN last_attempt END, last_report
             FROM projects WHERE last_report IS NOT NULL;
             INSERT INTO sync_logs(project_id, attempt, error)
             SELECT id, last_attempt, last_error FROM projects WHERE last_error IS NOT NULL;",
        )?;
    }
    Ok(tx.commit()?)
}

pub(super) fn retention(db: &Connection) -> Result<u32> {
    Ok(db.query_row(
        "SELECT retention FROM sync_log_settings WHERE id=1",
        [],
        |row| row.get(0),
    )?)
}

pub(super) fn set_retention(db: &mut Connection, limit: u32) -> Result<()> {
    if limit == 0 {
        bail!("请输入大于 0 的日志保留条数");
    }
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let previous = retention(&tx)?;
    tx.execute(
        "UPDATE sync_log_settings SET retention=?1 WHERE id=1",
        [limit],
    )?;
    if limit < previous {
        tx.execute(
            "DELETE FROM sync_logs WHERE id IN (
                SELECT id FROM (
                    SELECT id, ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY id DESC) AS position
                    FROM sync_logs
                ) WHERE position > ?1
             )",
            [limit],
        )?;
    }
    Ok(tx.commit()?)
}

pub(super) fn record(
    db: &mut Connection,
    id: &str,
    attempt: u64,
    report: Option<&str>,
    error: Option<&str>,
) -> Result<()> {
    let tx = db.transaction()?;
    tx.execute(
        "UPDATE projects SET last_report=COALESCE(?2, last_report), last_error=?3 WHERE id=?1",
        params![id, report, error],
    )?;
    tx.execute(
        "INSERT INTO sync_logs(project_id, attempt, report, error) VALUES (?1, ?2, ?3, ?4)",
        params![id, attempt, report, error],
    )?;
    tx.execute(
        "DELETE FROM sync_logs WHERE project_id=?1 AND id < (
            SELECT id FROM sync_logs WHERE project_id=?1 ORDER BY id DESC LIMIT 1 OFFSET ?2
         )",
        params![id, retention(&tx)? - 1],
    )?;
    Ok(tx.commit()?)
}

pub(super) fn list(db: &Connection, id: &str, before: Option<i64>) -> Result<LogPage> {
    let mut query = db.prepare(
        "SELECT id, attempt, error IS NOT NULL, json_extract(report, '$.protocol'),
                COALESCE(json_extract(report, '$.uploaded'), 0), COALESCE(json_extract(report, '$.downloaded'), 0),
                COALESCE(json_extract(report, '$.conflicts'), 0), COALESCE(json_extract(report, '$.skipped'), 0),
                COALESCE(json_extract(report, '$.deleted'), 0),
                COALESCE(json_extract(report, '$.moved'), 0)
         FROM sync_logs WHERE project_id=?1 AND id <= ?2 ORDER BY id DESC LIMIT ?3",
    )?;
    let mut entries = query
        .query_map(
            params![
                id,
                before.map_or(i64::MAX, |value| value.saturating_sub(1)),
                PAGE_SIZE + 1
            ],
            |row| {
                Ok(LogSummary {
                    id: row.get(0)?,
                    attempt: row.get(1)?,
                    failed: row.get(2)?,
                    protocol: row.get(3)?,
                    uploaded: row.get(4)?,
                    downloaded: row.get(5)?,
                    conflicts: row.get(6)?,
                    skipped: row.get(7)?,
                    deleted: row.get(8)?,
                    moved: row.get(9)?,
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let next_before_id = (entries.len() > PAGE_SIZE).then(|| {
        entries.truncate(PAGE_SIZE);
        entries[PAGE_SIZE - 1].id
    });
    Ok(LogPage {
        entries,
        next_before_id,
    })
}

pub(super) fn detail(db: &Connection, project: &str, id: i64) -> Result<LogDetail> {
    let (attempt, report, error): (Option<u64>, Option<String>, Option<String>) = db
        .query_row(
            "SELECT attempt, report, error FROM sync_logs WHERE project_id=?1 AND id=?2",
            params![project, id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?
        .context("这条同步日志已超出保留范围或不存在")?;
    Ok(LogDetail {
        attempt,
        report: report.map(|json| serde_json::from_str(&json)).transpose()?,
        error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const REPORT: &str =
        r#"{"protocol":"SMB","uploaded":2,"downloaded":1,"conflicts":0,"skipped":0,"items":[]}"#;

    fn legacy_db() -> Connection {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "PRAGMA foreign_keys=ON;
             CREATE TABLE projects (id TEXT PRIMARY KEY, last_attempt INTEGER, last_report TEXT, last_error TEXT);",
        ).unwrap();
        db
    }

    #[test]
    fn migrates_legacy_status_once_and_distinguishes_failure_time() {
        let mut db = legacy_db();
        db.execute(
            "INSERT INTO projects VALUES ('a', 42, ?1, 'offline')",
            [REPORT],
        )
        .unwrap();
        initialize(&mut db).unwrap();
        initialize(&mut db).unwrap();
        let page = list(&db, "a", None).unwrap();
        assert_eq!(page.entries.len(), 2);
        assert!(page.entries[0].failed);
        assert_eq!(page.entries[0].attempt, Some(42));
        assert_eq!(page.entries[1].attempt, None);
        assert_eq!(page.entries[1].uploaded, 2);
        let error = detail(&db, "a", page.entries[0].id).unwrap();
        assert_eq!(error.error.as_deref(), Some("offline"));
        assert!(error.report.is_none());
        assert!(detail(&db, "another-project", page.entries[0].id).is_err());
    }

    #[test]
    fn bounds_each_project_and_paginates_equal_timestamps() {
        let mut db = legacy_db();
        db.execute_batch("INSERT INTO projects(id) VALUES ('a'), ('b');")
            .unwrap();
        initialize(&mut db).unwrap();
        assert_eq!(retention(&db).unwrap(), 100);
        for _ in 0..105 {
            record(&mut db, "a", 42, Some(REPORT), None).unwrap();
        }
        record(&mut db, "b", 42, Some(REPORT), None).unwrap();
        let first = list(&db, "a", None).unwrap();
        assert_eq!(first.entries.len(), 50);
        let second = list(&db, "a", first.next_before_id).unwrap();
        assert_eq!(second.entries.len(), 50);
        assert!(second.next_before_id.is_none());
        assert!(first.entries[49].id > second.entries[0].id);
        assert!(detail(&db, "a", 5).is_err());

        assert!(set_retention(&mut db, 0).is_err());
        set_retention(&mut db, 2).unwrap();
        initialize(&mut db).unwrap();
        assert_eq!(retention(&db).unwrap(), 2);
        assert_eq!(list(&db, "a", None).unwrap().entries.len(), 2);
        assert_eq!(list(&db, "b", None).unwrap().entries.len(), 1);
        record(&mut db, "a", 43, None, Some("offline")).unwrap();
        let page = list(&db, "a", None).unwrap();
        assert_eq!(page.entries.len(), 2);
        assert!(page.entries[0].failed);
        assert!(!page.entries[1].failed);
    }
}
