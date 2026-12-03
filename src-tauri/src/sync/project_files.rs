use super::*;

fn overlaps(first: &Path, second: &Path) -> bool {
    first.starts_with(second) || second.starts_with(first)
}

fn check_location(db: &Connection, app_data: &Path, project: &Project, path: &Path) -> Result<()> {
    if path.parent().is_none() || overlaps(path, app_data) {
        bail!("项目目录不能使用磁盘根目录或与应用数据目录重叠");
    }
    let mut query = db.prepare("SELECT config FROM projects")?;
    for config in query.query_map([], |row| row.get::<_, String>(0))? {
        let other = parse_project(&config?)?;
        if other.id != project.id
            && fs::canonicalize(&other.local_path).is_ok_and(|root| overlaps(&root, path))
        {
            bail!("目录与项目「{}」的本地目录重叠", other.name);
        }
        for endpoint in other
            .endpoints
            .iter()
            .filter(|endpoint| endpoint.kind == RemoteKind::Local)
        {
            if fs::canonicalize(&endpoint.address).is_ok_and(|root| overlaps(&root, path)) {
                bail!("目录与项目「{}」的本地远端入口重叠", other.name);
            }
        }
    }
    Ok(())
}

fn app_data(store: &SyncStore) -> Result<PathBuf> {
    Ok(fs::canonicalize(
        store.path.parent().context("缺少应用数据目录")?,
    )?)
}

fn update_location(
    db: &Connection,
    project: &mut Project,
    path: String,
    marker: &LocalMarker,
) -> Result<()> {
    project.local_path = path;
    project.local_id = Some(marker.local_id);
    db.execute(
        "UPDATE projects SET config=?2, updated=?3, last_error=NULL WHERE id=?1",
        params![project.id, serde_json::to_string(project)?, now()],
    )?;
    Ok(())
}

fn restore(store: &SyncStore, path: &str, expected_id: Option<&str>) -> Result<String> {
    let local = engine::local_path(path)?;
    let marker = LocalMarker::read(&local)?
        .context("该目录没有 .gogosync/project.json，请选择移动后的项目根目录")?;
    let mut db = store.connect()?;
    let id: String = db
        .query_row(
            "SELECT id FROM projects WHERE COALESCE(json_extract(config, '$.localId'), id)=?1",
            [marker.local_id.to_string()],
            |row| row.get(0),
        )
        .optional()?
        .context("本机没有对应的项目配置。可通过「导入远端项目」重新关联该目录")?;
    if expected_id.is_some_and(|expected| expected != id) {
        bail!("所选目录属于另一个项目，请选择此项目移动后的目录");
    }
    let guard = store.claim(&id)?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut project = SyncStore::get(&tx, &id)?;
    if binding_id(&project)? != marker.local_id
        || project.remote_id != Some(marker.remote_id)
        || LocalMarker::read(&local)?.as_ref() != Some(&marker)
    {
        bail!("本地目录与已登记的项目不匹配");
    }
    match fs::canonicalize(&project.local_path) {
        Ok(previous) if previous == local.0 => {
            drop(guard);
            return Ok(id);
        }
        Ok(_) => bail!("原目录仍存在。请移动整个原目录，避免关联到副本"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        Err(error) => return Err(error).context("无法确认原目录已移动"),
    }
    check_location(&tx, &app_data(store)?, &project, &local.0)?;
    update_location(&tx, &mut project, path.to_owned(), &marker)?;
    tx.commit()?;
    store.clear_file_check(&id);
    drop(guard);
    Ok(id)
}

fn require_absent(path: &Path) -> Result<()> {
    match fs::symlink_metadata(path) {
        Ok(_) => bail!("原位置已有文件或目录。请检查原目录，或选择移动后的项目目录"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error).context("无法检查原目录"),
    }
}

fn rebuild_local(
    store: &SyncStore,
    id: &str,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
) -> Result<Report> {
    let mut db = store.connect()?;
    let project = SyncStore::get(&db, id)?;
    let marker = project_marker(&project)?;
    let path = Path::new(&project.local_path);
    if !path.is_absolute() {
        bail!("本地目录需要使用绝对路径");
    }
    require_absent(path)?;
    let parent = path.parent().context("原目录没有可用的上一级目录")?;
    let parent =
        fs::canonicalize(parent).context("原目录的上一级目录不可访问，请先恢复上一级目录")?;
    let name = path.file_name().context("原目录需要使用有效的目录名称")?;
    let target = parent.join(name);
    let app_data = app_data(store)?;
    check_location(&db, &app_data, &project, &target)?;
    let temp = tempfile::Builder::new()
        .prefix(".gogosync-tmp-restore-")
        .tempdir_in(parent)?;
    let staging = folder::Folder(temp.path().to_owned());
    let (report, versions) = engine::download_project(
        &project,
        &folder::Folder(target.clone()),
        &staging,
        password,
    )?;
    // Keep a missing or damaged optional icon from blocking recovery of project files.
    let _ = project_icon::restore(
        &project,
        &folder::Folder(target.clone()),
        &staging,
        endpoint_password,
    );
    state::ProjectState::restore_baseline(&staging, &marker, &db, &versions)?;

    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    check_location(&tx, &app_data, &project, &target)?;
    require_absent(&target)?;
    let attempt = now();
    tx.execute(
        "UPDATE projects SET last_attempt=?2 WHERE id=?1",
        params![id, attempt],
    )?;
    let log = serde_json::to_string(&report)?;
    fs::rename(&staging.0, &target).context("无法将下载完成的项目放回原目录")?;
    tx.commit()
        .context("文件已恢复到原目录，但未能保存恢复时间")?;
    history::record(&mut db, id, attempt, Some(&log), None)
        .context("文件已恢复到原目录，但未能保存恢复日志")?;
    Ok(report)
}

fn migrate(store: &SyncStore, id: &str, parent: &str) -> Result<String> {
    let _guard = store.claim(id)?;
    let mut db = store.connect()?;
    let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut project = SyncStore::get(&tx, id)?;
    let (source, marker) = verified_local(&project)?;
    if folder::is_link(&fs::symlink_metadata(&project.local_path)?) {
        bail!("项目路径是链接，请先改用实际目录，再执行迁移");
    }
    let destination_parent = engine::local_path(parent)?;
    let name = source.0.file_name().context("无法移动磁盘根目录")?;
    let destination = destination_parent.0.join(name);
    let new_path = Path::new(parent)
        .join(name)
        .into_os_string()
        .into_string()
        .map_err(|_| anyhow!("目标目录名需要使用 UTF-8"))?;
    if overlaps(&source.0, &destination) {
        bail!("请选择原目录之外的目标位置");
    }
    match fs::symlink_metadata(&destination) {
        Ok(_) => bail!("目标位置已有同名文件或目录，请选择其他位置"),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
        Err(error) => return Err(error).context("无法检查目标目录"),
    }
    let app_data = app_data(store)?;
    check_location(&tx, &app_data, &project, &source.0)?;
    check_location(&tx, &app_data, &project, &destination)?;
    marker.ensure(&source)?;
    fs::rename(&source.0, &destination).with_context(|| {
        format!(
            "无法移动至 {}。跨磁盘迁移请先移动整个目录，再使用「恢复本地项目」",
            destination.display()
        )
    })?;
    if let Err(error) = update_location(&tx, &mut project, new_path.clone(), &marker)
        .and_then(|_| tx.commit().map_err(Into::into))
    {
        if fs::symlink_metadata(&source.0)
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        {
            let _ = fs::rename(&destination, &source.0);
        }
        return Err(error).with_context(|| {
            format!("未能保存新路径。如目录已在 {new_path}，请使用「恢复本地项目」")
        });
    }
    store.clear_file_check(id);
    Ok(new_path)
}

#[tauri::command]
pub async fn restore_sync_local_project(
    app: AppHandle,
    local_path: String,
    expected_project_id: Option<String>,
) -> Result<String, String> {
    background(move || {
        let id = restore(
            &app.state::<SyncStore>(),
            local_path.trim(),
            expected_project_id.as_deref(),
        )?;
        crate::config_backup::changed(&app);
        notify(&app);
        Ok(id)
    })
    .await
}

#[tauri::command]
pub async fn redownload_sync_local_project(app: AppHandle, id: String) -> Result<Report, String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let guard = store.claim(&id)?;
        notify(&app);
        let result = rebuild_local(&store, &id, endpoint_password);
        if let Ok(report) = &result {
            store.update_file_check(&id, |check| check.synced(Some(report), now()));
            crate::config_backup::changed(&app);
        }
        drop(guard);
        notify(&app);
        result
    })
    .await
}

#[tauri::command]
pub async fn migrate_sync_local_project(
    app: AppHandle,
    id: String,
    parent: String,
) -> Result<String, String> {
    background(move || {
        let path = migrate(&app.state::<SyncStore>(), &id, parent.trim())?;
        crate::config_backup::changed(&app);
        notify(&app);
        Ok(path)
    })
    .await
}

#[tauri::command]
pub async fn read_sync_ignore(app: AppHandle, id: String) -> Result<Option<String>, String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let project = SyncStore::get(&store.connect()?, &id)?;
        rules::read(&verified_local(&project)?.0)
    })
    .await
}

#[tauri::command]
pub async fn save_sync_ignore(
    app: AppHandle,
    id: String,
    original: Option<String>,
    contents: String,
) -> Result<(), String> {
    background(move || {
        let store = app.state::<SyncStore>();
        let guard = store.claim(&id)?;
        let project = SyncStore::get(&store.connect()?, &id)?;
        rules::save(&verified_local(&project)?.0, original.as_deref(), &contents)?;
        store.clear_file_check(&id);
        drop(guard);
        notify(&app);
        Ok(())
    })
    .await
}

#[cfg(test)]
#[test]
fn moves_then_restores_project_without_losing_registry_or_local_state() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let registry = temp.path().join("registry");
    let source = temp.path().join("source");
    let destination = temp.path().join("destination");
    let moved_again = temp.path().join("manual");
    for path in [&registry, &source, &destination] {
        fs::create_dir(path)?;
    }
    let store = SyncStore::new(&registry)?;
    let db = store.connect()?;
    let id = Uuid::new_v4().to_string();
    let marker = LocalMarker {
        local_id: Uuid::new_v4(),
        remote_id: Uuid::new_v4(),
    };
    let project = Project {
        id: id.clone(),
        name: "project".into(),
        local_path: source.to_str().unwrap().into(),
        endpoints: vec![],
        remote_id: Some(marker.remote_id),
        local_id: Some(marker.local_id),
        interval_minutes: 0,
        auto_refresh_mode: RefreshMode::Light,
        tags: vec!["工作".into()],
        icon: Default::default(),
        icon_color: None,
    };
    let folder = engine::local_path(&project.local_path)?;
    marker.ensure(&folder)?;
    fs::write(source.join("document.txt"), "keep me")?;
    let state = state::ProjectState::open(&folder, &marker, &db, &id)?;
    state.record(
        "document.txt",
        &engine::Version {
            hash: "saved hash".into(),
            tag: None,
        },
    )?;
    drop(state);
    db.execute("INSERT INTO projects (id, config, updated, pinned, last_attempt) VALUES(?1, ?2, 1, 1, 123)", params![id, serde_json::to_string(&project)?])?;
    fs::create_dir(destination.join("source"))?;
    assert!(migrate(&store, &id, destination.to_str().unwrap()).is_err());
    assert!(source.join("document.txt").exists());
    fs::remove_dir(destination.join("source"))?;

    let moved = PathBuf::from(migrate(&store, &id, destination.to_str().unwrap())?);
    assert!(!source.exists());
    assert_eq!(fs::read_to_string(moved.join("document.txt"))?, "keep me");
    fs::rename(&moved, &moved_again)?;
    assert!(restore(&store, moved_again.to_str().unwrap(), Some("other")).is_err());
    assert_eq!(
        restore(&store, moved_again.to_str().unwrap(), Some(&id))?,
        id
    );
    let saved = SyncStore::get(&db, &id)?;
    assert_eq!(saved.tags, vec!["工作"]);
    assert_eq!(saved.local_path, moved_again.to_str().unwrap());
    let (pinned, attempt): (bool, u64) = db.query_row(
        "SELECT pinned, last_attempt FROM projects WHERE id=?1",
        [&id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    assert_eq!((pinned, attempt), (true, 123));
    let state =
        state::ProjectState::open(&engine::local_path(&saved.local_path)?, &marker, &db, &id)?;
    assert_eq!(state.baseline()?["document.txt"].hash, "saved hash");
    Ok(())
}

#[cfg(test)]
#[test]
fn recreates_missing_directory_from_remote_without_overwriting_local_or_remote_files() -> Result<()>
{
    let temp = tempfile::tempdir()?;
    let registry = temp.path().join("registry");
    let source = temp.path().join("original");
    let remote = temp.path().join("remote");
    fs::create_dir(&registry)?;
    fs::create_dir(&remote)?;
    let store = SyncStore::new(&registry)?;
    let db = store.connect()?;
    let id = Uuid::new_v4().to_string();
    let mut project = Project {
        id: id.clone(),
        name: "project".into(),
        local_path: source.to_str().unwrap().into(),
        endpoints: vec![Endpoint {
            id: "remote".into(),
            name: "local".into(),
            kind: RemoteKind::Local,
            address: remote.to_str().unwrap().into(),
            username: None,
        }],
        remote_id: None,
        local_id: Some(Uuid::new_v4()),
        interval_minutes: 0,
        auto_refresh_mode: RefreshMode::Light,
        tags: vec![],
        icon: Default::default(),
        icon_color: None,
    };
    project.remote_id = Some(engine::verify_endpoints(
        &folder::Folder(source.clone()),
        None,
        project
            .endpoints
            .iter()
            .map(|endpoint| (endpoint, Ok(None))),
        false,
    )?);
    db.execute(
        "INSERT INTO projects (id, config, updated) VALUES(?1, ?2, 1)",
        params![id, serde_json::to_string(&project)?],
    )?;
    assert!(verified_local(&project)
        .err()
        .is_some_and(|error| error.is::<LocalDirectoryMissing>()));
    fs::write(remote.join(".ggsignore"), "*.tmp\n")?;
    fs::write(remote.join("ignored.tmp"), "ignored")?;
    fs::write(remote.join("kept.txt"), "remote source")?;
    assert!(rebuild_local(&store, &id, |_| bail!("暂时无法连接")).is_err());
    assert!(!source.exists());
    let report = rebuild_local(&store, &id, |_| Ok(None))?;
    assert_eq!(report.downloaded, 2);
    assert_eq!(
        fs::read_to_string(source.join("kept.txt"))?,
        "remote source"
    );
    assert!(!source.join("ignored.tmp").exists());
    assert_eq!(
        fs::read_to_string(remote.join("kept.txt"))?,
        "remote source"
    );
    assert!(!remote.join(".gogosync/HEAD").exists());
    let (folder, marker) = verified_local(&project)?;
    let state = state::ProjectState::open(&folder, &marker, &db, &id)?;
    assert!(state.baseline()?.contains_key("kept.txt"));
    fs::write(source.join("kept.txt"), "new local contents")?;
    assert!(rebuild_local(&store, &id, |_| Ok(None)).is_err());
    assert_eq!(
        fs::read_to_string(source.join("kept.txt"))?,
        "new local contents"
    );
    Ok(())
}
