use anyhow::{bail, Context, Result};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};

use super::engine::Version;
use super::folder::Folder;

pub(super) const FILE: &str = ".ggsignore";
const LIMIT: usize = 256 * 1024;

pub(super) struct Rules {
    matcher: Gitignore,
    pub revision: Option<String>,
}

impl Rules {
    pub fn load(folder: &Folder) -> Result<Self> {
        Self::parse(&read(folder)?.unwrap_or_default())
    }

    pub fn parse(text: &str) -> Result<Self> {
        if text.len() > LIMIT {
            bail!(".ggsignore 不能超过 256 KiB");
        }
        let mut builder = GitignoreBuilder::new("");
        for (index, line) in text.trim_start_matches('\u{feff}').lines().enumerate() {
            builder
                .add_line(None, line)
                .with_context(|| format!(".ggsignore 第 {} 行无效", index + 1))?;
        }
        Ok(Self {
            matcher: builder.build()?,
            revision: (!text.is_empty()).then(|| hash(text)),
        })
    }

    pub fn excludes_entry(&self, key: &str, directory: bool) -> bool {
        key != FILE && self.matcher.matched(key, directory).is_ignore()
    }

    pub fn excludes_file(&self, key: &str) -> bool {
        self.excludes_entry(key, false)
            || key
                .rmatch_indices('/')
                .any(|(offset, _)| self.excludes_entry(&key[..offset], true))
    }
}

pub(super) fn hash(text: &str) -> String {
    format!("{:x}", Sha256::digest(text.as_bytes()))
}

pub(super) fn read(folder: &Folder) -> Result<Option<String>> {
    folder.read(FILE)?.map(read_text).transpose()
}

pub(super) fn read_text(file: Box<dyn Read>) -> Result<String> {
    let mut bytes = Vec::new();
    file.take(LIMIT as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > LIMIT {
        bail!(".ggsignore 不能超过 256 KiB");
    }
    String::from_utf8(bytes).context(".ggsignore 需要使用 UTF-8")
}

pub(super) fn save(folder: &Folder, original: Option<&str>, text: &str) -> Result<()> {
    Rules::parse(text)?;
    if read(folder)?.as_deref() != original {
        bail!(".ggsignore 已被其他程序修改，请重新打开后编辑");
    }
    let expected = original.map(|text| Version {
        hash: hash(text),
        tag: None,
    });
    let mut file = tempfile::tempfile()?;
    file.write_all(text.as_bytes())?;
    folder.write(FILE, file, expected.as_ref())
}
