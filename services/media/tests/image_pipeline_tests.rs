use std::fs;
use tempfile::tempdir;
use zeno_media::cache::DiskLruCache;
use zeno_media::crypto::{FitMode, OutputFormat, TransformOps};
use zeno_media::error::MediaError;
use zeno_media::image_ops::{transform_image, TransformLimits};
use zeno_media::magic::{detect_magic_bytes, SafeMediaType};

fn default_limits() -> TransformLimits {
    TransformLimits {
        max_input_bytes: 50 * 1024 * 1024,
        max_source_pixels: 100_000_000,
        max_output_dim: 4096,
    }
}

fn crc32(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc ^= b as u32;
        for _ in 0..8 {
            let mask = (crc & 1).wrapping_neg();
            crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
        }
    }
    !crc
}

fn adler32(data: &[u8]) -> u32 {
    let mut a: u32 = 1;
    let mut b: u32 = 0;
    for &byte in data {
        a = (a + byte as u32) % 65521;
        b = (b + a) % 65521;
    }
    (b << 16) | a
}

fn png_chunk(chunk_type: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(12 + data.len());
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let mut crc_input = Vec::with_capacity(4 + data.len());
    crc_input.extend_from_slice(chunk_type);
    crc_input.extend_from_slice(data);
    out.extend_from_slice(&crc32(&crc_input).to_be_bytes());
    out
}

/// Builds a minimal valid PNG IHDR-only file claiming arbitrary `width x height`
/// without allocating a large pixel buffer (for decompression bomb testing).
fn build_ihdr_bomb_png(width: u32, height: u32) -> Vec<u8> {
    let mut png = Vec::new();
    png.extend_from_slice(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(6); // RGBA
    ihdr.push(0); // compression
    ihdr.push(0); // filter
    ihdr.push(0); // interlace
    png.extend_from_slice(&png_chunk(b"IHDR", &ihdr));
    png.extend_from_slice(&png_chunk(b"IEND", &[]));
    png
}

/// Builds a valid uncompressed RGBA PNG of size `width x height`.
fn build_valid_rgba_png(width: u32, height: u32, extra_exif: Option<&[u8]>) -> Vec<u8> {
    let mut png = Vec::new();
    png.extend_from_slice(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);

    let mut ihdr = Vec::with_capacity(13);
    ihdr.extend_from_slice(&width.to_be_bytes());
    ihdr.extend_from_slice(&height.to_be_bytes());
    ihdr.push(8); // bit depth
    ihdr.push(6); // RGBA
    ihdr.push(0);
    ihdr.push(0);
    ihdr.push(0);
    png.extend_from_slice(&png_chunk(b"IHDR", &ihdr));

    if let Some(tiff_payload) = extra_exif {
        png.extend_from_slice(&png_chunk(b"eXIf", tiff_payload));
    }

    let row_bytes = 1 + (width as usize) * 4;
    let mut raw = Vec::with_capacity(row_bytes * (height as usize));
    for y in 0..height {
        raw.push(0); // filter type 0
        for x in 0..width {
            let r = ((x * 255) / width.max(1)) as u8;
            let g = ((y * 255) / height.max(1)) as u8;
            raw.extend_from_slice(&[r, g, 128, 255]);
        }
    }

    // Wrap raw scanlines in a valid zlib stream using uncompressed DEFLATE stored blocks.
    let mut zlib = Vec::new();
    zlib.push(0x78);
    zlib.push(0x01);
    let chunks: Vec<&[u8]> = raw.chunks(65_535).collect();
    for (idx, chunk) in chunks.iter().enumerate() {
        let is_last = idx + 1 == chunks.len();
        zlib.push(if is_last { 0x01 } else { 0x00 });
        let len = chunk.len() as u16;
        zlib.extend_from_slice(&len.to_le_bytes());
        zlib.extend_from_slice(&(!len).to_le_bytes());
        zlib.extend_from_slice(chunk);
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    png.extend_from_slice(&png_chunk(b"IDAT", &zlib));
    png.extend_from_slice(&png_chunk(b"IEND", &[]));
    png
}

/// Builds a minimal little-endian TIFF EXIF payload with Orientation and Make tags.
fn build_exif_tiff_payload(orientation: u16) -> Vec<u8> {
    let mut tiff = Vec::new();
    // TIFF header: "II", 42, offset to IFD0 = 8
    tiff.extend_from_slice(b"II");
    tiff.extend_from_slice(&42u16.to_le_bytes());
    tiff.extend_from_slice(&8u32.to_le_bytes());

    // IFD0: 2 entries -> Orientation (0x0112), Make (0x010F)
    tiff.extend_from_slice(&2u16.to_le_bytes());

    // Entry 1: Tag 0x010F (Make), Type 2 (ASCII), Count 10, Offset 38 (after IFD0)
    tiff.extend_from_slice(&0x010Fu16.to_le_bytes());
    tiff.extend_from_slice(&2u16.to_le_bytes());
    tiff.extend_from_slice(&10u32.to_le_bytes());
    tiff.extend_from_slice(&38u32.to_le_bytes());

    // Entry 2: Tag 0x0112 (Orientation), Type 3 (SHORT), Count 1, Value inline
    tiff.extend_from_slice(&0x0112u16.to_le_bytes());
    tiff.extend_from_slice(&3u16.to_le_bytes());
    tiff.extend_from_slice(&1u32.to_le_bytes());
    tiff.extend_from_slice(&(orientation as u32).to_le_bytes());

    // Next IFD offset = 0
    tiff.extend_from_slice(&0u32.to_le_bytes());

    // Offset 38: Make string ("SecretCam\0", 10 bytes)
    tiff.extend_from_slice(b"SecretCam\0");
    tiff
}

/// Wraps an EXIF TIFF payload into a JPEG APP1 segment (`FF E1 ...`) and injects it
/// right after SOI (`FF D8`) of a baseline JPEG.
fn inject_jpeg_app1_exif(jpeg: &[u8], orientation: u16) -> Vec<u8> {
    assert!(jpeg.starts_with(&[0xFF, 0xD8]));
    let tiff = build_exif_tiff_payload(orientation);
    let mut app1_body = Vec::with_capacity(6 + tiff.len());
    app1_body.extend_from_slice(b"Exif\0\0");
    app1_body.extend_from_slice(&tiff);
    let seg_len = (app1_body.len() + 2) as u16;

    let mut out = Vec::with_capacity(jpeg.len() + app1_body.len() + 4);
    out.extend_from_slice(&jpeg[..2]);
    out.push(0xFF);
    out.push(0xE1);
    out.extend_from_slice(&seg_len.to_be_bytes());
    out.extend_from_slice(&app1_body);
    out.extend_from_slice(&jpeg[2..]);
    out
}

/// Minimal valid 16x8 baseline grayscale JPEG (JFIF) constructed cleanly.
fn minimal_16x8_jpeg() -> Vec<u8> {
    // 16x8 grayscale (2 horizontal 8x8 MCUs, 1 vertical MCU), DC-only all-zero AC.
    let mut jpeg = Vec::new();
    // SOI
    jpeg.extend_from_slice(&[0xFF, 0xD8]);
    // DQT (table 0, all 1s)
    jpeg.extend_from_slice(&[0xFF, 0xDB, 0x00, 0x43, 0x00]);
    jpeg.extend_from_slice(&[1u8; 64]);
    // SOF0: precision=8, height=8, width=16, components=1 (id=1, HV=0x11, qt=0)
    jpeg.extend_from_slice(&[
        0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x08, 0x00, 0x10, 0x01, 0x01, 0x11, 0x00,
    ]);
    // DHT DC table 0: 1 symbol (code 0 -> val 0)
    jpeg.extend_from_slice(&[
        0xFF, 0xC4, 0x00, 0x14, 0x00, // class 0, id 0
        0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, // counts
        0x00, // value 0
    ]);
    // DHT AC table 0: 1 symbol (code 0 -> EOB 0x00)
    jpeg.extend_from_slice(&[
        0xFF, 0xC4, 0x00, 0x14, 0x10, // class 1, id 0
        0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, // counts
        0x00, // EOB
    ]);
    // SOS: 1 component (id=1, DC=0/AC=0), Ss=0, Se=63, AhAl=0
    jpeg.extend_from_slice(&[
        0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00,
    ]);
    // Scan data for 2 MCUs: each MCU = DC code `0` (1 bit) + AC EOB `0` (1 bit) => `00` twice = `0000` + pad `1111` = 0x0F
    jpeg.push(0x0F);
    // EOI
    jpeg.extend_from_slice(&[0xFF, 0xD9]);
    jpeg
}

#[test]
fn magic_bytes_rejects_spoofed_active_content_even_with_png_extension() {
    let cases: &[(&[u8], Option<&str>)] = &[
        (
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>",
            Some("avatar.png"),
        ),
        (
            b"  \t\r\n<?XML version=\"1.0\"?><svg/>",
            Some("logo.png"),
        ),
        (
            b"\xEF\xBB\xBF<!DOCTYPE html><html><body>xss</body></html>",
            Some("photo.jpg"),
        ),
        (
            b"  <HtMl><Body><sCrIpT>alert(1)</sCrIpT></Body></HtMl>",
            Some("banner.webp"),
        ),
        (b"<script>fetch('/steal')</script>", Some("image.png")),
        (b"console.log('xss')", Some("script.js")),
        (b"plain unknown text", None),
    ];

    for (bytes, hint) in cases {
        let detected = detect_magic_bytes(bytes, *hint);
        assert_eq!(
            detected,
            SafeMediaType::UnsafeOrUnknown,
            "expected UnsafeOrUnknown for hint={hint:?}"
        );
        assert!(!detected.is_raster_image());
        assert!(!detected.is_safe_inline());
        assert_eq!(detected.content_type(), "application/octet-stream");
    }
}

#[test]
fn magic_bytes_classifies_real_image_and_video_formats() {
    let jpeg = detect_magic_bytes(&[0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10], Some("a.jpg"));
    assert_eq!(jpeg, SafeMediaType::Jpeg);
    assert_eq!(jpeg.content_type(), "image/jpeg");
    assert!(jpeg.is_raster_image());
    assert!(jpeg.is_safe_inline());

    let png = detect_magic_bytes(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0], None);
    assert_eq!(png, SafeMediaType::Png);
    assert_eq!(png.content_type(), "image/png");
    assert!(png.is_raster_image());
    assert!(png.is_safe_inline());

    let gif = detect_magic_bytes(b"GIF89a\x01\x00\x01\x00", Some("anim.gif"));
    assert_eq!(gif, SafeMediaType::Gif);
    assert_eq!(gif.content_type(), "image/gif");
    assert!(gif.is_raster_image());

    let webp = detect_magic_bytes(b"RIFF\x24\x00\x00\x00WEBPVP8 ", None);
    assert_eq!(webp, SafeMediaType::Webp);
    assert_eq!(webp.content_type(), "image/webp");
    assert!(webp.is_raster_image());

    let avif = detect_magic_bytes(b"\x00\x00\x00\x1cftypavif\x00\x00\x00\x00", None);
    assert_eq!(avif, SafeMediaType::Avif);
    assert_eq!(avif.content_type(), "image/avif");
    assert!(avif.is_raster_image());

    let mp4 = detect_magic_bytes(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00", Some("clip.mp4"));
    assert_eq!(mp4, SafeMediaType::Mp4);
    assert_eq!(mp4.content_type(), "video/mp4");
    assert!(!mp4.is_raster_image());
    assert!(mp4.is_safe_inline());

    let webm = detect_magic_bytes(
        &[0x1A, 0x45, 0xDF, 0xA3, 0x9F, 0x42, 0x82, 0x84, b'w', b'e', b'b', b'm'],
        Some("clip.webm"),
    );
    assert_eq!(webm, SafeMediaType::Webm);
    assert_eq!(webm.content_type(), "video/webm");
    assert!(!webm.is_raster_image());
    assert!(webm.is_safe_inline());

    let m3u8 = detect_magic_bytes(b"#EXTM3U\n#EXT-X-VERSION:3\n", Some("master.m3u8"));
    assert_eq!(m3u8, SafeMediaType::HlsPlaylist);
    assert_eq!(m3u8.content_type(), "application/vnd.apple.mpegurl");
    assert!(!m3u8.is_raster_image());
    assert!(m3u8.is_safe_inline());

    let ts = detect_magic_bytes(&[0x47, 0x40, 0x00, 0x10], Some("seg_0001.ts"));
    assert_eq!(ts, SafeMediaType::HlsSegment);
    assert_eq!(ts.content_type(), "video/mp2t");
    assert!(!ts.is_raster_image());
    assert!(ts.is_safe_inline());
}

#[test]
fn decompression_bomb_rejected_before_pixel_allocation() {
    let bomb_png = build_ihdr_bomb_png(30_000, 30_000);
    assert!(bomb_png.len() < 128, "bomb header must stay tiny");

    let ops = TransformOps {
        w: Some(200),
        h: Some(200),
        fit: FitMode::Cover,
        q: 80,
        f: OutputFormat::Webp,
    };

    let err = transform_image(&bomb_png, &ops, &default_limits())
        .expect_err("30000x30000 PNG must be rejected before pixel allocation");
    assert!(
        matches!(err, MediaError::PayloadTooLarge(_)),
        "expected PayloadTooLarge, got {err:?}"
    );
}

#[test]
fn transform_rejects_svg_spoofed_as_image_and_oversized_input() {
    let svg = b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>";
    let ops = TransformOps {
        w: Some(100),
        h: Some(100),
        fit: FitMode::Cover,
        q: 80,
        f: OutputFormat::Webp,
    };
    let err = transform_image(svg, &ops, &default_limits())
        .expect_err("SVG must fail magic-byte raster check");
    assert!(matches!(err, MediaError::UnsupportedMediaType(_)));

    let valid_png = build_valid_rgba_png(32, 32, None);
    let tiny_limit = TransformLimits {
        max_input_bytes: 16,
        max_source_pixels: 100_000_000,
        max_output_dim: 4096,
    };
    let size_err = transform_image(&valid_png, &ops, &tiny_limit)
        .expect_err("input exceeding max_input_bytes must fail");
    assert!(matches!(size_err, MediaError::PayloadTooLarge(_)));
}

#[test]
fn transform_cover_inside_contain_and_formats() {
    let src_png = build_valid_rgba_png(400, 200, None);

    // Cover 200x200 -> WebP
    let cover_webp = transform_image(
        &src_png,
        &TransformOps {
            w: Some(200),
            h: Some(200),
            fit: FitMode::Cover,
            q: 80,
            f: OutputFormat::Webp,
        },
        &default_limits(),
    )
    .expect("cover webp");
    assert_eq!(cover_webp.width, 200);
    assert_eq!(cover_webp.height, 200);
    assert_eq!(cover_webp.content_type, "image/webp");
    assert_eq!(
        detect_magic_bytes(&cover_webp.bytes, None),
        SafeMediaType::Webp
    );

    // Inside w=100 -> JPEG 100x50
    let inside_jpeg = transform_image(
        &src_png,
        &TransformOps {
            w: Some(100),
            h: None,
            fit: FitMode::Inside,
            q: 82,
            f: OutputFormat::Jpeg,
        },
        &default_limits(),
    )
    .expect("inside jpeg");
    assert_eq!(inside_jpeg.width, 100);
    assert_eq!(inside_jpeg.height, 50);
    assert_eq!(inside_jpeg.content_type, "image/jpeg");
    assert_eq!(
        detect_magic_bytes(&inside_jpeg.bytes, None),
        SafeMediaType::Jpeg
    );

    // Contain 100x100 -> PNG 100x100
    let contain_png = transform_image(
        &src_png,
        &TransformOps {
            w: Some(100),
            h: Some(100),
            fit: FitMode::Contain,
            q: 85,
            f: OutputFormat::Png,
        },
        &default_limits(),
    )
    .expect("contain png");
    assert_eq!(contain_png.width, 100);
    assert_eq!(contain_png.height, 100);
    assert_eq!(contain_png.content_type, "image/png");
    assert_eq!(
        detect_magic_bytes(&contain_png.bytes, None),
        SafeMediaType::Png
    );

    // AVIF output 64x64
    let avif_out = transform_image(
        &src_png,
        &TransformOps {
            w: Some(64),
            h: Some(64),
            fit: FitMode::Cover,
            q: 70,
            f: OutputFormat::Avif,
        },
        &default_limits(),
    )
    .expect("cover avif");
    assert_eq!(avif_out.width, 64);
    assert_eq!(avif_out.height, 64);
    assert_eq!(avif_out.content_type, "image/avif");
    assert_eq!(
        detect_magic_bytes(&avif_out.bytes, None),
        SafeMediaType::Avif
    );
}

#[test]
fn transform_applies_exif_orientation_and_strips_all_exif_metadata() {
    // 16x8 JPEG with EXIF Orientation=6 (Rotate 90 CW -> 8x16) and Make="SecretCam"
    let base_jpeg = minimal_16x8_jpeg();
    let exif_jpeg = inject_jpeg_app1_exif(&base_jpeg, 6);
    assert!(exif_jpeg.windows(9).any(|w| w == b"SecretCam"));

    let out_jpeg = transform_image(
        &exif_jpeg,
        &TransformOps {
            w: None,
            h: None,
            fit: FitMode::Inside,
            q: 85,
            f: OutputFormat::Jpeg,
        },
        &default_limits(),
    )
    .expect("jpeg transform with exif orientation");

    assert_eq!(out_jpeg.width, 8);
    assert_eq!(out_jpeg.height, 16);
    assert_eq!(out_jpeg.content_type, "image/jpeg");
    assert!(
        !out_jpeg.bytes.windows(4).any(|w| w == b"Exif"),
        "output JPEG must not contain Exif header"
    );
    assert!(
        !out_jpeg.bytes.windows(9).any(|w| w == b"SecretCam"),
        "output JPEG must not leak EXIF Make metadata"
    );
    assert!(
        !out_jpeg.bytes.windows(2).any(|w| w == [0xFF, 0xE1]),
        "output JPEG must not contain APP1 marker"
    );

    // Also verify PNG eXIf chunk with Orientation=6 is applied and stripped
    let exif_tiff = build_exif_tiff_payload(6);
    let exif_png = build_valid_rgba_png(40, 20, Some(&exif_tiff));
    let out_png = transform_image(
        &exif_png,
        &TransformOps {
            w: None,
            h: None,
            fit: FitMode::Inside,
            q: 85,
            f: OutputFormat::Png,
        },
        &default_limits(),
    )
    .expect("png transform with exif orientation");
    assert_eq!(out_png.width, 20);
    assert_eq!(out_png.height, 40);
    assert!(
        !out_png.bytes.windows(4).any(|w| w == b"eXIf"),
        "output PNG must not contain eXIf chunk"
    );
    assert!(
        !out_png.bytes.windows(9).any(|w| w == b"SecretCam"),
        "output PNG must not leak EXIF Make metadata"
    );
}

#[test]
fn single_dimension_resize_enforces_max_output_dim() {
    // 16x1000 extreme-aspect-ratio valid PNG (only 16k pixels, well under max_source_pixels).
    let tall_png = build_valid_rgba_png(16, 1000, None);
    let limits = TransformLimits {
        max_input_bytes: 50 * 1024 * 1024,
        max_source_pixels: 100_000_000,
        max_output_dim: 256,
    };

    // Cover with single-dimension w=256 would compute h=16000 without max_output_dim clamping.
    let cover_w = transform_image(
        &tall_png,
        &TransformOps {
            w: Some(256),
            h: None,
            fit: FitMode::Cover,
            q: 80,
            f: OutputFormat::Png,
        },
        &limits,
    )
    .expect("single-dim cover w=256 should clamp proportionally within max_output_dim");
    assert!(cover_w.width >= 1 && cover_w.width <= limits.max_output_dim);
    assert!(cover_w.height >= 1 && cover_w.height <= limits.max_output_dim);
    assert_eq!(cover_w.height, 256);

    // Inside with single-dimension w=16 would preserve 16x1000 exceeding max_output_dim=256.
    let inside_w = transform_image(
        &tall_png,
        &TransformOps {
            w: Some(16),
            h: None,
            fit: FitMode::Inside,
            q: 80,
            f: OutputFormat::Png,
        },
        &limits,
    )
    .expect("single-dim inside w=16 should clamp tall image within max_output_dim");
    assert!(inside_w.width >= 1 && inside_w.width <= limits.max_output_dim);
    assert!(inside_w.height >= 1 && inside_w.height <= limits.max_output_dim);
    assert_eq!(inside_w.height, 256);

    // Wide 1000x16 PNG with single-dimension h=256 (Cover) and h=16 (Inside).
    let wide_png = build_valid_rgba_png(1000, 16, None);
    let cover_h = transform_image(
        &wide_png,
        &TransformOps {
            w: None,
            h: Some(256),
            fit: FitMode::Cover,
            q: 80,
            f: OutputFormat::Png,
        },
        &limits,
    )
    .expect("single-dim cover h=256 should clamp proportionally within max_output_dim");
    assert!(cover_h.width >= 1 && cover_h.width <= limits.max_output_dim);
    assert!(cover_h.height >= 1 && cover_h.height <= limits.max_output_dim);
    assert_eq!(cover_h.width, 256);

    let inside_h = transform_image(
        &wide_png,
        &TransformOps {
            w: None,
            h: Some(16),
            fit: FitMode::Inside,
            q: 80,
            f: OutputFormat::Png,
        },
        &limits,
    )
    .expect("single-dim inside h=16 should clamp wide image within max_output_dim");
    assert!(inside_h.width >= 1 && inside_h.width <= limits.max_output_dim);
    assert!(inside_h.height >= 1 && inside_h.height <= limits.max_output_dim);
    assert_eq!(inside_h.width, 256);
}

#[test]
fn disk_lru_cache_stores_evicts_lru_and_isolates_keys() {
    let k1 = DiskLruCache::build_key("bucket-a", "img.png", "etag-1", "thumb");
    let k2 = DiskLruCache::build_key("bucket-a", "img.png", "etag-2", "thumb");
    let k3 = DiskLruCache::build_key("bucket-a", "img.png", "etag-1", "md");
    let k4 = DiskLruCache::build_key("bucket-a:img.png", "x", "etag-1", "thumb");
    let k5 = DiskLruCache::build_key("bucket-a", "img.png:x", "etag-1", "thumb");
    assert_eq!(k1.len(), 64);
    assert_ne!(k1, k2, "etag change must alter cache key");
    assert_ne!(k1, k3, "ops change must alter cache key");
    assert_ne!(k4, k5, "length-prefixed key fields must prevent collisions");

    let dir = tempdir().expect("tempdir");
    // Entry overhead + 200B payload: allow ~2 entries, evict on 3rd.
    // Use generous per-entry cap so 2 entries fit and 3 exceed max_bytes.
    let entry_payload = vec![0xABu8; 200];
    let cache_probe = DiskLruCache::new(Some(dir.path().to_path_buf()), 10_000);
    cache_probe
        .put(&k1, "image/webp", &entry_payload)
        .expect("put probe");
    let single_file_size = fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .map(|e| e.metadata().unwrap().len())
        .sum::<u64>();
    assert!(single_file_size >= 200);

    let dir2 = tempdir().expect("tempdir 2");
    let max_bytes = single_file_size * 2 + 10;
    let cache = DiskLruCache::new(Some(dir2.path().to_path_buf()), max_bytes);

    cache.put(&k1, "image/webp", &entry_payload).expect("put k1");
    cache.put(&k2, "image/jpeg", &entry_payload).expect("put k2");

    // Touch k1 so k2 becomes least-recently-used.
    let hit1 = cache.get(&k1).expect("get k1").expect("k1 present");
    assert_eq!(hit1.content_type, "image/webp");
    assert_eq!(hit1.bytes.as_ref(), entry_payload.as_slice());

    // Inserting k3 exceeds max_bytes -> k2 must be evicted, k1 and k3 kept.
    cache.put(&k3, "image/png", &entry_payload).expect("put k3");
    assert!(cache.get(&k2).expect("get k2").is_none(), "k2 should be evicted");
    assert!(cache.get(&k1).expect("get k1").is_some(), "k1 should remain");
    assert!(cache.get(&k3).expect("get k3").is_some(), "k3 should remain");

    // Disabled cache when dir is None or max_bytes == 0
    let disabled_none = DiskLruCache::new(None, 1024);
    disabled_none.put(&k1, "image/webp", b"abc").expect("disabled put");
    assert!(disabled_none.get(&k1).expect("disabled get").is_none());

    let dir3 = tempdir().expect("tempdir 3");
    let disabled_zero = DiskLruCache::new(Some(dir3.path().to_path_buf()), 0);
    disabled_zero.put(&k1, "image/webp", b"abc").expect("disabled zero put");
    assert!(disabled_zero.get(&k1).expect("disabled zero get").is_none());
    assert_eq!(fs::read_dir(dir3.path()).unwrap().count(), 0);
}
