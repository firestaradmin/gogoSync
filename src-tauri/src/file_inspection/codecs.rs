use super::Job;
use base64::{engine::general_purpose::STANDARD, read::DecoderReader, write::EncoderWriter};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256, Sha512};
use std::{
    fs::{self, File},
    io::{self, BufWriter, Read, Write},
    path::{Path, PathBuf},
};

#[cfg(test)]
#[path = "codecs_tests.rs"]
mod tests;

const BUFFER_SIZE: usize = 128 * 1024;
const TEXT_LIMIT: usize = 1024 * 1024;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Algorithm {
    Sha256,
    Sha512,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HashResult {
    path: PathBuf,
    digest: Option<String>,
    matches: Option<bool>,
    error: Option<String>,
}

fn open_regular_file(path: &Path) -> io::Result<(File, u64)> {
    if !fs::metadata(path)?.is_file() {
        return Err(io::Error::other("所选路径不是普通文件。"));
    }
    let file = File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(io::Error::other("所选路径不是普通文件。"));
    }
    Ok((file, metadata.len()))
}

fn digest<D: Digest>(mut input: impl Read, buffer: &mut [u8]) -> io::Result<String>
where
    sha2::digest::Output<D>: std::fmt::LowerHex,
{
    let mut digest = D::new();
    loop {
        match input.read(buffer)? {
            0 => return Ok(format!("{:x}", digest.finalize())),
            count => digest.update(&buffer[..count]),
        }
    }
}

pub(super) fn hash_files(
    paths: Vec<PathBuf>,
    algorithm: Algorithm,
    expected: &str,
    job: &mut Job,
) -> Result<Vec<HashResult>, String> {
    let expected = expected.trim();
    if !expected.is_empty() {
        let length = match algorithm {
            Algorithm::Sha256 => 64,
            Algorithm::Sha512 => 128,
        };
        if expected.len() != length || !expected.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(format!("预期哈希须为 {length} 位十六进制字符。"));
        }
    }

    job.progress.total_files = Some(paths.len() as u64);
    let mut buffer = vec![0; BUFFER_SIZE];
    let mut results = Vec::with_capacity(paths.len());
    for path in paths {
        job.checkpoint().map_err(|error| error.to_string())?;
        job.progress.bytes = 0;
        job.progress.total_bytes = None;
        let result = open_regular_file(&path).and_then(|(file, length)| {
            job.progress.total_bytes = Some(length);
            let input = ProgressReader { input: file, job };
            match algorithm {
                Algorithm::Sha256 => digest::<Sha256>(input, &mut buffer),
                Algorithm::Sha512 => digest::<Sha512>(input, &mut buffer),
            }
        });
        job.checkpoint().map_err(|error| error.to_string())?;
        let (digest, matches, error) = match result {
            Ok(digest) => {
                let matches = (!expected.is_empty()).then(|| digest.eq_ignore_ascii_case(expected));
                (Some(digest), matches, None)
            }
            Err(error) => {
                job.progress.errors += 1;
                (None, None, Some(format!("无法读取文件：{error}")))
            }
        };
        results.push(HashResult {
            path,
            digest,
            matches,
            error,
        });
        job.progress.files += 1;
        job.tick();
    }
    Ok(results)
}

struct ProgressReader<'a, R> {
    input: R,
    job: &'a mut Job,
}

impl<R: Read> Read for ProgressReader<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.job.checkpoint()?;
        loop {
            match self.input.read(buffer) {
                Ok(count) => {
                    self.job.progress.bytes += count as u64;
                    self.job.tick();
                    return Ok(count);
                }
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error),
            }
        }
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    Encode,
    Decode,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Conversion {
    Text { text: String },
    File { path: PathBuf, bytes: u64 },
}

pub(super) fn convert_text(
    direction: Direction,
    text: String,
    output_path: Option<PathBuf>,
    job: &mut Job,
) -> Result<Conversion, String> {
    if text.len() > TEXT_LIMIT {
        return Err("文本输入超过 1 MiB，请使用文件输入。".into());
    }
    job.progress.total_bytes = Some(text.len() as u64);
    convert(direction, text.as_bytes(), output_path, job)
}

pub(super) fn convert_file(
    direction: Direction,
    input_path: PathBuf,
    output_path: Option<PathBuf>,
    job: &mut Job,
) -> Result<Conversion, String> {
    let (file, length) =
        open_regular_file(&input_path).map_err(|error| format!("无法读取源文件：{error}"))?;
    job.progress.total_bytes = Some(length);
    convert(direction, file, output_path, job)
}

fn convert(
    direction: Direction,
    input: impl Read,
    output_path: Option<PathBuf>,
    job: &mut Job,
) -> Result<Conversion, String> {
    job.checkpoint().map_err(|error| error.to_string())?;
    let Some(path) = output_path else {
        let mut output = TextOutput(Vec::new());
        convert_stream(direction, ProgressReader { input, job }, &mut output)?;
        job.checkpoint().map_err(|error| error.to_string())?;
        let text = String::from_utf8(output.0)
            .map_err(|_| "解码结果不是 UTF-8 文本，请改用「保存到文件」。")?;
        return Ok(Conversion::Text { text });
    };

    if path.file_name().is_none() || !path.is_absolute() {
        return Err("请选择有效的输出文件路径。".into());
    }
    // persist_noclobber below also protects against a file appearing during conversion.
    match fs::symlink_metadata(&path) {
        Ok(_) => return Err("输出路径已存在，请改用新文件名。".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("无法检查输出路径：{error}")),
    }

    let mut temporary = tempfile::NamedTempFile::new_in(path.parent().unwrap())
        .map_err(|error| format!("无法在输出目录创建临时文件：{error}"))?;
    let mut writer = BufWriter::with_capacity(BUFFER_SIZE, temporary.as_file_mut());
    let bytes = convert_stream(direction, ProgressReader { input, job }, &mut writer)?;
    writer
        .flush()
        .map_err(|error| format!("无法写入输出文件：{error}"))?;
    drop(writer);
    job.begin_finish().map_err(|error| error.to_string())?;
    temporary.persist_noclobber(&path).map_err(|error| {
        if error.error.kind() == io::ErrorKind::AlreadyExists {
            "输出路径已存在，请改用新文件名。".into()
        } else {
            format!("无法保存输出文件：{}", error.error)
        }
    })?;
    Ok(Conversion::File { path, bytes })
}

fn convert_stream(
    direction: Direction,
    input: impl Read,
    output: &mut impl Write,
) -> Result<u64, String> {
    let result = match direction {
        Direction::Encode => {
            let mut encoder = EncoderWriter::new(output, &STANDARD);
            let mut input = input;
            let mut buffer = vec![0; BUFFER_SIZE];
            (|| {
                let mut bytes = 0u64;
                loop {
                    let count = input.read(&mut buffer)?;
                    if count == 0 {
                        break;
                    }
                    encoder.write_all(&buffer[..count])?;
                    bytes += count as u64;
                }
                encoder.finish()?;
                Ok(bytes.div_ceil(3) * 4)
            })()
        }
        Direction::Decode => {
            let mut decoder = DecoderReader::new(WithoutWhitespace(input), &STANDARD);
            io::copy(&mut decoder, output)
        }
    };
    result.map_err(|error| {
        if error
            .get_ref()
            .is_some_and(|inner| inner.is::<base64::DecodeError>())
        {
            return format!("Base64 输入无效，请检查字符和末尾填充：{error}");
        }
        if error.to_string() == super::CANCEL_MESSAGE {
            return error.to_string();
        }
        format!("转换失败：{error}")
    })
}

struct WithoutWhitespace<R>(R);

impl<R: Read> Read for WithoutWhitespace<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        loop {
            let count = self.0.read(buffer)?;
            if count == 0 {
                return Ok(0);
            }
            // MIME-style line wrapping and pasted whitespace are accepted.
            let Some(first) = buffer[..count].iter().position(u8::is_ascii_whitespace) else {
                return Ok(count);
            };
            let mut end = first;
            for index in first + 1..count {
                let byte = buffer[index];
                if !byte.is_ascii_whitespace() {
                    buffer[end] = byte;
                    end += 1;
                }
            }
            if end > 0 {
                return Ok(end);
            }
        }
    }
}

struct TextOutput(Vec<u8>);

impl Write for TextOutput {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.0.len() + bytes.len() > TEXT_LIMIT {
            return Err(io::Error::other(
                "文本结果超过 1 MiB，请改用「保存到文件」。",
            ));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
