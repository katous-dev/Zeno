use std::io::Cursor;

use bytes::Bytes;
use fast_image_resize::images::Image;
use fast_image_resize::{FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::codecs::gif::GifEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{
    DynamicImage, ExtendedColorType, Frame, ImageEncoder, ImageFormat, ImageReader, Limits,
    RgbaImage,
};
use rgb::FromSlice;

use crate::config::AppConfig;
use crate::crypto::{FitMode, OutputFormat, TransformOps};
use crate::error::MediaError;
use crate::magic::{detect_magic_bytes, SafeMediaType};

/// Resource bounds enforced before and during image decoding and resizing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransformLimits {
    pub max_input_bytes: u64,
    pub max_source_pixels: u64,
    pub max_output_dim: u32,
}

impl Default for TransformLimits {
    fn default() -> Self {
        Self {
            max_input_bytes: 50 * 1024 * 1024,
            max_source_pixels: 100_000_000,
            max_output_dim: 4096,
        }
    }
}

impl TransformLimits {
    /// Builds transform safety limits from `AppConfig`.
    pub fn from_app_config(cfg: &AppConfig) -> Self {
        Self {
            max_input_bytes: cfg.max_input_bytes,
            max_source_pixels: cfg.max_source_pixels,
            max_output_dim: cfg.max_output_dim,
        }
    }
}

/// Output bytes, MIME type, and dimensions produced by `transform_image`.
#[derive(Debug, Clone)]
pub struct TransformedImage {
    pub bytes: Bytes,
    pub content_type: &'static str,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Copy)]
enum ResolvedOutput {
    Webp,
    Avif,
    Jpeg,
    Png,
    Gif,
}

#[derive(Debug, Clone, Copy)]
struct ResizePlan {
    crop: Option<(u32, u32, u32, u32)>,
    resize_w: u32,
    resize_h: u32,
    canvas_w: u32,
    canvas_h: u32,
}

/// Safely validates magic bytes and header dimensions before decoding, applies EXIF
/// orientation, resizes according to `FitMode`, and freshly encodes without any EXIF/XMP/GPS metadata.
pub fn transform_image(
    input: &[u8],
    ops: &TransformOps,
    limits: &TransformLimits,
) -> Result<TransformedImage, MediaError> {
    if (input.len() as u64) > limits.max_input_bytes {
        return Err(MediaError::PayloadTooLarge(format!(
            "input payload {} bytes exceeds max_input_bytes {}",
            input.len(),
            limits.max_input_bytes
        )));
    }

    validate_ops(ops, limits.max_output_dim)?;

    let media_type = detect_magic_bytes(input, None);
    if !media_type.is_raster_image() {
        return Err(MediaError::UnsupportedMediaType(format!(
            "source object is not a supported raster image (detected {})",
            media_type.content_type()
        )));
    }

    let img_format = match media_type {
        SafeMediaType::Jpeg => ImageFormat::Jpeg,
        SafeMediaType::Png => ImageFormat::Png,
        SafeMediaType::Webp => ImageFormat::WebP,
        SafeMediaType::Gif => ImageFormat::Gif,
        SafeMediaType::Avif => {
            return Err(MediaError::UnsupportedMediaType(
                "AVIF input decoding is not supported without native libdav1d".to_string(),
            ));
        }
        _ => unreachable!("is_raster_image already filtered"),
    };

    let mut decoder_limits = Limits::default();
    let max_dim_bound = limits.max_source_pixels.min(u32::MAX as u64) as u32;
    decoder_limits.max_image_width = Some(max_dim_bound);
    decoder_limits.max_image_height = Some(max_dim_bound);
    decoder_limits.max_alloc = Some(
        limits
            .max_source_pixels
            .saturating_mul(4)
            .saturating_add(16 * 1024 * 1024),
    );

    // Pre-decode header check (decompression bomb guard) before any pixel buffer allocation.
    let (header_w, header_h) =
        read_header_dimensions(input, media_type, img_format, &decoder_limits)?;

    if header_w == 0 || header_h == 0 {
        return Err(MediaError::UnsupportedMediaType(
            "image header reported zero dimension".to_string(),
        ));
    }

    let _memory = DecodeBudget::reserve(header_w, header_h, limits.max_output_dim, input.len())?;
    let source_pixels = (header_w as u64).saturating_mul(header_h as u64);
    if source_pixels > limits.max_source_pixels {
        return Err(MediaError::PayloadTooLarge(format!(
            "source image {header_w}x{header_h} ({source_pixels} pixels) exceeds max_source_pixels {}",
            limits.max_source_pixels
        )));
    }

    let exif_orientation = read_exif_orientation(input);

    let mut decode_reader = ImageReader::with_format(Cursor::new(input), img_format);
    decode_reader.limits(decoder_limits);
    let decoded = decode_reader.decode().map_err(map_image_error)?;

    let oriented = apply_exif_orientation(decoded, exif_orientation);
    let src_w = oriented.width();
    let src_h = oriented.height();
    let src_rgba = oriented.into_rgba8();

    let plan = compute_resize_plan(src_w, src_h, ops, limits.max_output_dim);
    let canvas_rgba = execute_resize(src_w, src_h, src_rgba.into_raw(), &plan)?;

    let out_fmt = resolve_output_format(ops.f, media_type);
    let (encoded, content_type) =
        encode_stripped(&canvas_rgba, plan.canvas_w, plan.canvas_h, ops.q, out_fmt)?;

    Ok(TransformedImage {
        bytes: Bytes::from(encoded),
        content_type,
        width: plan.canvas_w,
        height: plan.canvas_h,
    })
}

fn read_header_dimensions(
    input: &[u8],
    media_type: SafeMediaType,
    img_format: ImageFormat,
    decoder_limits: &Limits,
) -> Result<(u32, u32), MediaError> {
    if media_type == SafeMediaType::Png
        && input.len() >= 24
        && input.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        && &input[12..16] == b"IHDR"
    {
        let ihdr_len = u32::from_be_bytes([input[8], input[9], input[10], input[11]]);
        if ihdr_len == 13 {
            let w = u32::from_be_bytes([input[16], input[17], input[18], input[19]]);
            let h = u32::from_be_bytes([input[20], input[21], input[22], input[23]]);
            return Ok((w, h));
        }
    }

    let mut dim_reader = ImageReader::with_format(Cursor::new(input), img_format);
    dim_reader.limits(decoder_limits.clone());
    dim_reader.into_dimensions().map_err(map_image_error)
}

fn map_image_error(err: image::ImageError) -> MediaError {
    match err {
        image::ImageError::Limits(limit_err) => {
            MediaError::PayloadTooLarge(format!("image exceeds decoder limits: {limit_err}"))
        }
        other => MediaError::UnsupportedMediaType(format!("invalid or unsupported image: {other}")),
    }
}

fn validate_ops(ops: &TransformOps, max_output_dim: u32) -> Result<(), MediaError> {
    if max_output_dim == 0 {
        return Err(MediaError::Config(
            "max_output_dim must be at least 1".to_string(),
        ));
    }
    for (label, dim) in [("w", ops.w), ("h", ops.h)] {
        if let Some(v) = dim {
            if v == 0 || v > max_output_dim {
                return Err(MediaError::InvalidOps(format!(
                    "dimension {label}={v} out of bounds (1..={max_output_dim})"
                )));
            }
        }
    }
    if !(1..=95).contains(&ops.q) {
        return Err(MediaError::InvalidOps(format!(
            "quality q={} out of bounds (1..=95)",
            ops.q
        )));
    }
    Ok(())
}

fn read_exif_orientation(input: &[u8]) -> u16 {
    let Ok(exif) = exif::Reader::new().read_from_container(&mut Cursor::new(input)) else {
        return 1;
    };
    let Some(field) = exif.get_field(exif::Tag::Orientation, exif::In::PRIMARY) else {
        return 1;
    };
    match field.value.get_uint(0) {
        Some(v @ 1..=8) => v as u16,
        _ => 1,
    }
}

fn apply_exif_orientation(img: DynamicImage, orientation: u16) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

fn compute_resize_plan(
    src_w: u32,
    src_h: u32,
    ops: &TransformOps,
    max_output_dim: u32,
) -> ResizePlan {
    match (ops.fit, ops.w, ops.h) {
        // Explicit Cover box: center-crop source aspect ratio and resize to exact w x h.
        (FitMode::Cover, Some(tw), Some(th)) => {
            let (crop_w, crop_h, crop_x, crop_y) =
                if (src_w as u64) * (th as u64) > (tw as u64) * (src_h as u64) {
                    let cw = (((src_h as f64) * (tw as f64)) / (th as f64))
                        .round()
                        .clamp(1.0, src_w as f64) as u32;
                    (cw, src_h, (src_w - cw) / 2, 0)
                } else {
                    let ch = (((src_w as f64) * (th as f64)) / (tw as f64))
                        .round()
                        .clamp(1.0, src_h as f64) as u32;
                    (src_w, ch, 0, (src_h - ch) / 2)
                };
            ResizePlan {
                crop: Some((crop_x, crop_y, crop_w, crop_h)),
                resize_w: tw,
                resize_h: th,
                canvas_w: tw,
                canvas_h: th,
            }
        }
        // Explicit Contain box: scale proportionally into w x h and center on exact w x h canvas.
        (FitMode::Contain, Some(tw), Some(th)) => {
            let (fit_w, fit_h) =
                scale_proportional(src_w, src_h, Some(tw), Some(th), true, max_output_dim);
            ResizePlan {
                crop: None,
                resize_w: fit_w,
                resize_h: fit_h,
                canvas_w: tw,
                canvas_h: th,
            }
        }
        // Inside (or single-dimension / no-dimension Cover/Contain): preserve aspect ratio
        // without padding while clamping both output dimensions strictly to 1..=max_output_dim.
        (fit, w, h) => {
            let allow_upscale = !matches!(fit, FitMode::Inside) && (w.is_some() || h.is_some());
            let (rw, rh) = scale_proportional(src_w, src_h, w, h, allow_upscale, max_output_dim);
            ResizePlan {
                crop: None,
                resize_w: rw,
                resize_h: rh,
                canvas_w: rw,
                canvas_h: rh,
            }
        }
    }
}

fn scale_proportional(
    src_w: u32,
    src_h: u32,
    target_w: Option<u32>,
    target_h: Option<u32>,
    allow_upscale: bool,
    max_output_dim: u32,
) -> (u32, u32) {
    let bound_w = target_w.unwrap_or(max_output_dim).min(max_output_dim);
    let bound_h = target_h.unwrap_or(max_output_dim).min(max_output_dim);
    let max_scale = (bound_w as f64 / src_w as f64).min(bound_h as f64 / src_h as f64);

    let desired_scale = match (target_w, target_h) {
        (Some(w), Some(h)) => (w as f64 / src_w as f64).min(h as f64 / src_h as f64),
        (Some(w), None) => w as f64 / src_w as f64,
        (None, Some(h)) => h as f64 / src_h as f64,
        (None, None) => 1.0,
    };

    let uncapped_scale = if allow_upscale {
        desired_scale
    } else {
        desired_scale.min(1.0)
    };
    let scale = uncapped_scale.min(max_scale);

    let out_w = ((src_w as f64) * scale).round().clamp(1.0, bound_w as f64) as u32;
    let out_h = ((src_h as f64) * scale).round().clamp(1.0, bound_h as f64) as u32;
    (out_w, out_h)
}

fn execute_resize(
    src_w: u32,
    src_h: u32,
    src_rgba: Vec<u8>,
    plan: &ResizePlan,
) -> Result<Vec<u8>, MediaError> {
    let resized = if plan.crop.is_none() && plan.resize_w == src_w && plan.resize_h == src_h {
        src_rgba
    } else {
        let mut src_buf = src_rgba;
        let src_img = Image::from_slice_u8(src_w, src_h, &mut src_buf, PixelType::U8x4)
            .map_err(|e| MediaError::Internal(format!("invalid source image buffer: {e}")))?;

        let mut dst_img = Image::new(plan.resize_w, plan.resize_h, PixelType::U8x4);
        let mut resize_opts =
            ResizeOptions::new().resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
        if let Some((cx, cy, cw, ch)) = plan.crop {
            resize_opts = resize_opts.crop(cx as f64, cy as f64, cw as f64, ch as f64);
        }

        let mut resizer = Resizer::new();
        resizer
            .resize(&src_img, &mut dst_img, &resize_opts)
            .map_err(|e| MediaError::Internal(format!("image resize failed: {e}")))?;

        dst_img.into_vec()
    };

    if plan.resize_w == plan.canvas_w && plan.resize_h == plan.canvas_h {
        return Ok(resized);
    }

    // Center resized image on transparent RGBA canvas for Contain letterboxing.
    let mut canvas = vec![0u8; (plan.canvas_w as usize) * (plan.canvas_h as usize) * 4];
    let offset_x = ((plan.canvas_w - plan.resize_w) / 2) as usize;
    let offset_y = ((plan.canvas_h - plan.resize_h) / 2) as usize;
    let src_stride = (plan.resize_w as usize) * 4;
    let dst_stride = (plan.canvas_w as usize) * 4;

    for row in 0..(plan.resize_h as usize) {
        let src_start = row * src_stride;
        let dst_start = (offset_y + row) * dst_stride + offset_x * 4;
        canvas[dst_start..dst_start + src_stride]
            .copy_from_slice(&resized[src_start..src_start + src_stride]);
    }

    Ok(canvas)
}

fn resolve_output_format(requested: OutputFormat, source: SafeMediaType) -> ResolvedOutput {
    match requested {
        OutputFormat::Webp => ResolvedOutput::Webp,
        OutputFormat::Avif => ResolvedOutput::Avif,
        OutputFormat::Jpeg => ResolvedOutput::Jpeg,
        OutputFormat::Png => ResolvedOutput::Png,
        OutputFormat::Orig => match source {
            SafeMediaType::Jpeg => ResolvedOutput::Jpeg,
            SafeMediaType::Png => ResolvedOutput::Png,
            SafeMediaType::Webp => ResolvedOutput::Webp,
            SafeMediaType::Avif => ResolvedOutput::Avif,
            SafeMediaType::Gif => ResolvedOutput::Gif,
            _ => ResolvedOutput::Png,
        },
    }
}

fn encode_stripped(
    rgba: &[u8],
    width: u32,
    height: u32,
    quality: u8,
    format: ResolvedOutput,
) -> Result<(Vec<u8>, &'static str), MediaError> {
    match format {
        ResolvedOutput::Webp => {
            let mem = webp::Encoder::from_rgba(rgba, width, height).encode(quality as f32);
            Ok((mem.to_vec(), "image/webp"))
        }
        ResolvedOutput::Avif => {
            let pixels = rgba.as_rgba();
            let res = ravif::Encoder::new()
                .with_quality(quality as f32)
                .with_speed(6)
                .encode_rgba(ravif::Img::new(pixels, width as usize, height as usize))
                .map_err(|e| MediaError::Internal(format!("AVIF encode failed: {e}")))?;
            Ok((res.avif_file, "image/avif"))
        }
        ResolvedOutput::Jpeg => {
            let rgb = flatten_rgba_to_rgb(rgba);
            let mut buf = Vec::new();
            let encoder = JpegEncoder::new_with_quality(&mut buf, quality);
            encoder
                .write_image(&rgb, width, height, ExtendedColorType::Rgb8)
                .map_err(|e| MediaError::Internal(format!("JPEG encode failed: {e}")))?;
            Ok((buf, "image/jpeg"))
        }
        ResolvedOutput::Png => {
            let mut buf = Vec::new();
            let encoder = PngEncoder::new(&mut buf);
            encoder
                .write_image(rgba, width, height, ExtendedColorType::Rgba8)
                .map_err(|e| MediaError::Internal(format!("PNG encode failed: {e}")))?;
            Ok((buf, "image/png"))
        }
        ResolvedOutput::Gif => {
            let rgba_img = RgbaImage::from_raw(width, height, rgba.to_vec())
                .ok_or_else(|| MediaError::Internal("invalid RGBA buffer for GIF".to_string()))?;
            let mut buf = Vec::new();
            {
                let mut encoder = GifEncoder::new(&mut buf);
                encoder
                    .encode_frame(Frame::new(rgba_img))
                    .map_err(|e| MediaError::Internal(format!("GIF encode failed: {e}")))?;
            }
            Ok((buf, "image/gif"))
        }
    }
}

fn flatten_rgba_to_rgb(rgba: &[u8]) -> Vec<u8> {
    let mut rgb = Vec::with_capacity((rgba.len() / 4) * 3);
    for px in rgba.chunks_exact(4) {
        let a = px[3] as u16;
        if a == 255 {
            rgb.extend_from_slice(&px[..3]);
        } else if a == 0 {
            rgb.extend_from_slice(&[0, 0, 0]);
        } else {
            rgb.push(((px[0] as u16 * a) / 255) as u8);
            rgb.push(((px[1] as u16 * a) / 255) as u8);
            rgb.push(((px[2] as u16 * a) / 255) as u8);
        }
    }
    rgb
}

static DECODE_BYTES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
struct DecodeBudget(u64);
impl DecodeBudget {
    fn reserve(width: u32, height: u32, out: u32, input: usize) -> Result<Self, MediaError> {
        use std::sync::atomic::Ordering;
        let bytes = (width as u64 * height as u64)
            .saturating_mul(16)
            .saturating_add((out as u64 * out as u64).saturating_mul(8))
            .saturating_add(input as u64);
        #[allow(deprecated)]
        DECODE_BYTES
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                n.checked_add(bytes).filter(|v| *v <= 768 * 1024 * 1024)
            })
            .map_err(|_| MediaError::PayloadTooLarge("aggregate decode budget exceeded".into()))?;
        Ok(Self(bytes))
    }
}
impl Drop for DecodeBudget {
    fn drop(&mut self) {
        DECODE_BYTES.fetch_sub(self.0, std::sync::atomic::Ordering::AcqRel);
    }
}
#[test]
fn decode_memory_is_returned() {
    let a = DecodeBudget::reserve(5000, 5000, 2048, 0).unwrap();
    assert!(DecodeBudget::reserve(5000, 5000, 2048, 0).is_err());
    drop(a);
    assert!(DecodeBudget::reserve(5000, 5000, 2048, 0).is_ok());
    assert!(DecodeBudget::reserve(u32::MAX, u32::MAX, 0, 0).is_err());
}
