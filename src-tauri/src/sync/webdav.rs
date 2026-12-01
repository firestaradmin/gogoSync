use anyhow::{bail, Context, Result};
use percent_encoding::percent_decode_str;
use reqwest::blocking::{Body, Client, RequestBuilder, Response};
use reqwest::header::{ETAG, IF_MATCH, IF_NONE_MATCH, LAST_MODIFIED};
use reqwest::{Method, StatusCode, Url};
use serde::Deserialize;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::{Read, Seek};
use std::time::Duration;

use super::engine::{is_internal, validate_segment, FileEntry, Version};

pub struct WebDav {
    base: Url,
    client: Client,
    user: Option<String>,
    password: Option<String>,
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
    pub fn new(address: &str, user: Option<String>, password: Option<String>) -> Result<Self> {
        let base = Self::parse_address(address)?;
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(30 * 60))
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

    fn url(&self, key: &str, directory: bool) -> Result<Url> {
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

    fn request(&self, method: Method, key: &str, directory: bool) -> Result<RequestBuilder> {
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

    pub fn scan(
        &self,
        exclude: impl Fn(&str, bool) -> bool,
    ) -> Result<BTreeMap<String, FileEntry>> {
        let mut pending = vec![String::new()];
        let mut visited = BTreeSet::new();
        let mut files = BTreeMap::new();
        while let Some(parent) = pending.pop() {
            if !visited.insert(parent.clone()) {
                bail!("WebDAV 重复返回目录：{parent}");
            }
            let (directories, entries) = self.list(&parent, false)?;
            pending.extend(directories.into_keys().filter(|path| !exclude(path, true)));
            files.extend(
                entries
                    .into_iter()
                    .filter(|(path, _)| !exclude(path, false)),
            );
        }
        Ok(files)
    }

    pub fn control_files(&self, directory: &str) -> Result<BTreeMap<String, FileEntry>> {
        let (_, entries) = self.list(directory, true)?;
        Ok(entries
            .into_iter()
            .map(|(path, file)| {
                let name = path.rsplit('/').next().unwrap_or(&path).to_owned();
                (name, file)
            })
            .collect())
    }

    pub fn trash_batches(&self, control: &str, trash: &str) -> Result<BTreeMap<String, FileEntry>> {
        let (directories, _) = self.list(control, true)?;
        if !directories.contains_key(trash) {
            return Ok(BTreeMap::new());
        }
        let (batches, _) = self.list(trash, true)?;
        Ok(batches
            .into_iter()
            .filter_map(|(path, file)| {
                path.strip_prefix(trash)?
                    .strip_prefix('/')
                    .map(|name| (name.to_owned(), file))
            })
            .collect())
    }

    fn list(
        &self,
        parent: &str,
        include_internal: bool,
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
            if !include_internal && is_internal(name) {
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

    pub fn purge_control_directory(&self, key: &str) -> Result<()> {
        let response = self
            .request(Method::DELETE, key, true)?
            .timeout(Duration::from_secs(30))
            .send()?;
        if matches!(
            response.status(),
            StatusCode::OK | StatusCode::NO_CONTENT | StatusCode::NOT_FOUND
        ) {
            return Ok(());
        }
        Err(status_error("DELETE", key, &response))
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

    pub fn marker(&self, key: &str) -> Result<Option<Box<dyn Read>>> {
        let response = self
            .request(Method::GET, key, false)?
            .timeout(Duration::from_secs(8))
            .send()
            .context("WebDAV 项目标识读取失败")?;
        match response.status() {
            StatusCode::OK => Ok(Some(Box::new(response))),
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

    pub fn try_lock(&self, key: &str) -> Result<()> {
        let response = self
            .request(Method::from_bytes(b"MKCOL")?, key, true)?
            .timeout(Duration::from_secs(15))
            .send()?;
        if response.status() == StatusCode::CREATED {
            return Ok(());
        }
        bail!(
            "无法取得 NAS 同步锁，可能已有设备正在同步（HTTP {}）",
            response.status().as_u16()
        );
    }

    pub fn unlock(&self, key: &str) -> Result<()> {
        let response = self
            .request(Method::DELETE, key, true)?
            .timeout(Duration::from_secs(15))
            .send()?;
        if response.status().is_success() {
            return Ok(());
        }
        Err(status_error("DELETE", key, &response))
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
        expected: Option<&Version>,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        self.ensure_parent_directories(key, folders)?;
        let request = self.request(Method::PUT, key, false)?;
        let request = match expected {
            Some(version) => request.header(
                IF_MATCH,
                version
                    .tag
                    .as_ref()
                    .context("WebDAV 服务未提供强 ETag，无法保护已存在的远端文件")?,
            ),
            None => request.header(IF_NONE_MATCH, "*"),
        };
        file.rewind()?;
        let length = file.metadata()?.len();
        let response = request
            .body(Body::sized(file, length))
            .send()
            .context("WebDAV 文件上传失败")?;
        if !response.status().is_success() || response.status() == StatusCode::MULTI_STATUS {
            return Err(status_error("PUT", key, &response));
        }
        Ok(())
    }

    fn ensure_parent_directories(&self, key: &str, folders: &mut BTreeSet<String>) -> Result<()> {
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

    pub fn move_to_trash(
        &self,
        key: &str,
        target: &str,
        expected: &Version,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        let tag = expected
            .tag
            .as_deref()
            .context("WebDAV 未提供强 ETag，无法安全删除此文件")?;
        self.ensure_parent_directories(target, folders)?;
        let response = self
            .request(Method::from_bytes(b"MOVE")?, key, false)?
            .header("Destination", self.url(target, false)?.as_str())
            .header("Overwrite", "F")
            .header(IF_MATCH, tag)
            .timeout(Duration::from_secs(15))
            .send()?;
        if response.status() != StatusCode::CREATED {
            return Err(status_error("MOVE", key, &response));
        }
        Ok(())
    }

    pub fn replace_index_head(
        &self,
        key: &str,
        file: File,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        let temporary = format!(".gogosync/.gogosync-tmp-{}", uuid::Uuid::new_v4());
        self.write(&temporary, file, None, folders)?;
        let result = (|| {
            let response = self
                .request(Method::from_bytes(b"MOVE")?, &temporary, false)?
                .header("Destination", self.url(key, false)?.as_str())
                .header("Overwrite", "T")
                .timeout(Duration::from_secs(15))
                .send()?;
            if !matches!(
                response.status(),
                StatusCode::CREATED | StatusCode::NO_CONTENT
            ) {
                return Err(status_error("MOVE", key, &response));
            }
            Ok(())
        })();
        if result.is_err() {
            let _ = self
                .request(Method::DELETE, &temporary, false)?
                .timeout(Duration::from_secs(8))
                .send();
        }
        result
    }

    pub fn response_attributes(response: &Response, tag: Option<String>) -> FileEntry {
        FileEntry {
            tag,
            size: response.content_length(),
            remote_modified: response
                .headers()
                .get(LAST_MODIFIED)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned),
            ..FileEntry::default()
        }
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

fn status_error(method: &str, key: &str, response: &Response) -> anyhow::Error {
    anyhow::anyhow!(
        "WebDAV {method} {key} 返回 HTTP {}",
        response.status().as_u16()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    #[test]
    fn scans_namespaced_directories_and_preserves_write_preconditions() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let leaf = "/nas/%E8%B5%84%E6%96%99/plan.txt";
            let index = "/nas/.gogosync/index-old.json";
            let mut received = Vec::new();
            for _ in 0..15 {
                let (mut connection, _) = listener.accept().unwrap();
                connection
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(&mut connection);
                let mut request = String::new();
                reader.read_line(&mut request).unwrap();
                let mut headers = BTreeMap::new();
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).unwrap();
                    if line.trim().is_empty() {
                        break;
                    }
                    let (name, value) = line.trim().split_once(':').unwrap();
                    headers.insert(name.to_ascii_lowercase(), value.trim().to_owned());
                }
                let length = headers
                    .get("content-length")
                    .map_or(0, |value| value.parse().unwrap());
                let mut body = vec![0; length];
                reader.read_exact(&mut body).unwrap();
                let mut fields = request.split_whitespace();
                let method = fields.next().unwrap();
                let path = fields.next().unwrap();
                let (status, extra, response) = match (method, path) {
                    ("PROPFIND", "/nas/") => (
                        "207 Multi-Status",
                        "",
                        listing(&[("/nas/", true), ("/nas/%E8%B5%84%E6%96%99/", true)]),
                    ),
                    ("PROPFIND", "/nas/%E8%B5%84%E6%96%99/") => (
                        "207 Multi-Status",
                        "",
                        listing(&[("/nas/%E8%B5%84%E6%96%99/", true), (leaf, false)]),
                    ),
                    ("GET", path) if path == leaf => {
                        ("200 OK", "ETag: \"v1\"\r\n", "text".to_owned())
                    }
                    ("PUT", path) if path == leaf => ("412 Precondition Failed", "", String::new()),
                    ("PUT", "/nas/new.txt") => ("201 Created", "", String::new()),
                    ("MKCOL", "/nas/.gogosync/run-lock/") => ("201 Created", "", String::new()),
                    ("DELETE", "/nas/.gogosync/run-lock/") => ("204 No Content", "", String::new()),
                    ("PROPFIND", "/nas/.gogosync/") => (
                        "207 Multi-Status",
                        "",
                        listing(&[
                            ("/nas/.gogosync/", true),
                            (index, false),
                            ("/nas/.gogosync/run-lock/", true),
                            ("/nas/.gogosync/trash/", true),
                        ]),
                    ),
                    ("PROPFIND", "/nas/.gogosync/trash/") => (
                        "207 Multi-Status",
                        "",
                        listing(&[
                            ("/nas/.gogosync/trash/", true),
                            ("/nas/.gogosync/trash/batch/", true),
                        ]),
                    ),
                    ("DELETE", "/nas/.gogosync/trash/batch/") => {
                        ("204 No Content", "", String::new())
                    }
                    ("DELETE", path) if path == index => ("204 No Content", "", String::new()),
                    ("PUT", path) if path.starts_with("/nas/.gogosync/.gogosync-tmp-") => {
                        ("201 Created", "", String::new())
                    }
                    ("MOVE", path) if path.starts_with("/nas/.gogosync/.gogosync-tmp-") => {
                        ("204 No Content", "", String::new())
                    }
                    ("MOVE", path) if path == leaf => ("201 Created", "", String::new()),
                    _ => panic!("Unexpected fixture request {request}"),
                };
                write!(connection, "HTTP/1.1 {status}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{response}", response.len()).unwrap();
                received.push((headers, body));
            }
            received
        });
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()
            .unwrap();
        let dav = WebDav {
            base: format!("http://{address}/nas/").parse().unwrap(),
            client,
            user: None,
            password: None,
        };
        let files = dav.scan(|_, _| false).unwrap();
        assert_eq!(files["资料/plan.txt"].tag.as_deref(), Some("\"v1\""));
        assert_eq!(files["资料/plan.txt"].size, Some(4));
        assert_eq!(
            files["资料/plan.txt"].remote_modified.as_deref(),
            Some("Tue, 01 Dec 2026 00:00:00 GMT")
        );
        let (mut text, etag) = dav.get("资料/plan.txt").unwrap().unwrap();
        assert_eq!(etag.as_deref(), Some("\"v1\""));
        let mut content = String::new();
        text.read_to_string(&mut content).unwrap();
        assert_eq!(content, "text");

        let mut staged = tempfile::tempfile().unwrap();
        staged.write_all(b"new content").unwrap();
        let mut dirs = BTreeSet::from(["资料".to_owned()]);
        let expected = Version {
            hash: String::new(),
            tag: etag,
        };
        let err = dav
            .write(
                "资料/plan.txt",
                staged.try_clone().unwrap(),
                Some(&expected),
                &mut dirs,
            )
            .unwrap_err();
        assert!(err.to_string().contains("412"));
        dav.write("new.txt", staged, None, &mut dirs).unwrap();
        dav.try_lock(".gogosync/run-lock").unwrap();
        dav.unlock(".gogosync/run-lock").unwrap();
        let mut head = tempfile::tempfile().unwrap();
        head.write_all(b"new head").unwrap();
        dirs.insert(".gogosync".into());
        dav.replace_index_head(".gogosync/HEAD", head, &mut dirs)
            .unwrap();
        let control_files = dav.control_files(".gogosync").unwrap();
        assert_eq!(control_files.len(), 1);
        let index = &control_files["index-old.json"];
        dav.remove_file(".gogosync/index-old.json", index.tag.as_deref())
            .unwrap();
        dirs.extend([".gogosync/trash".into(), ".gogosync/trash/batch".into()]);
        dav.move_to_trash(
            "资料/plan.txt",
            ".gogosync/trash/batch/plan.txt",
            &expected,
            &mut dirs,
        )
        .unwrap();
        let batches = dav.trash_batches(".gogosync", ".gogosync/trash").unwrap();
        assert_eq!(batches.len(), 1);
        assert_eq!(
            batches["batch"].remote_modified.as_deref(),
            Some("Tue, 01 Dec 2026 00:00:00 GMT")
        );
        dav.purge_control_directory(".gogosync/trash/batch")
            .unwrap();
        let requests = server.join().unwrap();
        assert_eq!(requests[0].0["depth"], "1");
        assert_eq!(requests[3].0["if-match"], "\"v1\"");
        assert_eq!(requests[4].0["if-none-match"], "*");
        assert_eq!(requests[4].1, b"new content");
        assert_eq!(requests[7].0["if-none-match"], "*");
        assert_eq!(requests[7].1, b"new head");
        assert_eq!(
            requests[8].0["destination"],
            format!("http://{address}/nas/.gogosync/HEAD")
        );
        assert_eq!(requests[8].0["overwrite"], "T");
        assert_eq!(requests[9].0["depth"], "1");
        assert_eq!(requests[10].0["if-match"], "\"v1\"");
        assert_eq!(requests[11].0["if-match"], "\"v1\"");
        assert_eq!(requests[11].0["overwrite"], "F");
    }

    fn listing(entries: &[(&str, bool)]) -> String {
        let mut xml = r#"<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">"#.to_owned();
        for (path, is_dir) in entries {
            let kind = if *is_dir { "<D:collection/>" } else { "" };
            xml.push_str(&format!("<D:response><D:href>{path}</D:href><D:propstat><D:prop><D:resourcetype>{kind}</D:resourcetype><D:getetag>&quot;v1&quot;</D:getetag><D:getcontentlength>4</D:getcontentlength><D:getlastmodified>Tue, 01 Dec 2026 00:00:00 GMT</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>"));
        }
        xml.push_str("</D:multistatus>");
        xml
    }
}
