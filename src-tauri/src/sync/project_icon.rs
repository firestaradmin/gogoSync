use super::*;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use sha2::{Digest, Sha256};
use std::io::{Cursor, Read, Write};

const MAX_BYTES: usize = 512 * 1024;

pub(super) fn normalize_color(color: &str) -> Result<String> {
    if color.len() != 7
        || !color.starts_with('#')
        || !color.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit)
    {
        bail!("图标颜色需要使用 #RRGGBB 格式");
    }
    Ok(color.to_ascii_lowercase())
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "lowercase")]
pub(super) enum ProjectIcon {
    #[default]
    Default,
    Remix(String),
    Image(String),
}

impl ProjectIcon {
    pub fn is_default(&self) -> bool {
        matches!(self, Self::Default)
    }

    fn path(&self) -> Result<Option<String>> {
        match self {
            Self::Image(hash)
                if hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()) =>
            {
                Ok(Some(format!(".gogosync/project-icon-{hash}.png")))
            }
            Self::Image(_) => bail!("项目图标标识无效"),
            _ => Ok(None),
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "lowercase")]
pub(super) enum IconInput {
    Default,
    Remix(String),
    Image(String),
}

impl IconInput {
    pub fn prepare(self) -> Result<(ProjectIcon, Option<Vec<u8>>)> {
        let icon = match self {
            Self::Default => ProjectIcon::Default,
            Self::Remix(name) => {
                if !name.starts_with("ri-")
                    || name.len() > 100
                    || !name
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                {
                    bail!("Remix Icon 名称无效");
                }
                ProjectIcon::Remix(name)
            }
            Self::Image(encoded) => {
                if encoded.len() > MAX_BYTES.div_ceil(3) * 4 {
                    bail!("项目图标超过大小限制");
                }
                let bytes = STANDARD.decode(encoded).context("项目图标编码无效")?;
                let hash = validate(&bytes)?;
                return Ok((ProjectIcon::Image(hash), Some(bytes)));
            }
        };
        Ok((icon, None))
    }
}

fn validate(bytes: &[u8]) -> Result<String> {
    if bytes.len() > MAX_BYTES {
        bail!("项目图标超过大小限制");
    }
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_limits(png::Limits {
        bytes: 2 * 1024 * 1024,
    });
    let info = decoder
        .read_header_info()
        .context("项目图标必须是有效 PNG")?;
    if info.width == 0
        || info.height == 0
        || info.width > 256
        || info.height > 256
        || info.animation_control.is_some()
    {
        bail!("项目图标必须是最大 256 × 256 的静态 PNG");
    }
    let mut reader = decoder.read_info()?;
    let mut decoded = vec![0; reader.output_buffer_size().context("项目图标尺寸无效")?];
    reader
        .next_frame(&mut decoded)
        .context("项目图标数据无效")?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

fn read(reader: Box<dyn Read>, expected_hash: &str) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    if validate(&bytes)? != expected_hash {
        bail!("项目图标校验失败");
    }
    Ok(bytes)
}

fn stage(bytes: &[u8]) -> Result<fs::File> {
    use std::io::Seek;
    let mut file = tempfile::tempfile()?;
    file.write_all(bytes)?;
    file.rewind()?;
    Ok(file)
}

pub(super) fn publish(
    project: &Project,
    local: &folder::Folder,
    bytes: &[u8],
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
) -> Result<()> {
    let path = project.icon.path()?.context("缺少项目图片标识")?;
    let ProjectIcon::Image(hash) = &project.icon else {
        unreachable!()
    };
    let (remote, _, _) = engine::select(project, local, None, password)?;
    if let Some((reader, _)) = remote.read(&path)? {
        read(reader, hash)?;
    } else if let Err(error) = remote.write(&path, stage(bytes)?, None, &mut Default::default()) {
        // The same content may have been uploaded by another device or a retried request.
        let Some((reader, _)) = remote.read(&path)? else {
            return Err(error);
        };
        read(reader, hash)?;
    }
    if let Some(reader) = local.read(&path)? {
        read(reader, hash)?;
    } else {
        local.write(&path, stage(bytes)?, None)?;
    }
    Ok(())
}

pub(super) fn restore(
    project: &Project,
    destination: &folder::Folder,
    local: &folder::Folder,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
) -> Result<()> {
    let Some(path) = project.icon.path()? else {
        return Ok(());
    };
    let ProjectIcon::Image(hash) = &project.icon else {
        unreachable!()
    };
    if local.read(&path)?.is_some() {
        return Ok(());
    }
    let (remote, _, _) = engine::select(project, destination, None, password)?;
    let (reader, _) = remote.read(&path)?.context("远端没有该项目的自定义图标")?;
    local.write(&path, stage(&read(reader, hash)?)?, None)
}

pub(super) fn cleanup_previous(
    db: &Connection,
    previous: &Project,
    project: &Project,
    local: &folder::Folder,
    password: impl Fn(&Endpoint) -> Result<Option<String>>,
) -> Option<String> {
    let ProjectIcon::Image(hash) = &previous.icon else {
        return None;
    };
    if matches!(&project.icon, ProjectIcon::Image(current) if current == hash) {
        return None;
    }
    let path = match previous.icon.path() {
        Ok(Some(path)) => path,
        Ok(None) => return None,
        Err(error) => return Some(format!("{error:#}")),
    };
    let mut errors = Vec::new();
    let clean_local = || -> Result<()> {
        local.remove_file(&path)?;
        if previous.local_path != project.local_path {
            match verified_local(previous) {
                Ok((old, _)) if old.0 != local.0 => old.remove_file(&path)?,
                Ok(_) => (),
                Err(error) if error.is::<LocalDirectoryMissing>() => (),
                Err(error) => return Err(error),
            }
        }
        Ok(())
    };
    if let Err(error) = clean_local() {
        errors.push(format!("本地旧图标：{error:#}"));
    }

    let clean_remote = || -> Result<()> {
        let still_in_use: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM projects WHERE id <> ?1
               AND json_extract(config, '$.remoteId') = ?2
               AND json_extract(config, '$.icon.kind') = 'image'
               AND json_extract(config, '$.icon.value') = ?3)",
            params![
                project.id,
                previous.remote_id.map(|id| id.to_string()),
                hash
            ],
            |row| row.get(0),
        )?;
        if !still_in_use {
            let (remote, _, _) = engine::select(project, local, None, password)?;
            if let Some((reader, tag)) = remote.read(&path)? {
                read(reader, hash)?;
                remote.remove_control_file(&path, tag.as_deref())?;
            }
        }
        Ok(())
    };
    if let Err(error) = clean_remote() {
        errors.push(format!("远端旧图标：{error:#}"));
    }
    (!errors.is_empty()).then(|| errors.join("\n"))
}

#[tauri::command]
pub async fn read_sync_project_icon(
    app: AppHandle,
    id: String,
    hash: String,
) -> Result<Option<String>, String> {
    background_read(move || {
        let store = app.state::<SyncStore>();
        let project = SyncStore::get(&store.connect()?, &id)?;
        let Some(path) = project.icon.path()? else {
            return Ok(None);
        };
        if !matches!(&project.icon, ProjectIcon::Image(current) if current == &hash) {
            return Ok(None);
        }
        let (local, _) = verified_local(&project)?;
        local
            .read(&path)?
            .map(|reader| read(reader, &hash).map(|bytes| STANDARD.encode(bytes)))
            .transpose()
    })
    .await
}

#[cfg(test)]
#[test]
fn publishes_validated_icon_once_and_restores_the_same_image() -> Result<()> {
    let local = tempfile::tempdir()?;
    let remote = tempfile::tempdir()?;
    let local = engine::local_path(local.path().to_str().unwrap())?;
    // Keep the tempdir owner alive while testing both replicas.
    let remote_path = remote.path().to_str().unwrap();
    let endpoint = Endpoint {
        id: "endpoint".into(),
        name: "local".into(),
        kind: RemoteKind::Local,
        address: remote_path.into(),
        username: None,
    };
    let remote_id =
        engine::verify_endpoints(&local, None, std::iter::once((&endpoint, Ok(None))), false)?;
    let mut png = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png, 1, 1);
        encoder.set_color(png::ColorType::Rgba);
        encoder
            .write_header()?
            .write_image_data(&[255, 0, 128, 255])?;
    }
    assert!(IconInput::Image(STANDARD.encode(b"invalid"))
        .prepare()
        .is_err());
    let (icon, image) = IconInput::Image(STANDARD.encode(&png)).prepare()?;
    let path = icon.path()?.unwrap();
    let project = Project {
        id: "project".into(),
        name: "project".into(),
        local_path: local.0.to_string_lossy().into_owned(),
        endpoints: vec![endpoint],
        remote_id: Some(remote_id),
        local_id: None,
        auto_sync_enabled: None,
        interval_minutes: 0,
        tags: vec![],
        icon,
        icon_color: None,
        auto_refresh_mode: RefreshMode::Light,
    };
    for _ in 0..2 {
        publish(&project, &local, image.as_deref().unwrap(), |_| Ok(None))?;
    }
    assert_eq!(fs::read(local.path(&path)?)?, png);
    assert_eq!(fs::read(remote.path().join(&path))?, png);
    local.remove_file(&path)?;
    restore(&project, &local, &local, |_| Ok(None))?;
    assert_eq!(fs::read(local.path(&path)?)?, png);

    let db = Connection::open_in_memory()?;
    db.execute("CREATE TABLE projects (id TEXT, config TEXT)", [])?;
    assert!(cleanup_previous(&db, &project, &project, &local, |_| Ok(None)).is_none());
    assert!(local.path(&path)?.exists());
    let mut replacement = project.clone();
    let mut png = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png, 1, 1);
        encoder.set_color(png::ColorType::Rgba);
        encoder
            .write_header()?
            .write_image_data(&[0, 255, 128, 255])?;
    }
    replacement.icon = ProjectIcon::Image(validate(&png)?);
    let replacement_path = replacement.icon.path()?.unwrap();
    publish(&replacement, &local, &png, |_| Ok(None))?;

    let mut other = project.clone();
    other.id = "other".into();
    db.execute(
        "INSERT INTO projects(id, config) VALUES(?1, ?2)",
        params![other.id, serde_json::to_string(&other)?],
    )?;
    assert!(cleanup_previous(&db, &project, &replacement, &local, |_| Ok(None)).is_none());
    assert!(!local.path(&path)?.exists());
    assert!(remote.path().join(&path).exists());
    db.execute("DELETE FROM projects", [])?;
    assert!(cleanup_previous(&db, &project, &replacement, &local, |_| Ok(None)).is_none());
    assert!(!remote.path().join(&path).exists());
    assert_eq!(fs::read(local.path(&replacement_path)?)?, png);
    assert_eq!(fs::read(remote.path().join(&replacement_path))?, png);
    Ok(())
}
