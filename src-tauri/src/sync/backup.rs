use super::{history, parse_project, tags, trash, webdav::WebDav, Project, RemoteKind, SyncStore};
use anyhow::{bail, Result};
use rusqlite::{params, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, path::Path};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

pub const LEGACY_PREFIX: Option<&str> = Some("gogosync");

#[derive(Deserialize, Serialize)]
struct ProjectConfig {
    project: Project,
    pinned: bool,
    updated: i64,
}

#[derive(Deserialize, Serialize)]
pub struct Extra {
    projects: Vec<ProjectConfig>,
    tags: Vec<String>,
    log_limit: u32,
    trash_months: u32,
}

pub fn capture(app: &AppHandle) -> Result<Extra> {
    let mut db = app.state::<SyncStore>().connect()?;
    let tx = db.transaction()?;
    let projects = {
        let mut stmt = tx.prepare("SELECT config, pinned, updated FROM projects ORDER BY id")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get(1)?, row.get(2)?))
        })?;
        rows.map(|row| {
            let (json, pinned, updated) = row?;
            Ok(ProjectConfig {
                project: parse_project(&json)?,
                pinned,
                updated,
            })
        })
        .collect::<Result<Vec<_>>>()?
    };
    let tags = {
        let mut stmt = tx.prepare("SELECT name FROM project_tags ORDER BY key")?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()?
    };
    Ok(Extra {
        projects,
        tags,
        log_limit: history::retention(&tx)?,
        trash_months: trash::retention(&tx)?,
    })
}

pub fn validate(backup: &Extra) -> Result<()> {
    if backup.log_limit == 0 || backup.trash_months > 1200 {
        bail!("无法识别此配置备份");
    }
    let mut projects = HashSet::new();
    for entry in &backup.projects {
        let project = &entry.project;
        if !projects.insert(&project.id)
            || Uuid::parse_str(&project.id).is_err()
            || !Path::new(&project.local_path).is_absolute()
            || project.interval_minutes > 1440
        {
            bail!("备份中的项目配置无效");
        }
        for endpoint in &project.endpoints {
            match endpoint.kind {
                RemoteKind::WebDav => {
                    WebDav::parse_address(&endpoint.address)?;
                }
                _ if !Path::new(&endpoint.address).is_absolute() => bail!("备份中的目标路径无效"),
                _ => {}
            }
        }
        for tag in &project.tags {
            tags::validate(tag)?;
        }
    }
    for tag in &backup.tags {
        tags::validate(tag)?;
    }
    Ok(())
}

pub fn apply(
    app: &AppHandle,
    mut backup: Extra,
    write_settings: impl FnOnce() -> Result<()>,
) -> Result<()> {
    let store = app.state::<SyncStore>();
    let mut db = store.connect()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    restore_projects(&tx, &mut backup)?;
    write_settings()?;
    tx.commit()?;
    if let Ok(mut checks) = store.file_checks.lock() {
        checks.clear();
    }
    Ok(())
}

fn restore_projects(tx: &Transaction<'_>, backup: &mut Extra) -> Result<()> {
    // Vacate the unique local-ID index before restoring snapshots with changed bindings.
    let existing = {
        let mut stmt = tx.prepare("SELECT id, config FROM projects")?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.map(|row| {
            let (id, json) = row?;
            Ok((id, parse_project(&json)?))
        })
        .collect::<Result<std::collections::HashMap<_, _>>>()?
    };
    tx.execute(
        "UPDATE projects SET config=json_remove(config, '$.localId')",
        [],
    )?;
    for entry in &mut backup.projects {
        let project = &mut entry.project;
        let previous = existing.get(&project.id);
        for endpoint in &mut project.endpoints {
            // Only retain credential bindings already known on this device for the same endpoint.
            if !previous.is_some_and(|old| {
                old.endpoints.iter().any(|saved| {
                    saved.id == endpoint.id
                        && saved.address == endpoint.address
                        && saved.kind == endpoint.kind
                        && saved.username == endpoint.username
                })
            }) {
                endpoint.id = Uuid::new_v4().to_string();
            }
        }
        if project.local_id.is_none() {
            project.local_id = Some(Uuid::new_v4());
        }
        tx.execute(
            "INSERT INTO projects(id, config, pinned, updated) VALUES(?1, ?2, ?3, ?4)
             ON CONFLICT(id) DO UPDATE SET config=excluded.config, pinned=excluded.pinned, updated=excluded.updated",
            params![project.id, serde_json::to_string(project)?, entry.pinned, entry.updated],
        )?;
    }
    let retained: HashSet<_> = backup
        .projects
        .iter()
        .map(|entry| &entry.project.id)
        .collect();
    for id in existing.keys().filter(|id| !retained.contains(id)) {
        tx.execute("DELETE FROM projects WHERE id=?1", [id])?;
    }
    tx.execute("DELETE FROM project_tags", [])?;
    tags::register(tx, &backup.tags)?;
    for entry in &backup.projects {
        tags::register(tx, &entry.project.tags)?;
    }
    tx.execute(
        "UPDATE sync_log_settings SET retention=?1 WHERE id=1",
        [backup.log_limit],
    )?;
    trash::set_retention(tx, backup.trash_months)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::{Endpoint, RefreshMode};

    #[test]
    fn restores_configuration_without_rebinding_credentials_to_changed_urls() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let store = SyncStore::new(directory.path())?;
        let mut db = store.connect()?;
        let mut project = Project {
            id: Uuid::new_v4().to_string(),
            name: "Original".into(),
            local_path: directory.path().to_string_lossy().into_owned(),
            endpoints: vec![Endpoint {
                id: Uuid::new_v4().to_string(),
                name: "WebDAV".into(),
                kind: RemoteKind::WebDav,
                address: "https://original.example/files/".into(),
                username: Some("user".into()),
            }],
            remote_id: Some(Uuid::new_v4()),
            local_id: Some(Uuid::new_v4()),
            auto_sync_enabled: None,
            interval_minutes: 15,
            tags: vec!["Work".into()],
            icon: Default::default(),
            icon_color: None,
            auto_refresh_mode: RefreshMode::Light,
        };
        let credential_id = project.endpoints[0].id.clone();
        db.execute(
            "INSERT INTO projects(id, config, updated) VALUES(?1, ?2, 1)",
            params![project.id, serde_json::to_string(&project)?],
        )?;
        project.endpoints[0].address = "https://other.example/files/".into();
        project.name = "Restored".into();
        let snapshot = Extra {
            projects: vec![ProjectConfig {
                project,
                pinned: true,
                updated: 2,
            }],
            tags: vec!["Unused".into()],
            log_limit: 42,
            trash_months: 6,
        };
        let mut snapshot = serde_json::from_slice(&serde_json::to_vec(&snapshot)?)?;
        validate(&snapshot)?;
        let tx = db.transaction()?;
        restore_projects(&tx, &mut snapshot)?;
        tx.commit()?;
        let restored = SyncStore::get(&db, &snapshot.projects[0].project.id)?;
        assert_eq!(restored.name, "Restored");
        assert_eq!(restored.interval_minutes, 15);
        assert_ne!(restored.endpoints[0].id, credential_id);
        assert_eq!(history::retention(&db)?, 42);
        assert_eq!(trash::retention(&db)?, 6);
        let count: u32 = db.query_row("SELECT count(*) FROM project_tags", [], |row| row.get(0))?;
        assert_eq!(count, 2);
        Ok(())
    }
}
