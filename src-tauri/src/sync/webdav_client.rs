use anyhow::{bail, Context, Result};
use percent_encoding::percent_decode_str;
use reqwest::blocking::{Body, Client, RequestBuilder, Response};
use reqwest::header::{ETAG, IF_MATCH, IF_NONE_MATCH};
use reqwest::{Method, StatusCode, Url};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{Read, Seek};
use std::time::Duration;

#[derive(Default)]
pub(crate) struct FileEntry {
    pub tag: Option<String>,
    pub size: Option<u64>,
    pub remote_modified: Option<String>,
}

pub struct WebDav {
    pub(crate) base: Url,
    pub(crate) client: Client,
    pub(crate) user: Option<String>,
    pub(crate) password: Option<String>,
}

const PROPS: &str = r#"<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getetag/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>"#;

#[derive(Deserialize)]
struct MultiStatus {
    #[serde(rename = "response", default)]
    entries: Vec<DavEntry>,
}

#[derive(Deserialize)]
struct DavEntry {
    href: String,
    #[serde(default)]
    propstat: Vec<PropStat>,
}

#[derive(Deserialize)]
struct PropStat {
    status: String,
    prop: Prop,
}

#[derive(Deserialize)]
struct Prop {
    resourcetype: Option<ResourceType>,
    getetag: Option<String>,
    getcontentlength: Option<String>,
    getlastmodified: Option<String>,
}

#[derive(Deserialize)]
struct ResourceType {
    collection: Option<()>,
}

impl WebDav {
    pub(crate) fn with_timeout(
        address: &str,
        user: Option<String>,
        password: Option<String>,
        timeout: Duration,
    ) -> Result<Self> {
        let base = Self::parse_address(address)?;
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(timeout)
            .build()?;
        Ok(Self {
            base,
            client,
            user,
            password,
        })
    }

    pub fn parse_address(address: &str) -> Result<Url> {
        let mut base = Url::parse(address).context("WebDAV URL 无效")?;
        if base.scheme() != "https"
            || base.host().is_none()
            || !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
        {
            bail!("请输入 WebDAV HTTPS 目录地址，凭据填写在单独的字段中");
        }
        if !base.path().ends_with('/') {
            base.path_segments_mut()
                .map_err(|_| anyhow::anyhow!("WebDAV 路径无效"))?
                .push("");
        }
        Ok(base)
    }

    pub(crate) fn url(&self, key: &str, directory: bool) -> Result<Url> {
        let mut url = self.base.clone();
        if key.is_empty() {
            return Ok(url);
        }
        let mut path = url
            .path_segments_mut()
            .map_err(|_| anyhow::anyhow!("WebDAV 路径无效"))?;
        path.pop_if_empty();
        for segment in key.split('/') {
            validate_segment(segment)?;
            path.push(segment);
        }
        if directory {
            path.push("");
        }
        drop(path);
        Ok(url)
    }

    pub(crate) fn request(
        &self,
        method: Method,
        key: &str,
        directory: bool,
    ) -> Result<RequestBuilder> {
        let request = self.client.request(method, self.url(key, directory)?);
        Ok(match &self.user {
            Some(user) => request.basic_auth(user, self.password.as_ref()),
            None => request,
        })
    }

    fn properties(&self, key: &str, depth: &'static str) -> Result<Vec<DavEntry>> {
        let response = self
            .request(Method::from_bytes(b"PROPFIND")?, key, true)?
            .header("Depth", depth)
            .header("Content-Type", "application/xml; charset=utf-8")
            .timeout(Duration::from_secs(15))
            .body(PROPS)
            .send()
            .context("WebDAV 目录读取失败")?;
        if response.status() != StatusCode::MULTI_STATUS {
            return Err(status_error("PROPFIND", key, &response));
        }
        let mut bytes = Vec::new();
        response
            .take(32 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > 32 * 1024 * 1024 {
            bail!("WebDAV 目录响应超出大小限制");
        }
        let body = std::str::from_utf8(&bytes)?;
        Ok(quick_xml::de::from_str::<MultiStatus>(body)
            .context("WebDAV 返回了无效的目录列表")?
            .entries)
    }

    pub fn check_root(&self) -> Result<()> {
        let entries = self.properties("", "0")?;
        for entry in entries {
            if !self.relative(&entry.href)?.is_empty() {
                continue;
            }
            if entry.propstat.into_iter().any(|p| {
                p.status.split_whitespace().nth(1) == Some("200")
                    && p.prop
                        .resourcetype
                        .is_some_and(|kind| kind.collection.is_some())
            }) {
                return Ok(());
            }
        }
        bail!("WebDAV URL 需要指向可访问的目录");
    }

    fn relative(&self, href: &str) -> Result<String> {
        let target = self
            .base
            .join(href)
            .context("WebDAV 返回了无效的目录路径")?;
        if target.origin() != self.base.origin()
            || target.query().is_some()
            || target.fragment().is_some()
        {
            bail!("WebDAV 返回的路径超出目标目录");
        }
        let base = self.base.path().trim_end_matches('/');
        let path = target.path().trim_end_matches('/');
        if path == base {
            return Ok(String::new());
        }
        let relative = path
            .strip_prefix(base)
            .and_then(|p| p.strip_prefix('/'))
            .context("WebDAV 返回的路径超出目标目录")?;
        let segments = relative
            .split('/')
            .map(|part| {
                let decoded = percent_decode_str(part).decode_utf8()?;
                validate_segment(&decoded)?;
                Ok(decoded)
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(segments.join("/"))
    }

    pub(crate) fn list(
        &self,
        parent: &str,
        include: impl Fn(&str) -> bool,
    ) -> Result<(BTreeMap<String, FileEntry>, BTreeMap<String, FileEntry>)> {
        let mut directories = BTreeMap::new();
        let mut files = BTreeMap::new();
        let mut seen_parent = false;
        for entry in self.properties(parent, "1")? {
            let key = self.relative(&entry.href)?;
            let mut props = entry
                .propstat
                .into_iter()
                .filter(|prop| prop.status.split_whitespace().nth(1) == Some("200"));
            let mut directory = None;
            let mut file = FileEntry::default();
            for prop in &mut props {
                if let Some(kind) = prop.prop.resourcetype {
                    directory = Some(kind.collection.is_some());
                }
                if let Some(etag) = prop.prop.getetag {
                    file.tag = strong_tag(&etag);
                }
                if let Some(size) = prop.prop.getcontentlength {
                    file.size = size.trim().parse().ok();
                }
                if let Some(modified) = prop.prop.getlastmodified {
                    file.remote_modified = Some(modified);
                }
            }
            if key == parent {
                seen_parent = directory == Some(true);
                continue;
            }
            let (actual_parent, name) = key.rsplit_once('/').unwrap_or(("", key.as_str()));
            if actual_parent != parent {
                bail!("WebDAV 返回了超出请求深度的路径：{key}");
            }
            if !include(name) {
                continue;
            }
            match directory {
                Some(true) => {
                    if files.contains_key(&key) || directories.insert(key, file).is_some() {
                        bail!("WebDAV 返回了重复目录");
                    }
                }
                Some(false) => {
                    if directories.contains_key(&key) || files.insert(key, file).is_some() {
                        bail!("WebDAV 返回了重复文件");
                    }
                }
                None => bail!("WebDAV 未返回文件类型：{key}"),
            }
        }
        if !seen_parent {
            bail!("WebDAV 未确认同步目录：{parent}");
        }
        Ok((directories, files))
    }

    pub fn get(&self, key: &str) -> Result<Option<(Response, Option<String>)>> {
        let response = self
            .request(Method::GET, key, false)?
            .send()
            .context("WebDAV 文件读取失败")?;
        match response.status() {
            StatusCode::OK => {
                let tag = response
                    .headers()
                    .get(ETAG)
                    .and_then(|value| value.to_str().ok())
                    .and_then(strong_tag);
                Ok(Some((response, tag)))
            }
            StatusCode::NOT_FOUND => Ok(None),
            _ => Err(status_error("GET", key, &response)),
        }
    }

    pub fn mkdir(&self, key: &str) -> Result<()> {
        let response = self
            .request(Method::from_bytes(b"MKCOL")?, key, true)?
            .timeout(Duration::from_secs(15))
            .send()?;
        if response.status() == StatusCode::CREATED {
            return Ok(());
        }
        if response.status() == StatusCode::METHOD_NOT_ALLOWED {
            let exists = self.properties(key, "0")?.into_iter().any(|entry| {
                self.relative(&entry.href).is_ok_and(|path| path == key)
                    && entry.propstat.into_iter().any(|p| {
                        p.status.split_whitespace().nth(1) == Some("200")
                            && p.prop
                                .resourcetype
                                .is_some_and(|kind| kind.collection.is_some())
                    })
            });
            if exists {
                return Ok(());
            }
        }
        Err(status_error("MKCOL", key, &response))
    }

    pub fn remove_file(&self, key: &str, tag: Option<&str>) -> Result<()> {
        let request = self
            .request(Method::DELETE, key, false)?
            .timeout(Duration::from_secs(15));
        let request = match tag {
            Some(tag) => request.header(IF_MATCH, tag),
            None => request,
        };
        let response = request.send()?;
        if matches!(
            response.status(),
            StatusCode::OK | StatusCode::NO_CONTENT | StatusCode::NOT_FOUND
        ) {
            return Ok(());
        }
        Err(status_error("DELETE", key, &response))
    }

    pub fn write(
        &self,
        key: &str,
        mut file: File,
        expected: Option<Option<&str>>,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        file.rewind()?;
        let length = file.metadata()?.len();
        self.write_body(key, Body::sized(file, length), expected, folders)
    }

    pub(crate) fn write_body(
        &self,
        key: &str,
        body: Body,
        expected: Option<Option<&str>>,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        self.ensure_parent_directories(key, folders)?;
        let request = self.request(Method::PUT, key, false)?;
        let request = match expected {
            Some(tag) => request.header(
                IF_MATCH,
                tag.context("WebDAV 服务未提供强 ETag，无法保护已存在的远端文件")?,
            ),
            None => request.header(IF_NONE_MATCH, "*"),
        };
        let response = request
            .body(body)
            .send()
            .context("WebDAV 文件上传失败")?;
        if !response.status().is_success() || response.status() == StatusCode::MULTI_STATUS {
            return Err(status_error("PUT", key, &response));
        }
        Ok(())
    }

    pub(crate) fn ensure_parent_directories(
        &self,
        key: &str,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        if let Some((parent, _)) = key.rsplit_once('/') {
            let mut path = String::new();
            for part in parent.split('/') {
                if !path.is_empty() {
                    path.push('/');
                }
                path.push_str(part);
                if !folders.contains(&path) {
                    self.mkdir(&path)?;
                    folders.insert(path.clone());
                }
            }
        }
        Ok(())
    }
}

fn strong_tag(tag: &str) -> Option<String> {
    let tag = tag.trim();
    if tag.len() >= 2 && tag.starts_with('"') && tag.ends_with('"') {
        Some(tag.to_owned())
    } else {
        None
    }
}

#[derive(Debug)]
pub(crate) struct WebDavStatus {
    method: String,
    key: String,
    pub status: StatusCode,
}

impl std::fmt::Display for WebDavStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "WebDAV {} {} 返回 HTTP {}",
            self.method,
            self.key,
            self.status.as_u16()
        )
    }
}

impl std::error::Error for WebDavStatus {}

pub(crate) fn status_error(method: &str, key: &str, response: &Response) -> anyhow::Error {
    WebDavStatus {
        method: method.to_owned(),
        key: key.to_owned(),
        status: response.status(),
    }
    .into()
}

pub fn validate_segment(name: &str) -> Result<()> {
    my_tauri_ui_kit_core::fs_ops::validate_single_segment(name)
        .map(|_| ())
        .map_err(|_| anyhow::anyhow!("文件名无法在 Windows 上安全同步：{name}"))
}
