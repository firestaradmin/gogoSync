use std::collections::BTreeMap;
use std::time::Duration;

use anyhow::{Context, Result};
use rusqlite::{params, Connection, OptionalExtension};
use uuid::Uuid;

use super::engine::{FileEntry, LocalMarker, Version};
use super::folder::Folder;
use super::status::Snapshot;

pub(super) struct ProjectState(Connection);
pub(super) type HashCache = BTreeMap<String, (FileEntry, Version)>;

pub(super) fn device_id(db: &Connection) -> Result<String> {
    db.execute(
        "INSERT OR IGNORE INTO sync_device(id, uuid) VALUES(1, ?1)",
        [Uuid::new_v4().to_string()],
    )?;
    Ok(
        db.query_row("SELECT uuid FROM sync_device WHERE id=1", [], |row| {
            row.get(0)
        })?,
    )
}

impl ProjectState {
    fn database(local: &Folder, marker: &LocalMarker) -> Result<Self> {
        marker.ensure(local)?;
        let path = local.path(".gogosync/state.sqlite3")?;
        // SQLite may open these alongside the database during recovery.
        local.path(".gogosync/state.sqlite3-journal")?;
        local.path(".gogosync/state.sqlite3-wal")?;
        local.path(".gogosync/state.sqlite3-shm")?;
        Self::initialize(Connection::open(path).context("无法打开项目状态数据库")?)
    }

    pub fn restore_baseline(
        local: &Folder,
        marker: &LocalMarker,
        registry: &Connection,
        versions: &BTreeMap<String, Version>,
    ) -> Result<()> {
        let device = device_id(registry)?;
        let owner = format!("{device}:{}:{}", marker.local_id, marker.remote_id);
        let state = Self::database(local, marker)?;
        let tx = state.0.unchecked_transaction()?;
        state.put("owner", &owner)?;
        for (path, version) in versions {
            state.record(path, version)?;
        }
        Ok(tx.commit()?)
    }

    pub fn open(
        local: &Folder,
        marker: &LocalMarker,
        registry: &Connection,
        project_id: &str,
    ) -> Result<Self> {
        let device = device_id(registry)?;
        let owner = format!("{device}:{}:{}", marker.local_id, marker.remote_id);
        let state = Self::database(local, marker)?;
        let tx = state.0.unchecked_transaction()?;
        let previous: Option<String> = tx
            .query_row("SELECT value FROM settings WHERE key='owner'", [], |row| {
                row.get(0)
            })
            .optional()?;
        if previous.as_deref() != Some(&owner) {
            tx.execute_batch("DELETE FROM baseline; DELETE FROM cache; DELETE FROM settings;")?;
            let mut legacy =
                registry.prepare("SELECT path, hash, tag FROM baseline WHERE project_id=?1")?;
            let mut rows = legacy.query([project_id])?;
            while let Some(row) = rows.next()? {
                tx.execute(
                    "INSERT INTO baseline(path,hash,tag) VALUES(?1,?2,?3)",
                    params![
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, Option<String>>(2)?
                    ],
                )?;
            }
            tx.execute(
                "INSERT INTO settings(key,value) VALUES('owner',?1)",
                [&owner],
            )?;
        }
        tx.commit()?;
        // Retrying after a restart is safe once the local transaction has committed.
        registry.execute("DELETE FROM baseline WHERE project_id=?1", [project_id])?;
        Ok(state)
    }

    fn initialize(db: Connection) -> Result<Self> {
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(
            "CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS baseline(path TEXT PRIMARY KEY, hash TEXT NOT NULL, tag TEXT);
             CREATE TABLE IF NOT EXISTS cache(
                scope TEXT NOT NULL, path TEXT NOT NULL, attributes TEXT NOT NULL,
                hash TEXT NOT NULL, tag TEXT, PRIMARY KEY(scope,path)
             );",
        )?;
        Ok(Self(db))
    }

    #[cfg(test)]
    pub fn memory() -> Result<Self> {
        Self::initialize(Connection::open_in_memory()?)
    }

    pub fn baseline(&self) -> Result<BTreeMap<String, Version>> {
        let mut query = self.0.prepare("SELECT path,hash,tag FROM baseline")?;
        let records = query
            .query_map([], |row| {
                Ok((
                    row.get(0)?,
                    Version {
                        hash: row.get(1)?,
                        tag: row.get(2)?,
                    },
                ))
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(records)
    }

    pub fn record(&self, path: &str, version: &Version) -> Result<()> {
        self.0.execute(
            "INSERT INTO baseline(path,hash,tag) VALUES(?1,?2,?3)
             ON CONFLICT(path) DO UPDATE SET hash=excluded.hash,tag=excluded.tag
             WHERE hash IS NOT excluded.hash OR tag IS NOT excluded.tag",
            params![path, version.hash, version.tag],
        )?;
        Ok(())
    }

    pub fn forget(&self, path: &str) -> Result<()> {
        let tx = self.0.unchecked_transaction()?;
        tx.execute("DELETE FROM baseline WHERE path=?1", [path])?;
        tx.execute("DELETE FROM cache WHERE path=?1", [path])?;
        tx.commit()?;
        Ok(())
    }

    pub fn record_move(&self, source: &str, target: &str, version: &Version) -> Result<()> {
        let tx = self.0.unchecked_transaction()?;
        self.record(target, version)?;
        tx.execute("DELETE FROM baseline WHERE path=?1", [source])?;
        tx.execute("DELETE FROM cache WHERE path=?1", [source])?;
        Ok(tx.commit()?)
    }

    pub fn cache(&self, scope: &str) -> Result<HashCache> {
        let mut query = self
            .0
            .prepare("SELECT path,attributes,hash,tag FROM cache WHERE scope=?1")?;
        let mut rows = query.query([scope])?;
        let mut cache = BTreeMap::new();
        while let Some(row) = rows.next()? {
            let attributes: String = row.get(1)?;
            cache.insert(
                row.get(0)?,
                (
                    serde_json::from_str::<FileEntry>(&attributes)?,
                    Version {
                        hash: row.get(2)?,
                        tag: row.get(3)?,
                    },
                ),
            );
        }
        Ok(cache)
    }

    pub fn save_cache(&self, scope: &str, old: &HashCache, observed: &HashCache) -> Result<()> {
        let tx = self.0.unchecked_transaction()?;
        let mut remove = tx.prepare_cached("DELETE FROM cache WHERE scope=?1 AND path=?2")?;
        for path in old.keys().filter(|path| !observed.contains_key(*path)) {
            remove.execute(params![scope, path])?;
        }
        let mut store = tx.prepare_cached(
            "INSERT INTO cache(scope,path,attributes,hash,tag) VALUES(?1,?2,?3,?4,?5)
             ON CONFLICT(scope,path) DO UPDATE SET attributes=excluded.attributes,hash=excluded.hash,tag=excluded.tag",
        )?;
        for (path, (attributes, version)) in observed {
            if old.get(path).is_some_and(|(previous, cached)| {
                previous == attributes && cached.hash == version.hash && cached.tag == version.tag
            }) {
                continue;
            }
            store.execute(params![
                scope,
                path,
                serde_json::to_string(attributes)?,
                version.hash,
                version.tag
            ])?;
        }
        drop(remove);
        drop(store);
        tx.commit()?;
        Ok(())
    }

    pub fn get(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .0
            .query_row("SELECT value FROM settings WHERE key=?1", [key], |row| {
                row.get(0)
            })
            .optional()?)
    }

    pub fn put(&self, key: &str, value: &str) -> Result<()> {
        self.0.execute(
            "INSERT INTO settings(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn clear(&self) -> Result<()> {
        self.0.execute_batch(
            "BEGIN; DELETE FROM baseline; DELETE FROM cache; DELETE FROM settings WHERE key<>'owner'; COMMIT;",
        )?;
        Ok(())
    }

    pub fn observation(&self, snapshot: &Snapshot) -> Result<Option<Snapshot>> {
        let key = format!("observation:{}", snapshot.endpoint_id);
        if let Some(previous) = self.get(&key)? {
            let previous: Snapshot = serde_json::from_str(&previous)?;
            if previous.rules_revision == snapshot.rules_revision {
                return Ok(Some(previous));
            }
        }
        self.set_observation(snapshot)?;
        Ok(None)
    }

    pub fn set_observation(&self, snapshot: &Snapshot) -> Result<()> {
        self.put(
            &format!("observation:{}", snapshot.endpoint_id),
            &serde_json::to_string(snapshot)?,
        )
    }

    pub fn reset_observations(&self) -> Result<()> {
        self.0
            .execute("DELETE FROM settings WHERE key LIKE 'observation:%'", [])?;
        Ok(())
    }
}

#[test]
fn migrates_existing_baseline_and_keeps_it_on_same_device_move() -> Result<()> {
    use std::fs;

    let temp = tempfile::tempdir()?;
    let original = temp.path().join("original");
    let moved = temp.path().join("moved");
    let copied = temp.path().join("copied");
    fs::create_dir(&original)?;
    let marker = LocalMarker {
        local_id: Uuid::new_v4(),
        remote_id: Uuid::new_v4(),
    };
    let registry = || -> Result<Connection> {
        let db = Connection::open_in_memory()?;
        db.execute_batch(
            "CREATE TABLE baseline(project_id TEXT,path TEXT,hash TEXT,tag TEXT);
             CREATE TABLE sync_device(id INTEGER PRIMARY KEY,uuid TEXT);",
        )?;
        Ok(db)
    };
    let first = registry()?;
    first.execute(
        "INSERT INTO baseline VALUES('project','data.txt','hash','entry:\"v1\"')",
        [],
    )?;
    let state = ProjectState::open(&Folder(original.clone()), &marker, &first, "project")?;
    assert_eq!(
        state.baseline()?["data.txt"].tag.as_deref(),
        Some("entry:\"v1\"")
    );
    assert_eq!(
        first.query_row("SELECT COUNT(*) FROM baseline", [], |row| row
            .get::<_, u64>(0))?,
        0
    );
    drop(state);
    fs::rename(&original, &moved)?;
    let state = ProjectState::open(&Folder(moved.clone()), &marker, &first, "project")?;
    assert_eq!(state.baseline()?["data.txt"].hash, "hash");
    drop(state);

    fs::create_dir_all(copied.join(".gogosync"))?;
    fs::copy(
        moved.join(".gogosync/state.sqlite3"),
        copied.join(".gogosync/state.sqlite3"),
    )?;
    let second = registry()?;
    let state = ProjectState::open(&Folder(copied), &marker, &second, "other-project")?;
    assert!(state.baseline()?.is_empty());
    Ok(())
}
