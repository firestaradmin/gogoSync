use super::engine::{is_internal, FileEntry, Version};
use super::webdav_client::{self as backup_webdav, status_error};
use anyhow::{bail, Context, Result};
use reqwest::blocking::Response;
use reqwest::header::{IF_MATCH, LAST_MODIFIED};
use reqwest::{Method, StatusCode, Url};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::File;
use std::io::Read;
use std::time::Duration;

pub struct WebDav(backup_webdav::WebDav);

impl std::ops::Deref for WebDav {
    type Target = backup_webdav::WebDav;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl WebDav {
    pub fn new(address: &str, user: Option<String>, password: Option<String>) -> Result<Self> {
        Ok(Self(backup_webdav::WebDav::with_timeout(
            address,
            user,
            password,
            Duration::from_secs(30 * 60),
        )?))
    }

    pub fn parse_address(address: &str) -> Result<Url> {
        backup_webdav::WebDav::parse_address(address)
    }

    fn list(
        &self,
        parent: &str,
        include_internal: bool,
    ) -> Result<(BTreeMap<String, FileEntry>, BTreeMap<String, FileEntry>)> {
        let (directories, files) = self
            .0
            .list(parent, |name| include_internal || !is_internal(name))?;
        let convert = |entries: BTreeMap<String, backup_webdav::FileEntry>| {
            entries
                .into_iter()
                .map(|(name, entry)| {
                    (
                        name,
                        FileEntry {
                            tag: entry.tag,
                            size: entry.size,
                            remote_modified: entry.remote_modified,
                            ..FileEntry::default()
                        },
                    )
                })
                .collect()
        };
        Ok((convert(directories), convert(files)))
    }

    pub fn write(
        &self,
        key: &str,
        file: File,
        expected: Option<&Version>,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        self.0.write(
            key,
            file,
            expected.map(|version| version.tag.as_deref()),
            folders,
        )
    }
    pub fn scan(
        &self,
        exclude: impl Fn(&str, bool) -> bool,
        checkpoint: impl Fn() -> Result<()>,
    ) -> Result<BTreeMap<String, FileEntry>> {
        let mut pending = vec![String::new()];
        let mut visited = BTreeSet::new();
        let mut files = BTreeMap::new();
        while let Some(parent) = pending.pop() {
            checkpoint()?;
            if !visited.insert(parent.clone()) {
                bail!("WebDAV 重复返回目录：{parent}");
            }
            let (directories, entries) = self.list(&parent, false)?;
            checkpoint()?;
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

    pub(super) fn move_root(&self, target: &Self) -> Result<()> {
        let response = self
            .request(Method::from_bytes(b"MOVE")?, "", true)?
            .header("Destination", target.url("", true)?.as_str())
            .header("Overwrite", "F")
            .timeout(Duration::from_secs(60))
            .send()?;
        if response.status() != StatusCode::CREATED {
            return Err(status_error("MOVE", "", &response));
        }
        Ok(())
    }

    pub fn move_file(
        &self,
        key: &str,
        target: &str,
        expected: &Version,
        folders: &mut BTreeSet<String>,
    ) -> Result<()> {
        let tag = expected
            .tag
            .as_deref()
            .context("WebDAV 未提供强 ETag，无法安全移动此文件")?;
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

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::blocking::Client;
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
        let dav = WebDav(backup_webdav::WebDav {
            base: format!("http://{address}/nas/").parse().unwrap(),
            client,
            user: None,
            password: None,
        });
        let files = dav.scan(|_, _| false, || Ok(())).unwrap();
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
        dav.move_file(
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
