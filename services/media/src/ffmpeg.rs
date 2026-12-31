use std::path::{Path, PathBuf};

use serde::Deserialize;
use tokio::process::Command;

use crate::crypto::{FitMode, OutputFormat, TransformOps};
use crate::error::MediaError;
use crate::image_ops::{transform_image, TransformLimits};

const STANDARD_LADDER: &[(u32, u32, u32)] = &[(360, 800, 96), (720, 2800, 128), (1080, 5000, 192)];
const FALLBACK_SUB_360_VIDEO_KBPS: u32 = 500;
const FALLBACK_SUB_360_AUDIO_KBPS: u32 = 96;
const HLS_SEGMENT_SECONDS: &str = "4";
const POSTER_WEBP_QUALITY: u8 = 82;

/// Target rendition parameters for adaptive HLS encoding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenditionSpec {
    pub label: String,
    pub width: u32,
    pub height: u32,
    pub video_bitrate_kbps: u32,
    pub audio_bitrate_kbps: u32,
}

/// Probed video stream metadata from `ffprobe`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VideoMetadata {
    pub width: u32,
    pub height: u32,
    pub duration_ms: u64,
    pub has_audio: bool,
}

/// Metadata for a transcoded HLS variant playlist.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenditionArtifact {
    pub label: String,
    pub width: u32,
    pub height: u32,
    pub bitrate_kbps: u32,
    pub playlist_rel: String,
}

/// Local output file produced by `transcode_to_hls` ready to upload to S3.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GeneratedFile {
    pub rel_path: String,
    pub abs_path: PathBuf,
    pub size_bytes: u64,
    pub content_type: &'static str,
}

/// Complete output bundle of an HLS transcode + poster extraction run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HlsOutputSummary {
    pub master_playlist_rel: String,
    pub poster_rel: String,
    pub total_bytes: u64,
    pub renditions: Vec<RenditionArtifact>,
    pub files: Vec<GeneratedFile>,
}

/// Builds an adaptive HLS ladder from `[360, 720, 1080]` without ever upscaling past
/// `source_height`. If `source_height < 360`, emits a single rendition at the even-rounded
/// native source resolution.
pub fn build_hls_ladder(source_width: u32, source_height: u32) -> Vec<RenditionSpec> {
    if source_width < 2 || source_height < 2 {
        return Vec::new();
    }

    let max_even_w = make_even_floor(source_width);
    let max_even_h = make_even_floor(source_height);
    if max_even_w < 2 || max_even_h < 2 {
        return Vec::new();
    }

    let mut ladder = Vec::new();
    for &(target_h, video_kbps, audio_kbps) in STANDARD_LADDER {
        if target_h <= source_height {
            let scaled_w = if target_h == source_height {
                max_even_w
            } else {
                let raw_w = (source_width as f64) * (target_h as f64) / (source_height as f64);
                let rounded_even = ((raw_w / 2.0).round() as u32).saturating_mul(2);
                rounded_even.clamp(2, max_even_w)
            };
            ladder.push(RenditionSpec {
                label: format!("{target_h}p"),
                width: scaled_w,
                height: target_h,
                video_bitrate_kbps: video_kbps,
                audio_bitrate_kbps: audio_kbps,
            });
        }
    }

    if ladder.is_empty() {
        ladder.push(RenditionSpec {
            label: format!("{max_even_h}p"),
            width: max_even_w,
            height: max_even_h,
            video_bitrate_kbps: FALLBACK_SUB_360_VIDEO_KBPS,
            audio_bitrate_kbps: FALLBACK_SUB_360_AUDIO_KBPS,
        });
    }

    ladder
}

fn make_even_floor(val: u32) -> u32 {
    (val / 2) * 2
}

#[derive(Debug, Deserialize)]
struct FfprobeOutput {
    #[serde(default)]
    streams: Vec<FfprobeStream>,
    format: Option<FfprobeFormat>,
}

#[derive(Debug, Deserialize)]
struct FfprobeFormat {
    duration: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FfprobeStream {
    codec_type: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    duration: Option<String>,
    tags: Option<FfprobeTags>,
    #[serde(default)]
    side_data_list: Vec<FfprobeSideData>,
}

#[derive(Debug, Deserialize)]
struct FfprobeTags {
    rotate: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FfprobeSideData {
    rotation: Option<i32>,
}

/// Probes a video file using `ffprobe` and returns display dimensions, duration, and audio presence.
pub async fn probe_video(path: &Path) -> Result<VideoMetadata, MediaError> {
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        Command::new("ffprobe")
            .kill_on_drop(true)
            .stdin(std::process::Stdio::null())
            .args(["-protocol_whitelist", "file,pipe"])
            .arg("-v")
            .arg("quiet")
            .arg("-print_format")
            .arg("json")
            .arg("-show_format")
            .arg("-show_streams")
            .arg(path)
            .output(),
    )
    .await
    .map_err(|_| MediaError::Internal("probe timeout".into()))?
    .map_err(|e| MediaError::Internal(format!("failed to invoke ffprobe: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(MediaError::UnsupportedMediaType(format!(
            "ffprobe failed to inspect video: {}",
            truncate_str(stderr.trim(), 500)
        )));
    }

    let parsed: FfprobeOutput = serde_json::from_slice(&output.stdout).map_err(|e| {
        MediaError::UnsupportedMediaType(format!("invalid ffprobe JSON output: {e}"))
    })?;

    let video_stream = parsed
        .streams
        .iter()
        .find(|s| s.codec_type.as_deref() == Some("video"))
        .ok_or_else(|| MediaError::UnsupportedMediaType("no video stream found".to_string()))?;

    let raw_w = video_stream.width.unwrap_or(0);
    let raw_h = video_stream.height.unwrap_or(0);
    if raw_w == 0 || raw_h == 0 {
        return Err(MediaError::UnsupportedMediaType(
            "video stream reported zero dimensions".to_string(),
        ));
    }

    let (width, height) = if is_quarter_turn_rotated(video_stream) {
        (raw_h, raw_w)
    } else {
        (raw_w, raw_h)
    };

    let duration_sec = parsed
        .format
        .as_ref()
        .and_then(|f| f.duration.as_deref())
        .and_then(parse_positive_seconds)
        .or_else(|| {
            video_stream
                .duration
                .as_deref()
                .and_then(parse_positive_seconds)
        })
        .ok_or_else(|| {
            MediaError::UnsupportedMediaType("could not determine valid video duration".to_string())
        })?;

    let duration_ms = ((duration_sec * 1000.0).round() as u64).max(1);
    let has_audio = parsed
        .streams
        .iter()
        .any(|s| s.codec_type.as_deref() == Some("audio"));

    Ok(VideoMetadata {
        width,
        height,
        duration_ms,
        has_audio,
    })
}

fn is_quarter_turn_rotated(stream: &FfprobeStream) -> bool {
    if let Some(rot) = stream
        .tags
        .as_ref()
        .and_then(|t| t.rotate.as_deref())
        .and_then(|s| s.trim().parse::<i32>().ok())
    {
        return rot.abs() % 180 == 90;
    }
    for sd in &stream.side_data_list {
        if let Some(rot) = sd.rotation {
            if rot.abs() % 180 == 90 {
                return true;
            }
        }
    }
    false
}

fn parse_positive_seconds(raw: &str) -> Option<f64> {
    let parsed = raw.trim().parse::<f64>().ok()?;
    if parsed.is_finite() && parsed > 0.0 {
        Some(parsed)
    } else {
        None
    }
}

/// Transcodes `input` into adaptive HLS renditions (`hls/master.m3u8`, `hls/<label>/index.m3u8`,
/// `hls/<label>/seg_XXXX.ts`) and extracts `poster.webp` inside `output_dir`.
pub async fn transcode_to_hls(
    input: &Path,
    output_dir: &Path,
    ladder: &[RenditionSpec],
    metadata: &VideoMetadata,
    threads: u32,
) -> Result<HlsOutputSummary, MediaError> {
    if ladder.is_empty() {
        return Err(MediaError::InvalidOps(
            "HLS ladder must contain at least one rendition".to_string(),
        ));
    }
    if threads == 0 {
        return Err(MediaError::Config(
            "ffmpeg threads must be at least 1".to_string(),
        ));
    }

    let hls_dir = output_dir.join("hls");
    tokio::fs::create_dir_all(&hls_dir).await?;
    for spec in ladder {
        tokio::fs::create_dir_all(hls_dir.join(&spec.label)).await?;
    }

    let encoder = select_encoder().await?;
    if encoder == "libx264"
        || run_ffmpeg_hls(input, &hls_dir, ladder, metadata, threads, encoder)
            .await
            .is_err()
    {
        static CPU: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(1);
        let _slot = CPU
            .acquire()
            .await
            .map_err(|_| MediaError::Internal("encoder offline".into()))?;
        run_ffmpeg_hls(input, &hls_dir, ladder, metadata, threads, "libx264").await?;
    }

    let master_path = hls_dir.join("master.m3u8");
    let master_playlist = render_master_playlist(ladder, metadata.has_audio);
    tokio::fs::write(&master_path, master_playlist.as_bytes()).await?;

    let poster_path = output_dir.join("poster.webp");
    generate_poster_webp(input, &poster_path, metadata, threads).await?;

    collect_output_summary(output_dir, ladder, metadata.has_audio).await
}

async fn run_ffmpeg_hls(
    input: &Path,
    hls_dir: &Path,
    ladder: &[RenditionSpec],
    metadata: &VideoMetadata,
    threads: u32,
    encoder: &str,
) -> Result<(), MediaError> {
    let thread_str = threads.to_string();
    let mut cmd = ffmpeg();
    let upload = if encoder == "h264_vaapi" {
        cmd.args(["-vaapi_device", "/dev/dri/renderD128"]);
        ",format=nv12,hwupload"
    } else {
        ""
    };
    cmd.arg("-y")
        .arg("-hide_banner")
        .arg("-loglevel")
        .arg("error")
        .arg("-threads")
        .arg(&thread_str)
        .arg("-i")
        .arg(input);

    if ladder.len() > 1 {
        let mut split_labels = String::new();
        let mut scale_filters = String::new();
        for i in 0..ladder.len() {
            split_labels.push_str(&format!("[v{i}]"));
        }
        for (i, spec) in ladder.iter().enumerate() {
            if i > 0 {
                scale_filters.push(';');
            }
            scale_filters.push_str(&format!(
                "[v{i}]scale={}:{}:flags=lanczos{upload}[vout{i}]",
                spec.width, spec.height
            ));
        }
        let filter_complex = format!(
            "[0:v:0]split={}{split_labels};{scale_filters}",
            ladder.len()
        );
        cmd.arg("-filter_complex").arg(filter_complex);
    }

    for (i, spec) in ladder.iter().enumerate() {
        let rend_dir = hls_dir.join(&spec.label);
        let seg_pattern = rend_dir.join("seg_%04d.ts");
        let playlist_path = rend_dir.join("index.m3u8");

        if ladder.len() == 1 {
            cmd.arg("-map").arg("0:v:0").arg("-vf").arg(format!(
                "scale={}:{}:flags=lanczos{upload}",
                spec.width, spec.height
            ));
        } else {
            cmd.arg("-map").arg(format!("[vout{i}]"));
        }

        if metadata.has_audio {
            cmd.arg("-map").arg("0:a:0");
        }

        cmd.arg("-c:v").arg(encoder);
        if encoder == "libx264" {
            cmd.args(["-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p"]);
        } else {
            cmd.arg("-b:v").arg(format!("{}k", spec.video_bitrate_kbps));
        }
        cmd.arg("-maxrate")
            .arg(format!("{}k", spec.video_bitrate_kbps))
            .arg("-bufsize")
            .arg(format!("{}k", spec.video_bitrate_kbps.saturating_mul(2)))
            .arg("-g")
            .arg("48")
            .arg("-keyint_min")
            .arg("48")
            .arg("-sc_threshold")
            .arg("0")
            .arg("-threads")
            .arg(&thread_str);

        if metadata.has_audio {
            cmd.arg("-c:a")
                .arg("aac")
                .arg("-b:a")
                .arg(format!("{}k", spec.audio_bitrate_kbps))
                .arg("-ac")
                .arg("2");
        } else {
            cmd.arg("-an");
        }

        cmd.arg("-f")
            .arg("hls")
            .arg("-hls_time")
            .arg(HLS_SEGMENT_SECONDS)
            .arg("-hls_playlist_type")
            .arg("vod")
            .arg("-hls_flags")
            .arg("independent_segments")
            .arg("-hls_segment_filename")
            .arg(seg_pattern)
            .arg(playlist_path);
    }

    let output = tokio::time::timeout(std::time::Duration::from_secs(3600), cmd.output())
        .await
        .map_err(|_| MediaError::Internal("transcode timeout".into()))?
        .map_err(|e| MediaError::Internal(format!("failed to invoke ffmpeg: {e}")))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(MediaError::Internal(format!(
            "ffmpeg HLS transcode failed ({}): {}",
            output.status,
            truncate_str(stderr.trim(), 1000)
        )));
    }

    Ok(())
}

fn render_master_playlist(ladder: &[RenditionSpec], has_audio: bool) -> String {
    let mut out = String::from("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n");
    for spec in ladder {
        let total_kbps = spec.video_bitrate_kbps
            + if has_audio {
                spec.audio_bitrate_kbps
            } else {
                0
            };
        let bandwidth_bps = total_kbps.saturating_mul(1000);
        out.push_str(&format!(
            "#EXT-X-STREAM-INF:BANDWIDTH={bandwidth_bps},RESOLUTION={}x{}\n{}/index.m3u8\n",
            spec.width, spec.height, spec.label
        ));
    }
    out
}

async fn generate_poster_webp(
    input: &Path,
    dest_webp: &Path,
    metadata: &VideoMetadata,
    threads: u32,
) -> Result<(), MediaError> {
    let seek_candidates: &[&str] = if metadata.duration_ms >= 1500 {
        &["1.0", "0.0"]
    } else {
        &["0.0"]
    };

    let mut extracted_png: Option<Vec<u8>> = None;
    let mut last_err = String::new();

    for &seek in seek_candidates {
        let output = tokio::time::timeout(
            std::time::Duration::from_secs(60),
            ffmpeg()
                .arg("-y")
                .arg("-hide_banner")
                .arg("-loglevel")
                .arg("error")
                .arg("-threads")
                .arg(threads.to_string())
                .arg("-ss")
                .arg(seek)
                .arg("-i")
                .arg(input)
                .arg("-frames:v")
                .arg("1")
                .arg("-f")
                .arg("image2pipe")
                .arg("-vcodec")
                .arg("png")
                .arg("pipe:1")
                .output(),
        )
        .await
        .map_err(|_| MediaError::Internal("poster timeout".into()))?
        .map_err(|e| MediaError::Internal(format!("failed to invoke ffmpeg poster: {e}")))?;

        if output.status.success() && !output.stdout.is_empty() {
            extracted_png = Some(output.stdout);
            break;
        }
        last_err = String::from_utf8_lossy(&output.stderr).trim().to_string();
    }

    let png_bytes = extracted_png.ok_or_else(|| {
        MediaError::Internal(format!(
            "ffmpeg poster extraction produced no frame: {}",
            truncate_str(&last_err, 500)
        ))
    })?;

    // Encode via `image_ops` so poster output is always stripped WebP even if ffmpeg lacks libwebp.
    let transformed = tokio::task::spawn_blocking(move || {
        transform_image(
            &png_bytes,
            &TransformOps {
                w: None,
                h: None,
                fit: FitMode::Inside,
                q: POSTER_WEBP_QUALITY,
                f: OutputFormat::Webp,
            },
            &TransformLimits::default(),
        )
    })
    .await
    .map_err(|e| MediaError::Internal(format!("poster webp task panicked: {e}")))??;

    tokio::fs::write(dest_webp, &transformed.bytes).await?;
    Ok(())
}

async fn collect_output_summary(
    output_dir: &Path,
    ladder: &[RenditionSpec],
    has_audio: bool,
) -> Result<HlsOutputSummary, MediaError> {
    let mut files = Vec::new();
    let mut renditions = Vec::with_capacity(ladder.len());
    let mut total_bytes: u64 = 0;

    let poster_rel = "poster.webp".to_string();
    let poster_abs = output_dir.join(&poster_rel);
    let poster_size = tokio::fs::metadata(&poster_abs).await?.len();
    total_bytes += poster_size;
    files.push(GeneratedFile {
        rel_path: poster_rel.clone(),
        abs_path: poster_abs,
        size_bytes: poster_size,
        content_type: "image/webp",
    });

    for spec in ladder {
        let playlist_rel = format!("hls/{}/index.m3u8", spec.label);
        let playlist_abs = output_dir.join(&playlist_rel);
        let playlist_size = tokio::fs::metadata(&playlist_abs).await?.len();
        total_bytes += playlist_size;

        let rend_dir = output_dir.join("hls").join(&spec.label);
        let mut dir_entries = tokio::fs::read_dir(&rend_dir).await?;
        let mut segment_names = Vec::new();
        while let Some(entry) = dir_entries.next_entry().await? {
            let name = entry.file_name().to_string_lossy().to_string();
            if name.ends_with(".ts") {
                segment_names.push(name);
            }
        }
        segment_names.sort();

        if segment_names.is_empty() {
            return Err(MediaError::Internal(format!(
                "ffmpeg produced no .ts segments for rendition {}",
                spec.label
            )));
        }

        for seg_name in segment_names {
            let seg_rel = format!("hls/{}/{}", spec.label, seg_name);
            let seg_abs = rend_dir.join(&seg_name);
            let seg_size = tokio::fs::metadata(&seg_abs).await?.len();
            total_bytes += seg_size;
            files.push(GeneratedFile {
                rel_path: seg_rel,
                abs_path: seg_abs,
                size_bytes: seg_size,
                content_type: "video/mp2t",
            });
        }

        files.push(GeneratedFile {
            rel_path: playlist_rel.clone(),
            abs_path: playlist_abs,
            size_bytes: playlist_size,
            content_type: "application/vnd.apple.mpegurl",
        });

        let total_kbps = spec.video_bitrate_kbps
            + if has_audio {
                spec.audio_bitrate_kbps
            } else {
                0
            };
        renditions.push(RenditionArtifact {
            label: spec.label.clone(),
            width: spec.width,
            height: spec.height,
            bitrate_kbps: total_kbps,
            playlist_rel,
        });
    }

    let master_playlist_rel = "hls/master.m3u8".to_string();
    let master_abs = output_dir.join(&master_playlist_rel);
    let master_size = tokio::fs::metadata(&master_abs).await?.len();
    total_bytes += master_size;
    files.push(GeneratedFile {
        rel_path: master_playlist_rel.clone(),
        abs_path: master_abs,
        size_bytes: master_size,
        content_type: "application/vnd.apple.mpegurl",
    });

    Ok(HlsOutputSummary {
        master_playlist_rel,
        poster_rel,
        total_bytes,
        renditions,
        files,
    })
}

fn truncate_str(s: &str, max_chars: usize) -> &str {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

fn ffmpeg() -> Command {
    let mut cmd = Command::new("ffmpeg");
    cmd.kill_on_drop(true)
        .stdin(std::process::Stdio::null())
        .args(["-nostdin", "-protocol_whitelist", "file,pipe"]);
    cmd
}
async fn select_encoder() -> Result<&'static str, MediaError> {
    let mode = crate::config::video_encoder()?;
    if mode == "cpu" || !Path::new("/dev/dri/renderD128").exists() {
        return Ok("libx264");
    }
    for (name, codec) in [("qsv", "h264_qsv"), ("vaapi", "h264_vaapi")] {
        if mode != "auto" && mode != name {
            continue;
        }
        let mut probe = Command::new("ffmpeg");
        probe.kill_on_drop(true).args(["-nostdin", "-v", "error"]);
        if name == "vaapi" {
            probe.args(["-vaapi_device", "/dev/dri/renderD128"]);
        }
        probe.args(["-f", "lavfi", "-i", "color=s=128x128:d=0.1"]);
        if name == "vaapi" {
            probe.args(["-vf", "format=nv12,hwupload"]);
        }
        probe.args(["-frames:v", "1", "-c:v", codec, "-f", "null", "-"]);
        if matches!(tokio::time::timeout(std::time::Duration::from_secs(8),probe.output()).await,Ok(Ok(output)) if output.status.success())
        {
            return Ok(codec);
        }
    }
    Ok("libx264")
}
