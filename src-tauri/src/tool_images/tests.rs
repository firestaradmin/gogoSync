use super::*;
use image::{GrayImage, ImageEncoder, Rgba};
use std::{cell::Cell, time::Instant};
use tempfile::tempdir;

fn write_fixture(path: &Path, width: u32, height: u32) {
    RgbaImage::from_fn(width, height, |x, y| {
        let alpha = if x < width / 4 { 0 } else { 176 };
        Rgba([(x % 200) as u8, (y % 200) as u8, 120, alpha])
    })
    .save(path)
    .unwrap();
}

fn output(summary: &BatchSummary, index: usize) -> (&Path, (u32, u32)) {
    match &summary.items[index] {
        ItemResult::Success { path, width, height, input_bytes, output_bytes } => {
            assert!(*input_bytes > 0 && *output_bytes > 0);
            (path, (*width, *height))
        }
        ItemResult::Error { message } => panic!("{message}"),
    }
}

fn run(request: &BatchRequest) -> BatchSummary {
    request.validate().unwrap();
    let mut seen = 0;
    let summary = run_batch(request, || false, |index, _| {
        assert_eq!(index, seen);
        seen += 1;
    });
    assert_eq!(seen, request.sources.len());
    summary
}

#[test]
fn batches_all_four_operations_and_keeps_existing_files() {
    let root = tempdir().unwrap();
    let path = root.path();
    let other = path.join("另一个来源");
    fs::create_dir(&other).unwrap();
    let sources = vec![path.join("透明图.png"), other.join("透明图.png")];
    for source in &sources {
        write_fixture(source, 320, 160);
    }
    let original = fs::read(&sources[0]).unwrap();
    let existing = path.join("透明图-compressed.png");
    fs::write(&existing, b"keep existing").unwrap();
    let mut request = BatchRequest {
        sources,
        output_dir: path.to_path_buf(),
        operation: Operation::Compress { format: Format::Source, quality: 80, png_effort: 3 },
    };
    let summary = run(&request);
    assert_eq!((summary.succeeded, summary.failed), (2, 0));
    for index in 0..2 {
        let (output, dimensions) = output(&summary, index);
        assert_eq!(output, path.join(format!("透明图-compressed-{}.png", index + 2)));
        assert_eq!(dimensions, (320, 160));
        assert_eq!(image::open(output).unwrap().to_rgba8(), image::open(&request.sources[index]).unwrap().to_rgba8());
    }
    assert_eq!(fs::read(existing).unwrap(), b"keep existing");
    assert_eq!(fs::read(&request.sources[0]).unwrap(), original);

    request.operation = Operation::Resize { format: Format::Webp, width: 100, height: 80, allow_upscale: false };
    let summary = run(&request);
    for index in 0..2 {
        let (path, size) = output(&summary, index);
        let scaled = image::open(path).unwrap().to_rgba8();
        assert_eq!(size, (100, 50));
        assert_eq!(scaled.dimensions(), size);
        assert_eq!(scaled.get_pixel(0, 0).0[3], 0);
        assert_eq!(scaled.get_pixel(50, 25).0[3], 176);
    }

    request.operation = Operation::Crop { format: Format::Png, x: 40, y: 50, width: 75, height: 90 };
    let summary = run(&request);
    for index in 0..2 {
        let (path, size) = output(&summary, index);
        let crop = image::open(path).unwrap().to_rgba8();
        assert_eq!(size, (75, 90));
        assert_eq!(crop, image::open(&request.sources[index]).unwrap().crop_imm(40, 50, 75, 90).into_rgba8());
    }

    request.operation = Operation::Ico { sizes: ICON_SIZES.to_vec() };
    let summary = run(&request);
    for index in 0..2 {
        let (path, size) = output(&summary, index);
        assert_eq!(size, (256, 256));
        let icon = fs::read(path).unwrap();
        assert_eq!(u16::from_le_bytes(icon[4..6].try_into().unwrap()), 7);
        for (entry, size) in icon[6..].chunks_exact(16).zip(ICON_SIZES) {
            let offset = u32::from_le_bytes(entry[12..16].try_into().unwrap()) as usize;
            let bytes = u32::from_le_bytes(entry[8..12].try_into().unwrap()) as usize;
            let frame = image::load_from_memory(&icon[offset..offset + bytes]).unwrap().into_rgba8();
            assert_eq!(frame.dimensions(), (size, size));
            assert_eq!(frame.get_pixel(size / 2, 0).0[3], 0);
            assert_eq!(frame.get_pixel(size / 2, size / 2).0[3], 176);
        }
    }
}

#[test]
fn reports_invalid_inputs_and_out_of_bounds_crops_without_stopping_batch() {
    let root = tempdir().unwrap();
    let path = root.path();
    let corrupt = path.join("破损.png");
    fs::write(&corrupt, b"\x89PNG\r\n\x1a\n truncated").unwrap();
    let oversized = path.join("宽度超限.png");
    GrayImage::new(8193, 1).save(&oversized).unwrap();
    let too_many_pixels = path.join("像素超限.png");
    GrayImage::new(4001, 4000).save(&too_many_pixels).unwrap();
    let too_many_bytes = path.join("文件过大.png");
    File::create(&too_many_bytes).unwrap().set_len(MAX_FILE_BYTES + 1).unwrap();
    let animated = path.join("动画.png");
    let mut png = png::Encoder::new(File::create(&animated).unwrap(), 1, 1);
    png.set_animated(2, 0).unwrap();
    let mut writer = png.write_header().unwrap();
    writer.write_image_data(&[0]).unwrap();
    writer.write_image_data(&[255]).unwrap();
    writer.finish().unwrap();
    let small = path.join("小图.png");
    write_fixture(&small, 32, 32);
    let good = path.join("可裁剪.png");
    write_fixture(&good, 320, 160);
    let request = BatchRequest {
        sources: vec![corrupt, oversized, too_many_pixels, too_many_bytes, animated, small, good],
        output_dir: path.to_path_buf(),
        operation: Operation::Crop { format: Format::Png, x: 40, y: 40, width: 100, height: 100 },
    };
    let summary = run(&request);
    assert_eq!((summary.succeeded, summary.failed, summary.skipped), (1, 6, 0));
    for (result, expected) in summary.items.iter().zip(["无法解码", "超出", "1600 万", "64 MiB", "APNG", "裁剪区域超出"]) {
        assert!(matches!(result, ItemResult::Error { message } if message.contains(expected)), "{expected}");
    }
    assert_eq!(output(&summary, 6).1, (100, 100));
    assert_eq!(fs::read_dir(path).unwrap().count(), 8);
}

#[test]
fn respects_cancellation_and_uses_oriented_preview_coordinates() {
    let root = tempdir().unwrap();
    let path = root.path().join("旋转.jpg");
    let mut encoder = JpegEncoder::new(File::create(&path).unwrap());
    // Little-endian TIFF with Orientation=6 (90° clockwise).
    let exif = b"II\x2a\0\x08\0\0\0\x01\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
    encoder.set_exif_metadata(exif.to_vec()).unwrap();
    encoder.encode_image(&RgbImage::new(480, 240)).unwrap();
    let (width, height, png) = thumbnail(&path).unwrap();
    assert_eq!((width, height), (240, 480));
    let preview = image::load_from_memory(&png).unwrap();
    assert_eq!((preview.width(), preview.height()), (220, 440));

    let request = BatchRequest {
        sources: vec![path.clone(); 5],
        output_dir: root.path().to_path_buf(),
        operation: Operation::Crop { format: Format::Png, x: 100, y: 300, width: 50, height: 100 },
    };
    request.validate().unwrap();
    let cancelled = Cell::new(false);
    let summary = run_batch(&request, || cancelled.get(), |index, _| {
        assert_eq!(index, 0);
        cancelled.set(true);
    });
    assert_eq!((summary.succeeded, summary.failed, summary.skipped), (1, 0, 4));
    assert_eq!(output(&summary, 0).1, (50, 100));
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 2);
}

#[test]
fn converts_jpeg_transparency_to_white_and_validates_ipc_payload() {
    let root = tempdir().unwrap();
    let source = root.path().join("透明.png");
    RgbaImage::from_pixel(64, 64, Rgba([200, 20, 20, 0])).save(&source).unwrap();
    let request = serde_json::from_value::<BatchRequest>(serde_json::json!({
        "sources": [source],
        "outputDir": root.path(),
        "operation": {"kind": "compress", "format": "jpeg", "quality": 90, "pngEffort": 2}
    })).unwrap();
    let summary = run(&request);
    let (path, _) = output(&summary, 0);
    assert!(image::open(path).unwrap().into_rgb8().pixels().all(|pixel| pixel.0 == [255, 255, 255]));
    let json = serde_json::to_value(summary).unwrap();
    assert_eq!(json["items"][0]["status"], "success");
    assert!(json["items"][0]["outputBytes"].as_u64().unwrap() > 0);
}

#[test]
#[ignore = "reports batch throughput on this machine"]
fn measures_batch_throughput_for_all_four_operations() {
    let root = tempdir().unwrap();
    let sources = (0..12).map(|index| {
        let path = root.path().join(format!("{index}.png"));
        write_fixture(&path, 1024, 768);
        path
    }).collect::<Vec<_>>();
    for operation in [
        Operation::Compress { format: Format::Source, quality: 80, png_effort: 2 },
        Operation::Resize { format: Format::Png, width: 512, height: 512, allow_upscale: false },
        Operation::Crop { format: Format::Png, x: 40, y: 50, width: 600, height: 400 },
        Operation::Ico { sizes: ICON_SIZES.to_vec() },
    ] {
        let suffix = operation.suffix();
        let request = BatchRequest { sources: sources.clone(), output_dir: root.path().to_path_buf(), operation };
        let start = Instant::now();
        assert_eq!(run(&request).succeeded, sources.len());
        eprintln!("{suffix}: {} images in {:.2?}", sources.len(), start.elapsed());
    }
}
