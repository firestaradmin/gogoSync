use super::*;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    name: String,
    project_count: usize,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum TagEdit {
    Create { name: String },
    Rename { previous: String, name: String },
    Delete { name: String },
}

pub(super) fn validate(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 32 || name.chars().any(char::is_control) {
        bail!("请输入 1 到 32 个字符的标签名称，且不能包含控制字符");
    }
    Ok(name)
}

fn projects(db: &Connection) -> Result<Vec<Project>> {
    let mut statement = db.prepare("SELECT config FROM projects ORDER BY updated DESC")?;
    let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
    rows.map(|row| parse_project(&row?)).collect()
}

pub(super) fn initialize(db: &mut Connection) -> Result<()> {
    let tx = db.transaction()?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_tags (key TEXT PRIMARY KEY, name TEXT NOT NULL)",
    )?;
    for project in projects(&tx)? {
        register(&tx, &project.tags)?;
    }
    Ok(tx.commit()?)
}

pub(super) fn register(db: &Connection, names: &[String]) -> Result<()> {
    for name in names {
        db.execute(
            "INSERT OR IGNORE INTO project_tags(key, name) VALUES(?1, ?2)",
            params![name.to_lowercase(), name],
        )?;
    }
    Ok(())
}

fn list(db: &Connection) -> Result<Vec<Tag>> {
    let mut counts = HashMap::new();
    for project in projects(db)? {
        for key in project
            .tags
            .iter()
            .map(|name| name.to_lowercase())
            .collect::<HashSet<_>>()
        {
            *counts.entry(key).or_insert(0) += 1;
        }
    }
    let mut statement = db.prepare("SELECT key, name FROM project_tags ORDER BY name")?;
    let tags = statement.query_map([], |row| {
        let key: String = row.get(0)?;
        Ok(Tag {
            name: row.get(1)?,
            project_count: counts.get(&key).copied().unwrap_or_default(),
        })
    })?;
    Ok(tags.collect::<rusqlite::Result<_>>()?)
}

fn apply(db: &mut Connection, edit: TagEdit) -> Result<Vec<Tag>> {
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let (old_key, replacement) = match edit {
        TagEdit::Create { name } => (None, Some(validate(&name)?.to_owned())),
        TagEdit::Rename { previous, name } => (
            Some(previous.to_lowercase()),
            Some(validate(&name)?.to_owned()),
        ),
        TagEdit::Delete { name } => (Some(name.to_lowercase()), None),
    };
    if let Some(key) = &old_key {
        if tx.execute("DELETE FROM project_tags WHERE key=?1", [key])? == 0 {
            bail!("标签已不存在，请刷新后重试");
        }
    }
    if let Some(name) = &replacement {
        if tx.execute(
            "INSERT OR IGNORE INTO project_tags(key, name) VALUES(?1, ?2)",
            params![name.to_lowercase(), name],
        )? == 0
        {
            bail!("已存在同名标签");
        }
    }
    if let Some(key) = old_key {
        for project in projects(&tx)? {
            if !project.tags.iter().any(|name| name.to_lowercase() == key) {
                continue;
            }
            let names: Vec<_> = project
                .tags
                .iter()
                .filter_map(|name| {
                    if name.to_lowercase() == key {
                        replacement.as_ref()
                    } else {
                        Some(name)
                    }
                })
                .collect();
            tx.execute(
                "UPDATE projects SET config=json_set(config, '$.tags', json(?2)) WHERE id=?1",
                params![project.id, serde_json::to_string(&names)?],
            )?;
        }
    }
    let tags = list(&tx)?;
    tx.commit()?;
    Ok(tags)
}

#[tauri::command]
pub async fn list_sync_tags(app: AppHandle) -> Result<Vec<Tag>, String> {
    background_read(move || list(&app.state::<SyncStore>().connect()?)).await
}

#[tauri::command]
pub async fn edit_sync_tag(app: AppHandle, edit: TagEdit) -> Result<Vec<Tag>, String> {
    background(move || {
        let tags = apply(&mut app.state::<SyncStore>().connect()?, edit)?;
        crate::config_backup::changed(&app);
        notify(&app);
        Ok(tags)
    })
    .await
}

#[cfg(test)]
#[test]
fn keeps_unused_tags_and_updates_project_assignments() -> Result<()> {
    let mut db = Connection::open_in_memory()?;
    db.execute_batch("CREATE TABLE projects (id TEXT PRIMARY KEY, config TEXT, updated INTEGER)")?;
    let project = serde_json::json!({
        "id": "id", "name": "Project", "localPath": "local", "intervalMinutes": 0, "tags": ["Work", "团队"]
    });
    db.execute(
        "INSERT INTO projects VALUES('id',?1,1)",
        [project.to_string()],
    )?;
    initialize(&mut db)?;
    assert_eq!(list(&db)?.len(), 2);
    let tags = apply(
        &mut db,
        TagEdit::Create {
            name: "Archive".into(),
        },
    )?;
    assert!(tags
        .iter()
        .any(|tag| tag.name == "Archive" && tag.project_count == 0));
    assert!(apply(
        &mut db,
        TagEdit::Rename {
            previous: "Work".into(),
            name: "archive".into()
        }
    )
    .is_err());
    let tags = apply(
        &mut db,
        TagEdit::Rename {
            previous: "WORK".into(),
            name: "工作".into(),
        },
    )?;
    assert!(tags
        .iter()
        .any(|tag| tag.name == "工作" && tag.project_count == 1));
    assert_eq!(projects(&db)?[0].tags, ["工作", "团队"]);
    apply(
        &mut db,
        TagEdit::Delete {
            name: "工作".into(),
        },
    )?;
    assert_eq!(projects(&db)?[0].tags, ["团队"]);
    Ok(())
}
