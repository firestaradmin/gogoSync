use super::*;
use std::io::Write;
use tauri::Manager;

#[derive(Serialize)]
pub(super) struct Item<'a> {
    pub source: &'a Path,
    pub temporary: Option<&'a Path>,
    pub target: &'a Path,
    pub copy: Option<&'a Path>,
    pub source_stamp: &'a Stamp,
    pub copy_stamp: Option<&'a Stamp>,
}

#[derive(Deserialize)]
struct SavedItem {
    source: PathBuf,
    temporary: Option<PathBuf>,
    target: PathBuf,
    copy: Option<PathBuf>,
    source_stamp: Stamp,
    copy_stamp: Option<Stamp>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryPage {
    directory: String,
    entries: Vec<Row>,
    more: bool,
}

pub(super) fn root(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_local_data_dir()
        .map(|dir| dir.join("toolbox-recovery"))
        .map_err(|error| error.to_string())
}

pub(super) fn save(root: &Path, job: &Job, items: &[Item<'_>]) -> io::Result<PathBuf> {
    fs::create_dir_all(root)?;
    let path = root.join(format!("{}-{}.json", job.id, uuid::Uuid::new_v4()));
    let mut file = tempfile::NamedTempFile::new_in(root)?;
    serde_json::to_writer(&mut file, items).map_err(io::Error::other)?;
    file.flush()?;
    file.as_file().sync_all()?;
    file.persist_noclobber(&path).map_err(|error| error.error)?;
    #[cfg(unix)]
    fs::File::open(root)?.sync_all()?;
    Ok(path)
}

#[tauri::command]
pub async fn file_toolbox_recovery(app: tauri::AppHandle) -> Result<RecoveryPage, String> {
    let root = root(&app)?;
    tauri::async_runtime::spawn_blocking(move || inspect(&root))
        .await
        .map_err(|error| error.to_string())?
        .map_err(|error| error.to_string())
}

pub(super) fn inspect(root: &Path) -> io::Result<RecoveryPage> {
    let mut result = RecoveryPage {
        directory: display_path(root),
        entries: Vec::new(),
        more: false,
    };
    let files = match fs::read_dir(root) {
        Ok(files) => files,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(result),
        Err(error) => return Err(error),
    };
    for file in files {
        let path = file?.path();
        if path.extension().is_none_or(|ext| ext != "json") {
            continue;
        }
        if result.entries.len() >= PAGE_SIZE {
            result.more = true;
            break;
        }
        let items: Vec<SavedItem> =
            serde_json::from_reader(fs::File::open(&path)?).map_err(io::Error::other)?;
        for item in items {
            if result.entries.len() == PAGE_SIZE {
                result.more = true;
                break;
            }
            let locations = [
                Some((&item.source, &item.source_stamp)),
                item.temporary
                    .as_ref()
                    .map(|path| (path, &item.source_stamp)),
                Some((
                    &item.target,
                    item.copy_stamp.as_ref().unwrap_or(&item.source_stamp),
                )),
                item.copy.as_ref().zip(item.copy_stamp.as_ref()),
            ];
            let found = locations
                .into_iter()
                .flatten()
                .filter_map(|(path, stamp)| stamp.verify(path).is_ok().then(|| display_path(path)))
                .collect::<Vec<_>>();
            let message = if found.is_empty() {
                format!("未能确认文件位置，请查阅 {}", display_path(&path))
            } else {
                format!(
                    "已核对位置：{}。记录：{}",
                    found.join("；"),
                    display_path(&path)
                )
            };
            result.entries.push(
                Row::new(
                    &item.source,
                    Some(&item.target),
                    Some(item.source_stamp.size),
                )
                .with(Status::Failed, message),
            );
        }
    }
    Ok(result)
}
