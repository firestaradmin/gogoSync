use super::*;
use base64::Engine;
use std::time::Instant;

const SHA256_ABC: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const SHA512_ABC: &str = concat!(
    "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a",
    "2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
);

#[test]
fn hashes_standard_vectors_and_reports_each_file() {
    let fixture = tempfile::tempdir().unwrap();
    let path = fixture.path().join("abc.txt");
    fs::write(&path, "abc").unwrap();
    let different = fixture.path().join("other.txt");
    fs::write(&different, "abcd").unwrap();
    let missing = fixture.path().join("missing.txt");
    let results = hash_files(
        vec![path.clone(), different, missing],
        Algorithm::Sha256,
        &format!(" {} ", SHA256_ABC.to_ascii_uppercase()),
        &mut Job::for_test(),
    )
    .unwrap();
    assert_eq!(results[0].digest.as_deref(), Some(SHA256_ABC));
    assert_eq!(results[0].matches, Some(true));
    assert_eq!(results[1].matches, Some(false));
    assert!(results[2].error.is_some());

    let result = hash_files(
        vec![path.clone()],
        Algorithm::Sha512,
        "",
        &mut Job::for_test(),
    )
    .unwrap();
    assert_eq!(result[0].digest.as_deref(), Some(SHA512_ABC));
    assert_eq!(result[0].matches, None);
    assert!(hash_files(vec![path], Algorithm::Sha256, "oops", &mut Job::for_test()).is_err());
}

#[test]
fn converts_utf8_and_rejects_invalid_or_binary_text() {
    let mut job = Job::for_test();
    let Conversion::Text { text } =
        convert_text(Direction::Encode, "汉字".into(), None, &mut job).unwrap()
    else {
        panic!("expected text result");
    };
    assert_eq!(text, "5rGJ5a2X");
    let Conversion::Text { text } =
        convert_text(Direction::Decode, "5rGJ \r\n 5a2X".into(), None, &mut job).unwrap()
    else {
        panic!("expected text result");
    };
    assert_eq!(text, "汉字");
    for invalid in ["A", "YQ", "YQ==Yg==", "YQ$=", "YQ===", "Yf==", "_w=="] {
        let error = convert_text(Direction::Decode, invalid.into(), None, &mut job)
            .err()
            .unwrap();
        assert!(error.contains("Base64 输入无效"), "{invalid}: {error}");
    }
    let error = convert_text(Direction::Decode, "/w==".into(), None, &mut job)
        .err()
        .unwrap();
    assert!(error.contains("不是 UTF-8"));
    let error = convert_text(Direction::Encode, "x".repeat(TEXT_LIMIT), None, &mut job)
        .err()
        .unwrap();
    assert!(error.contains("文本结果超过 1 MiB"));
    let Conversion::Text { text } =
        convert_text(Direction::Encode, String::new(), None, &mut job).unwrap()
    else {
        panic!("expected empty text");
    };
    assert!(text.is_empty());
}

#[test]
fn streams_files_and_keeps_source_and_existing_output() {
    let fixture = tempfile::tempdir().unwrap();
    check_round_trip(fixture.path(), 12 * 1024 * 1024 + 1);
    let source = fixture.path().join("source.bin");
    assert!(convert_file(
        Direction::Encode,
        source.clone(),
        Some(source.clone()),
        &mut Job::for_test()
    )
    .is_err());
    assert_eq!(fs::metadata(source).unwrap().len(), 12 * 1024 * 1024 + 1);

    let invalid = fixture.path().join("invalid.base64");
    let attempted_output = fixture.path().join("invalid.output");
    let mut writer = File::create(&invalid).unwrap();
    for _ in 0..128 {
        writer.write_all(&[b'A'; 8192]).unwrap();
    }
    writer.write_all(b"\nA$==").unwrap();
    drop(writer);
    let error = convert_file(
        Direction::Decode,
        invalid,
        Some(attempted_output.clone()),
        &mut Job::for_test(),
    )
    .err()
    .unwrap();
    assert!(error.contains("Base64 输入无效"));
    assert!(!attempted_output.exists());
    assert_eq!(fs::read_dir(fixture.path()).unwrap().count(), 4);
}

#[test]
fn cancellation_during_streaming_removes_temporary_file() {
    struct CancelAfterRead(std::sync::Arc<std::sync::atomic::AtomicU8>);
    impl Read for CancelAfterRead {
        fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
            self.0.store(
                super::super::CANCELLED,
                std::sync::atomic::Ordering::Relaxed,
            );
            bytes[..3].copy_from_slice(b"abc");
            Ok(3)
        }
    }
    let fixture = tempfile::tempdir().unwrap();
    let output = fixture.path().join("cancelled");
    let mut job = Job::for_test();
    let input = CancelAfterRead(job.status.clone());
    let error = convert(Direction::Encode, input, Some(output.clone()), &mut job)
        .err()
        .unwrap();
    assert_eq!(error, super::super::CANCEL_MESSAGE);
    assert!(!output.exists());
    assert_eq!(fs::read_dir(fixture.path()).unwrap().count(), 0);
}

fn file_digest(path: &Path) -> String {
    digest::<Sha256>(File::open(path).unwrap(), &mut vec![0; BUFFER_SIZE]).unwrap()
}

fn check_round_trip(root: &Path, size: u64) {
    let source = root.join("source.bin");
    let encoded = root.join("encoded.base64");
    let output = root.join("output.bin");
    let block: Vec<u8> = (0..BUFFER_SIZE).map(|index| index as u8).collect();
    let mut writer = File::create(&source).unwrap();
    for _ in 0..size / BUFFER_SIZE as u64 {
        writer.write_all(&block).unwrap();
    }
    writer
        .write_all(&block[..size as usize % BUFFER_SIZE])
        .unwrap();
    drop(writer);

    let started = Instant::now();
    let Conversion::File { bytes, .. } = convert_file(
        Direction::Encode,
        source.clone(),
        Some(encoded.clone()),
        &mut Job::for_test(),
    )
    .unwrap() else {
        panic!("expected file output");
    };
    let encoding = started.elapsed();
    assert_eq!(bytes, size.div_ceil(3) * 4);
    let mut prefix = [0; 16];
    File::open(&encoded)
        .unwrap()
        .read_exact(&mut prefix)
        .unwrap();
    assert_eq!(prefix.as_slice(), STANDARD.encode(&block[..12]).as_bytes());

    let started = Instant::now();
    let Conversion::File { bytes, .. } = convert_file(
        Direction::Decode,
        encoded,
        Some(output.clone()),
        &mut Job::for_test(),
    )
    .unwrap() else {
        panic!("expected file output");
    };
    let decoding = started.elapsed();
    assert_eq!(bytes, size);
    assert_eq!(file_digest(&source), file_digest(&output));
    eprintln!("{size} bytes encoded in {encoding:?} and decoded in {decoding:?}");
}

#[test]
#[ignore = "representative local performance fixture"]
fn large_file_performance() {
    let fixture = tempfile::tempdir().unwrap();
    check_round_trip(fixture.path(), 128 * 1024 * 1024 + 1);
}
