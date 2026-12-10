use base64::{engine::general_purpose::STANDARD, Engine as _};
use std::io::Read;
use std::time::UNIX_EPOCH;

use super::{background_read, engine, folder, verified_local, SyncStore};
use anyhow::{bail, Context, Result};
use serde::Serialize;
use std::fs;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};

const TEXT_LIMIT: usize = 256 * 1024;
const IMAGE_LIMIT: usize = 16 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseEntry {
    pub(super) name: String,
    pub(super) directory: bool,
    size: Option<u64>,
    modified: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) git_status: Option<&'static str>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Preview {
    Text { content: String, truncated: bool },
    Image { mime: &'static str, data: String },
    Unavailable { message: &'static str },
}

pub(crate) fn is_protected_name(name: &str) -> bool {
    let trimmed = name.trim_end_matches([' ', '.']);
    trimmed.eq_ignore_ascii_case(".git") || engine::is_internal(trimmed)
}

pub(crate) fn visible_name(name: &str) -> bool {
    !is_protected_name(name) && engine::validate_segment(name).is_ok()
}

pub(super) fn resolve(root: &folder::Folder, segments: &[String]) -> Result<PathBuf> {
    if segments.iter().any(|name| !visible_name(name)) {
        bail!("无法访问此项目路径");
    }
    let path = if segments.is_empty() {
        root.0.clone()
    } else {
        root.path(&segments.join("/"))?
    };
    let resolved = fs::canonicalize(&path).context("路径已移动或无法访问")?;
    if !resolved.starts_with(&root.0) || folder::is_link(&fs::symlink_metadata(&path)?) {
        bail!("路径位于项目之外，或包含链接");
    }
    Ok(resolved)
}

pub(super) fn list(root: &folder::Folder, segments: &[String]) -> Result<Vec<BrowseEntry>> {
    let directory = resolve(root, segments)?;
    let mut entries = Vec::new();
    for entry in fs::read_dir(directory).context("无法读取目录")? {
        let entry = entry?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if !visible_name(&name) {
            continue;
        }
        let metadata = match fs::symlink_metadata(entry.path()) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(error).with_context(|| format!("无法读取 {name} 的属性")),
        };
        if folder::is_link(&metadata) || !(metadata.is_dir() || metadata.is_file()) {
            continue;
        }
        entries.push(BrowseEntry {
            name,
            directory: metadata.is_dir(),
            size: metadata.is_file().then(|| metadata.len()),
            modified: metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|time| time.as_secs()),
            git_status: None,
        });
    }
    Ok(entries)
}

fn image_mime(extension: &str) -> Option<&'static str> {
    Some(match extension {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        _ => return None,
    })
}

pub(super) fn preview(root: &folder::Folder, segments: &[String]) -> Result<Preview> {
    let path = resolve(root, segments)?;
    if !fs::metadata(&path)?.is_file() {
        bail!("请选择普通文件");
    }
    let extension = Path::new(&path)
        .extension()
        .and_then(|part| part.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let mime = image_mime(&extension);
    let limit = if mime.is_some() {
        IMAGE_LIMIT
    } else {
        TEXT_LIMIT
    };
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)?;
    let truncated = bytes.len() > limit;
    if let Some(mime) = mime {
        return Ok(if truncated {
            Preview::Unavailable {
                message: "图片超过 16 MiB，可在系统文件管理器中查看。",
            }
        } else {
            Preview::Image {
                mime,
                data: STANDARD.encode(bytes),
            }
        });
    }
    bytes.truncate(limit);
    let content = if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
        let decode = if bytes[0] == 0xff {
            u16::from_le_bytes
        } else {
            u16::from_be_bytes
        };
        String::from_utf16_lossy(
            &bytes[2..]
                .chunks_exact(2)
                .map(|pair| decode([pair[0], pair[1]]))
                .collect::<Vec<_>>(),
        )
    } else {
        let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
        match std::str::from_utf8(bytes) {
            Ok(text) => text.to_owned(),
            Err(error) if truncated && error.error_len().is_none() => {
                String::from_utf8_lossy(&bytes[..error.valid_up_to()]).into_owned()
            }
            Err(_) => {
                return Ok(Preview::Unavailable {
                    message: "此文件类型或文本编码暂不支持预览。",
                })
            }
        }
    };
    if content.chars().any(|character| {
        character.is_control() && !matches!(character, '\n' | '\r' | '\t' | '\u{000c}')
    }) {
        return Ok(Preview::Unavailable {
            message: "此文件类型暂不支持预览。",
        });
    }
    Ok(Preview::Text { content, truncated })
}

#[tauri::command]
pub async fn list_sync_project_files(
    app: AppHandle,
    id: String,
    path: Vec<String>,
) -> Result<Vec<BrowseEntry>, String> {
    background_read(move || {
        let store = app.state::<SyncStore>();
        let project = SyncStore::get(&store.connect()?, &id)?;
        list(&verified_local(&project)?.0, &path)
    })
    .await
}

#[tauri::command]
pub async fn open_sync_project_directory(
    app: AppHandle,
    id: String,
    path: Vec<String>,
) -> Result<(), String> {
    background_read(move || {
        let store = app.state::<SyncStore>();
        let project = SyncStore::get(&store.connect()?, &id)?;
        let (root, _) = verified_local(&project)?;
        if !resolve(&root, &path)?.is_dir() {
            bail!("请选择文件夹");
        }
        // Keep the configured path spelling for Explorer, which expects a normal filesystem path.
        let directory = Path::new(&project.local_path).join(path.iter().collect::<PathBuf>());
        super::open_directory(&directory).context("无法在系统文件管理器中打开目录")
    })
    .await
}

#[tauri::command]
pub async fn reveal_sync_project_file(
    app: AppHandle,
    id: String,
    path: Vec<String>,
) -> Result<(), String> {
    background_read(move || {
        let store = app.state::<SyncStore>();
        let project = SyncStore::get(&store.connect()?, &id)?;
        let file = resolve(&verified_local(&project)?.0, &path)?;
        if !file.is_file() {
            bail!("请选择普通文件");
        }
        tauri_plugin_opener::reveal_item_in_dir(file).context("无法在系统文件管理器中显示文件")
    })
    .await
}

#[tauri::command]
pub async fn preview_sync_project_file(
    app: AppHandle,
    id: String,
    path: Vec<String>,
) -> Result<Preview, String> {
    background_read(move || {
        let store = app.state::<SyncStore>();
        let project = SyncStore::get(&store.connect()?, &id)?;
        preview(&verified_local(&project)?.0, &path)
    })
    .await
}

#[cfg(test)]
#[test]
fn lists_and_previews_only_project_files() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("project");
    fs::create_dir(&root)?;
    fs::create_dir(root.join(".gogosync"))?;
    fs::create_dir(root.join("notes"))?;
    fs::write(root.join(".gogosync/private.txt"), "private")?;
    fs::write(root.join(".gogosync-tmp-test"), "ignore")?;
    fs::write(root.join("notes/demo.txt"), "你好 <b>plain text</b>")?;
    fs::write(root.join("notes/windows.txt"), [0xfe, 0xff, 0x4f, 0x60])?;
    fs::write(root.join("notes/large.txt"), vec![b'a'; TEXT_LIMIT + 12])?;
    fs::write(root.join("notes/image.gif"), b"GIF89a")?;
    let folder = engine::local_path(root.to_str().unwrap())?;
    assert_eq!(
        list(&folder, &[])?
            .iter()
            .map(|item| item.name.as_str())
            .collect::<Vec<_>>(),
        ["notes"]
    );
    assert!(list(&folder, &["..".into()]).is_err());
    assert!(preview(&folder, &[".gogosync".into(), "private.txt".into()]).is_err());
    let read = |name: &str| preview(&folder, &["notes".into(), name.into()]);
    assert!(
        matches!(read("demo.txt")?, Preview::Text { content, truncated: false } if content == "你好 <b>plain text</b>")
    );
    assert!(
        matches!(read("windows.txt")?, Preview::Text { content, truncated: false } if content == "你")
    );
    assert!(
        matches!(read("large.txt")?, Preview::Text { content, truncated: true } if content.len() == TEXT_LIMIT)
    );
    assert!(matches!(
        read("image.gif")?,
        Preview::Image {
            mime: "image/gif",
            ..
        }
    ));
    Ok(())
}
