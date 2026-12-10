use image::{
    codecs::{
        ico::{IcoEncoder, IcoFrame},
        jpeg::{JpegDecoder, JpegEncoder},
        png::{CompressionType, FilterType as PngFilter, PngDecoder, PngEncoder},
        webp::{WebPDecoder, WebPEncoder},
    },
    imageops::{self, FilterType},
    DynamicImage, ExtendedColorType, ImageDecoder, ImageFormat, Limits, Rgb, RgbImage, RgbaImage,
};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File},
    io::{self, BufReader, BufWriter},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

#[cfg(test)]
#[path = "tests.rs"]
mod tests;

const MAX_SIDE: u32 = 8192;
const MAX_PIXELS: u64 = 16_000_000;
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
pub(super) const MAX_BATCH: usize = 500;
const ICON_SIZES: [u32; 7] = [16, 24, 32, 48, 64, 128, 256];

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Format {
    Source,
    Png,
    Jpeg,
    Webp,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum Operation {
    Compress {
        format: Format,
        quality: u8,
        png_effort: u8,
    },
    Resize {
        format: Format,
        width: u32,
        height: u32,
        allow_upscale: bool,
    },
    Crop {
        format: Format,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
    },
    Ico {
        sizes: Vec<u32>,
    },
}

impl Operation {
    fn validate(&self) -> Result<(), String> {
        match self {
            Self::Compress { quality, png_effort, .. } => {
                if !(1..=100).contains(quality) || !(1..=3).contains(png_effort) {
                    return Err("JPEG 品质须为 1–100，PNG 压缩强度须为 1–3。".into());
                }
            }
            Self::Resize { width, height, .. } => {
                if *width == 0 || *height == 0 || *width > MAX_SIDE || *height > MAX_SIDE {
                    return Err("缩放宽高须为 1–8192 像素。".into());
                }
            }
            Self::Crop { x, y, width, height, .. } => {
                check_dimensions(*width, *height)?;
                if *x >= MAX_SIDE || *y >= MAX_SIDE {
                    return Err("裁剪起点须为 0–8191 像素。".into());
                }
            }
            Self::Ico { sizes } => {
                if sizes.is_empty()
                    || sizes.len() > ICON_SIZES.len()
                    || sizes.iter().any(|size| !ICON_SIZES.contains(size))
                {
                    return Err("请选择至少一种支持的 ICO 尺寸。".into());
                }
            }
        }
        Ok(())
    }

    fn suffix(&self) -> &'static str {
        match self {
            Self::Compress { .. } => "compressed",
            Self::Resize { .. } => "resized",
            Self::Crop { .. } => "cropped",
            Self::Ico { .. } => "icon",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRequest {
    pub sources: Vec<PathBuf>,
    pub output_dir: PathBuf,
    pub operation: Operation,
}

impl BatchRequest {
    pub(super) fn validate(&self) -> Result<(), String> {
        if self.sources.is_empty() || self.sources.len() > MAX_BATCH {
            return Err(format!("每批请选择 1–{MAX_BATCH} 张图片。"));
        }
        if !self.output_dir.is_absolute() || !self.output_dir.is_dir() {
            return Err("请选择一个存在的输出文件夹。".into());
        }
        self.operation.validate()
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum ItemResult {
    Success {
        path: PathBuf,
        width: u32,
        height: u32,
        #[serde(rename = "inputBytes")]
        input_bytes: u64,
        #[serde(rename = "outputBytes")]
        output_bytes: u64,
    },
    Error {
        message: String,
    },
}

#[derive(Default, Serialize)]
pub struct BatchSummary {
    succeeded: usize,
    failed: usize,
    skipped: usize,
    items: Vec<ItemResult>,
}

pub(super) fn run_batch(
    request: &BatchRequest,
    cancelled: impl Fn() -> bool,
    mut report: impl FnMut(usize, &ItemResult),
) -> BatchSummary {
    let mut summary = BatchSummary::default();
    for (index, source) in request.sources.iter().enumerate() {
        if cancelled() {
            break;
        }
        let result = match process_image(source, &request.output_dir, &request.operation) {
            Ok(result) => {
                summary.succeeded += 1;
                result
            }
            Err(message) => {
                summary.failed += 1;
                ItemResult::Error { message }
            }
        };
        report(index, &result);
        summary.items.push(result);
    }
    summary.skipped = request.sources.len() - summary.succeeded - summary.failed;
    summary
}

fn check_dimensions(width: u32, height: u32) -> Result<(), String> {
    if width == 0 || height == 0 {
        return Err("图片或裁剪区域的宽高必须大于 0。".into());
    }
    if width > MAX_SIDE || height > MAX_SIDE || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(format!(
            "尺寸 {width} × {height} 超出限制（单边最多 8192 像素，总计最多 1600 万像素）。"
        ));
    }
    Ok(())
}

fn decode_error(error: image::ImageError) -> String {
    match error {
        image::ImageError::Limits(_) => "图片超出解码限制（单边最多 8192 像素，或解码内存超限）。".into(),
        _ => format!("无法解码图片，文件可能损坏：{error}"),
    }
}

fn decode(mut decoder: impl ImageDecoder, limits: Limits) -> Result<DynamicImage, String> {
    let (width, height) = decoder.dimensions();
    check_dimensions(width, height)?;
    decoder.set_limits(limits).map_err(decode_error)?;
    let orientation = decoder.orientation().map_err(decode_error)?;
    let mut image = DynamicImage::from_decoder(decoder).map_err(decode_error)?;
    image.apply_orientation(orientation);
    Ok(image)
}

fn read_image(source: &Path) -> Result<(DynamicImage, ImageFormat, u64), String> {
    if !source.is_absolute() {
        return Err("请选择图片的绝对路径。".into());
    }
    let metadata = fs::metadata(source).map_err(|error| format!("无法读取源文件：{error}"))?;
    if !metadata.is_file() {
        return Err("源路径不是普通文件。".into());
    }
    let bytes = metadata.len();
    if bytes > MAX_FILE_BYTES {
        return Err("源文件超过 64 MiB。".into());
    }
    let file = File::open(source).map_err(|error| format!("无法打开源文件：{error}"))?;
    let reader = image::ImageReader::new(BufReader::new(file))
        .with_guessed_format()
        .map_err(|error| format!("无法识别图片：{error}"))?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(128 * 1024 * 1024);
    let (image, format) = match reader.format() {
        Some(ImageFormat::Png) => {
            let decoder = PngDecoder::with_limits(reader.into_inner(), limits.clone())
                .map_err(decode_error)?;
            if decoder.is_apng().map_err(decode_error)? {
                return Err("此工具仅支持静态 PNG，暂不处理 APNG 动画。".into());
            }
            (decode(decoder, limits)?, ImageFormat::Png)
        }
        Some(ImageFormat::Jpeg) => {
            let decoder = JpegDecoder::new(reader.into_inner()).map_err(decode_error)?;
            (decode(decoder, limits)?, ImageFormat::Jpeg)
        }
        Some(ImageFormat::WebP) => {
            let decoder = WebPDecoder::new(reader.into_inner()).map_err(decode_error)?;
            if decoder.has_animation() {
                return Err("此工具仅支持静态 WebP，暂不处理 WebP 动画。".into());
            }
            (decode(decoder, limits)?, ImageFormat::WebP)
        }
        _ => return Err("无法识别图片内容。请选择有效的 PNG、JPEG 或 WebP 文件。".into()),
    };
    Ok((image, format, bytes))
}

fn format_for(format: Format, source: ImageFormat) -> ImageFormat {
    match format {
        Format::Source => source,
        Format::Png => ImageFormat::Png,
        Format::Jpeg => ImageFormat::Jpeg,
        Format::Webp => ImageFormat::WebP,
    }
}

fn jpeg_image(image: DynamicImage) -> RgbImage {
    if !image.color().has_alpha() {
        return image.into_rgb8();
    }
    let rgba = image.into_rgba8();
    RgbImage::from_fn(rgba.width(), rgba.height(), |x, y| {
        let [r, g, b, alpha] = rgba.get_pixel(x, y).0;
        let alpha = u32::from(alpha);
        let over_white = |channel| ((u32::from(channel) * alpha + 255 * (255 - alpha) + 127) / 255) as u8;
        Rgb([over_white(r), over_white(g), over_white(b)])
    })
}

fn fit_dimensions(image: &DynamicImage, width: u32, height: u32) -> (u32, u32) {
    let image_width = u64::from(image.width());
    let image_height = u64::from(image.height());
    let (width, height) = (u64::from(width), u64::from(height));
    if width * image_height <= height * image_width {
        (width as u32, ((width * image_height + image_width / 2) / image_width).max(1) as u32)
    } else {
        (((height * image_width + image_height / 2) / image_height).max(1) as u32, height as u32)
    }
}

fn ico_frames(image: DynamicImage, sizes: &[u32]) -> image::ImageResult<Vec<IcoFrame<'static>>> {
    let mut sizes = sizes.to_vec();
    sizes.sort_unstable();
    sizes.dedup();
    let largest = *sizes.last().unwrap_or(&256);
    let (width, height) = fit_dimensions(&image, largest, largest);
    let base = image.resize_exact(width, height, FilterType::Lanczos3);
    sizes.into_iter().map(|size| {
        let (width, height) = fit_dimensions(&base, size, size);
        let icon = base.resize_exact(width, height, FilterType::Lanczos3).into_rgba8();
        let mut frame = RgbaImage::new(size, size);
        imageops::replace(&mut frame, &icon, i64::from((size - width) / 2), i64::from((size - height) / 2));
        IcoFrame::as_png(frame.as_raw(), size, size, ExtendedColorType::Rgba8)
    }).collect()
}

fn encode_image(
    writer: impl io::Write,
    image: DynamicImage,
    format: ImageFormat,
    quality: u8,
    png_compression: CompressionType,
) -> image::ImageResult<()> {
    match format {
        ImageFormat::Jpeg => JpegEncoder::new_with_quality(writer, quality).encode_image(&jpeg_image(image)),
        ImageFormat::Png => image.write_with_encoder(PngEncoder::new_with_quality(writer, png_compression, PngFilter::Adaptive)),
        ImageFormat::WebP => {
            // Keep RGB inputs RGB so the lossless encoder can omit the alpha plane.
            let image = if image.color().has_alpha() {
                DynamicImage::ImageRgba8(image.into_rgba8())
            } else {
                DynamicImage::ImageRgb8(image.into_rgb8())
            };
            image.write_with_encoder(WebPEncoder::new_lossless(writer))
        }
        _ => unreachable!("only supported output formats reach the raster encoder"),
    }
}

fn process_image(source: &Path, output_dir: &Path, operation: &Operation) -> Result<ItemResult, String> {
    let (mut image, source_format, input_bytes) = read_image(source)?;
    let mut quality = 90;
    let mut png_compression = CompressionType::Default;
    let format = match *operation {
        Operation::Compress { format, quality: jpeg_quality, png_effort } => {
            quality = jpeg_quality;
            png_compression = match png_effort {
                1 => CompressionType::Fast,
                2 => CompressionType::Default,
                _ => CompressionType::Best,
            };
            format_for(format, source_format)
        }
        Operation::Resize { format, width, height, allow_upscale } => {
            let (width, height) = fit_dimensions(&image, width, height);
            if allow_upscale || width < image.width() || height < image.height() {
                check_dimensions(width, height)?;
                if width != image.width() || height != image.height() {
                    image = image.resize_exact(width, height, FilterType::Lanczos3);
                }
            }
            format_for(format, source_format)
        }
        Operation::Crop { format, x, y, width, height } => {
            if x >= image.width() || y >= image.height() || width > image.width() - x || height > image.height() - y {
                return Err(format!("裁剪区域超出这张图片的范围（{} × {} 像素）。", image.width(), image.height()));
            }
            image = image.crop_imm(x, y, width, height);
            format_for(format, source_format)
        }
        Operation::Ico { .. } => ImageFormat::Ico,
    };
    let mut dimensions = (image.width(), image.height());
    let mut temp = NamedTempFile::new_in(output_dir).map_err(|error| format!("无法在输出目录创建文件：{error}"))?;
    {
        use io::Write;
        let mut writer = BufWriter::new(temp.as_file_mut());
        let encoded = match operation {
            Operation::Ico { sizes } => {
                let largest = sizes.iter().copied().max().unwrap_or(256);
                dimensions = (largest, largest);
                ico_frames(image, sizes).and_then(|frames| IcoEncoder::new(&mut writer).encode_images(&frames))
            }
            _ => encode_image(&mut writer, image, format, quality, png_compression),
        };
        encoded.map_err(|error| format!("无法编码输出图片：{error}"))?;
        writer.flush().map_err(|error| format!("无法写入输出图片：{error}"))?;
    }
    let output_bytes = temp.as_file().metadata().map_err(|error| format!("无法读取输出文件大小：{error}"))?.len();
    let stem: String = source.file_stem().unwrap_or_default().to_string_lossy().chars().take(56).collect();
    let extension = format.extensions_str()[0];
    let path = persist_unique(temp, output_dir, &stem, operation.suffix(), extension)?;
    Ok(ItemResult::Success { path, width: dimensions.0, height: dimensions.1, input_bytes, output_bytes })
}

fn persist_unique(mut temp: NamedTempFile, directory: &Path, stem: &str, suffix: &str, extension: &str) -> Result<PathBuf, String> {
    for index in 1..=10_000 {
        let name = if index == 1 {
            format!("{stem}-{suffix}.{extension}")
        } else {
            format!("{stem}-{suffix}-{index}.{extension}")
        };
        let path = directory.join(name);
        match temp.persist_noclobber(&path) {
            Ok(_) => return Ok(path),
            Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => temp = error.file,
            Err(error) => return Err(format!("无法保存输出图片：{}", error.error)),
        }
    }
    Err("同名输出过多，请更换输出文件夹。".into())
}

pub(super) fn thumbnail(source: &Path) -> Result<(u32, u32, Vec<u8>), String> {
    let (image, _, _) = read_image(source)?;
    let (width, height) = (image.width(), image.height());
    let preview = if width > 440 || height > 440 {
        image.thumbnail(440, 440)
    } else {
        image
    };
    let mut png = Vec::new();
    preview
        .write_with_encoder(PngEncoder::new(&mut png))
        .map_err(|error| format!("无法生成预览：{error}"))?;
    Ok((width, height, png))
}
