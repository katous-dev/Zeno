use std::collections::HashMap;
use std::fs;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::process::Command;

use serde_json::Value;
use tempfile::TempDir;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

use zeno_media::ffmpeg::{build_hls_ladder, probe_video, transcode_to_hls};
use zeno_media::magic::{detect_magic_bytes, SafeMediaType};
use zeno_media::worker::{
    build_completed_payload, build_failed_payload, post_job_completion, validate_video_limits,
    CompleteWorkerJobPayload, HlsRenditionPayload, TempJobDir, WorkerJobResultStatus,
};

fn generate_test_mp4(dest: &Path, with_audio: bool, width: u32, height: u32, seconds: u32) {
    let mut cmd = Command::new("ffmpeg");
    cmd.arg("-y")
        .arg("-f")
        .arg("lavfi")
        .arg("-i")
        .arg(format!("testsrc=size={width}x{height}:rate=24"))
        .arg("-t")
        .arg(seconds.to_string());

    if with_audio {
        cmd.arg("-f")
            .arg("lavfi")
            .arg("-i")
            .arg("sine=frequency=440:sample_rate=44100")
            .arg("-t")
            .arg(seconds.to_string());
    }

    cmd.arg("-c:v")
        .arg("libx264")
        .arg("-pix_fmt")
        .arg("yuv420p")
        .arg("-preset")
        .arg("ultrafast");

    if with_audio {
        cmd.arg("-c:a").arg("aac").arg("-shortest");
    } else {
        cmd.arg("-an");
    }

    cmd.arg(dest);

    let output = cmd
        .output()
        .expect("ffmpeg must be installed in test container to generate test clip");
    assert!(
        output.status.success(),
        "ffmpeg test clip generation failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn build_hls_ladder_respects_source_resolution_without_upscaling() {
    let ladder_1080 = build_hls_ladder(1920, 1080);
    let heights_1080: Vec<u32> = ladder_1080.iter().map(|r| r.height).collect();
    assert_eq!(heights_1080, vec![360, 720, 1080]);
    assert_eq!(
        ladder_1080.iter().map(|r| r.label.as_str()).collect::<Vec<_>>(),
        vec!["360p", "720p", "1080p"]
    );
    assert_eq!(ladder_1080[0].width, 640);
    assert_eq!(ladder_1080[1].width, 1280);
    assert_eq!(ladder_1080[2].width, 1920);

    let ladder_720 = build_hls_ladder(1280, 720);
    assert_eq!(
        ladder_720.iter().map(|r| r.height).collect::<Vec<_>>(),
        vec![360, 720]
    );
    assert_eq!(
        ladder_720.iter().map(|r| r.label.as_str()).collect::<Vec<_>>(),
        vec!["360p", "720p"]
    );

    let ladder_360 = build_hls_ladder(640, 360);
    assert_eq!(
        ladder_360.iter().map(|r| r.height).collect::<Vec<_>>(),
        vec![360]
    );
    assert_eq!(ladder_360[0].width, 640);

    let ladder_240 = build_hls_ladder(320, 240);
    assert_eq!(ladder_240.len(), 1);
    assert_eq!(ladder_240[0].label, "240p");
    assert_eq!(ladder_240[0].width, 320);
    assert_eq!(ladder_240[0].height, 240);

    // Odd sub-360p dimensions must round down to even without upscaling.
    let ladder_odd = build_hls_ladder(321, 241);
    assert_eq!(ladder_odd.len(), 1);
    assert_eq!(ladder_odd[0].width, 320);
    assert_eq!(ladder_odd[0].height, 240);
    assert_eq!(ladder_odd[0].width % 2, 0);
    assert_eq!(ladder_odd[0].height % 2, 0);
    assert!(ladder_odd[0].width <= 321);
    assert!(ladder_odd[0].height <= 241);

    // Portrait 9:16 1080x1920 selects 360, 720, 1080 heights with even scaled widths.
    let ladder_portrait = build_hls_ladder(1080, 1920);
    assert_eq!(
        ladder_portrait.iter().map(|r| r.height).collect::<Vec<_>>(),
        vec![360, 720, 1080]
    );
    for spec in &ladder_portrait {
        assert_eq!(spec.width % 2, 0);
        assert_eq!(spec.height % 2, 0);
        assert!(spec.width <= 1080);
        assert!(spec.height <= 1920);
    }
}

#[test]
fn temp_job_dir_cleans_up_on_drop_and_unwind() {
    let base = TempDir::new().expect("create temp base dir");

    let normal_path = {
        let guard = TempJobDir::new(base.path(), "job-normal-1").expect("create TempJobDir");
        let nested = guard.path.join("hls").join("360p");
        fs::create_dir_all(&nested).expect("create nested dir");
        fs::write(nested.join("seg_0000.ts"), b"tsdata").expect("write nested file");
        assert!(guard.path.exists());
        guard.path.clone()
    };
    assert!(
        !normal_path.exists(),
        "TempJobDir must remove scratch dir on normal Drop"
    );

    let panic_path = base.path().join("job-panic-2");
    let res = catch_unwind(AssertUnwindSafe(|| {
        let guard = TempJobDir::new(base.path(), "job-panic-2").expect("create TempJobDir");
        fs::write(guard.path.join("source.mp4"), b"video").expect("write source file");
        assert!(guard.path.exists());
        panic!("simulated transcode panic");
    }));
    assert!(res.is_err());
    assert!(
        !panic_path.exists(),
        "TempJobDir must remove scratch dir on unwind Drop"
    );
}

#[tokio::test]
async fn probe_and_transcode_real_mp4_to_hls_and_poster_webp() {
    let scratch = TempDir::new().expect("temp dir");
    let input_mp4 = scratch.path().join("sample.mp4");
    generate_test_mp4(&input_mp4, true, 640, 360, 1);

    let meta = probe_video(&input_mp4).await.expect("probe_video succeeds");
    assert_eq!(meta.width, 640);
    assert_eq!(meta.height, 360);
    assert!(meta.duration_ms >= 800 && meta.duration_ms <= 2000);
    assert!(meta.has_audio);

    let ladder = build_hls_ladder(meta.width, meta.height);
    assert_eq!(ladder.len(), 1);
    assert_eq!(ladder[0].label, "360p");

    let out_dir = scratch.path().join("out");
    let summary = transcode_to_hls(&input_mp4, &out_dir, &ladder, &meta, 1)
        .await
        .expect("transcode_to_hls succeeds");

    assert_eq!(summary.master_playlist_rel, "hls/master.m3u8");
    assert_eq!(summary.poster_rel, "poster.webp");
    assert!(summary.total_bytes > 0);
    assert_eq!(summary.renditions.len(), 1);
    assert_eq!(summary.renditions[0].height, 360);
    assert_eq!(summary.renditions[0].width, 640);
    assert_eq!(summary.renditions[0].playlist_rel, "hls/360p/index.m3u8");

    let master_path = out_dir.join(&summary.master_playlist_rel);
    let master_bytes = fs::read(&master_path).expect("master.m3u8 readable");
    assert!(!master_bytes.is_empty());
    let master_text = String::from_utf8(master_bytes).expect("master.m3u8 valid UTF-8");
    assert!(master_text.starts_with("#EXTM3U"));
    assert!(master_text.contains("360p/index.m3u8"));

    let variant_path = out_dir.join(&summary.renditions[0].playlist_rel);
    let variant_bytes = fs::read(&variant_path).expect("360p/index.m3u8 readable");
    assert!(!variant_bytes.is_empty());
    let variant_text = String::from_utf8(variant_bytes).expect("360p/index.m3u8 valid UTF-8");
    assert!(variant_text.starts_with("#EXTM3U"));
    assert!(variant_text.contains(".ts"));

    let ts_files: Vec<_> = summary
        .files
        .iter()
        .filter(|f| f.rel_path.starts_with("hls/360p/") && f.rel_path.ends_with(".ts"))
        .collect();
    assert!(!ts_files.is_empty(), "at least one .ts segment must exist");
    for seg in &ts_files {
        assert!(seg.size_bytes > 0);
        let seg_bytes = fs::read(&seg.abs_path).expect("segment readable");
        assert_eq!(
            detect_magic_bytes(&seg_bytes, Some(&seg.rel_path)),
            SafeMediaType::HlsSegment
        );
    }

    let poster_path = out_dir.join(&summary.poster_rel);
    let poster_bytes = fs::read(&poster_path).expect("poster.webp readable");
    assert!(!poster_bytes.is_empty());
    assert_eq!(
        detect_magic_bytes(&poster_bytes, Some("poster.webp")),
        SafeMediaType::Webp
    );

    let summed_bytes: u64 = summary.files.iter().map(|f| f.size_bytes).sum();
    assert_eq!(summary.total_bytes, summed_bytes);
}

#[tokio::test]
async fn transcode_handles_video_without_audio_stream() {
    let scratch = TempDir::new().expect("temp dir");
    let silent_mp4 = scratch.path().join("silent.mp4");
    generate_test_mp4(&silent_mp4, false, 640, 360, 1);

    let meta = probe_video(&silent_mp4).await.expect("probe silent video");
    assert_eq!(meta.width, 640);
    assert_eq!(meta.height, 360);
    assert!(!meta.has_audio);

    let ladder = build_hls_ladder(meta.width, meta.height);
    let out_dir = scratch.path().join("out-silent");
    let summary = transcode_to_hls(&silent_mp4, &out_dir, &ladder, &meta, 1)
        .await
        .expect("transcode silent video succeeds");

    assert!(out_dir.join(&summary.master_playlist_rel).exists());
    assert!(out_dir.join(&summary.poster_rel).exists());
    assert!(summary.files.iter().any(|f| f.rel_path.ends_with(".ts")));
}

#[test]
fn validate_video_limits_enforces_duration_and_size_caps() {
    assert!(validate_video_limits(1_000, 30_000, Some(2_000), Some(30)).is_ok());
    assert!(validate_video_limits(1_000, 120_000, None, None).is_ok());

    let duration_err = validate_video_limits(1_000, 30_001, Some(2_000), Some(30))
        .expect_err("duration > max_video_duration_sec * 1000 must fail");
    assert!(duration_err.to_string().contains("duration"));

    let size_err = validate_video_limits(2_001, 10_000, Some(2_000), Some(30))
        .expect_err("size > max_video_transcode_bytes must fail");
    assert!(size_err.to_string().contains("size") || size_err.to_string().contains("limit"));
}

#[test]
fn callback_payload_serializes_to_exact_camelcase_complete_worker_job_schema() {
    let completed = CompleteWorkerJobPayload {
        status: WorkerJobResultStatus::Completed,
        derived_bytes: Some(123_456),
        hls_renditions: Some(vec![HlsRenditionPayload {
            height: 720,
            width: Some(1280),
            bitrate_kbps: Some(2800),
            playlist_key: Some("hls/720p/index.m3u8".to_string()),
        }]),
        width: Some(1280),
        height: Some(720),
        duration_ms: Some(15_000),
        mime_detected: Some("video/mp4".to_string()),
        error: None,
    };

    let json_val: Value = serde_json::to_value(&completed).expect("serialize completed payload");
    assert_eq!(json_val["status"], "completed");
    assert_eq!(json_val["derivedBytes"], 123_456);
    assert_eq!(json_val["width"], 1280);
    assert_eq!(json_val["height"], 720);
    assert_eq!(json_val["durationMs"], 15_000);
    assert_eq!(json_val["mimeDetected"], "video/mp4");
    assert!(json_val.get("error").is_none());

    let rendition = &json_val["hlsRenditions"][0];
    assert_eq!(rendition["height"], 720);
    assert_eq!(rendition["width"], 1280);
    assert_eq!(rendition["bitrateKbps"], 2800);
    assert_eq!(rendition["playlistKey"], "hls/720p/index.m3u8");

    let failed = build_failed_payload(&"x".repeat(5000));
    let failed_val: Value = serde_json::to_value(&failed).expect("serialize failed payload");
    assert_eq!(failed_val["status"], "failed");
    let err_str = failed_val["error"].as_str().expect("error string present");
    assert!(err_str.len() <= 4000, "error must respect schema max 4000");
    assert!(failed_val.get("derivedBytes").is_none());

    let completed_from_helper = build_completed_payload(
        9876,
        vec![HlsRenditionPayload {
            height: 360,
            width: Some(640),
            bitrate_kbps: Some(896),
            playlist_key: Some("hls/360p/index.m3u8".to_string()),
        }],
        640,
        360,
        1000,
        "video/mp4",
    );
    let helper_val: Value = serde_json::to_value(&completed_from_helper).expect("serialize helper");
    assert_eq!(helper_val["status"], "completed");
    assert_eq!(helper_val["derivedBytes"], 9876);
    assert_eq!(helper_val["durationMs"], 1000);
    assert_eq!(helper_val["mimeDetected"], "video/mp4");
}

#[tokio::test]
async fn transcode_720p_source_produces_multi_rendition_hls_ladder() {
    let scratch = TempDir::new().expect("temp dir");
    let hd_mp4 = scratch.path().join("hd.mp4");
    generate_test_mp4(&hd_mp4, true, 1280, 720, 1);

    let meta = probe_video(&hd_mp4).await.expect("probe 720p video");
    assert_eq!(meta.width, 1280);
    assert_eq!(meta.height, 720);

    let ladder = build_hls_ladder(meta.width, meta.height);
    assert_eq!(ladder.len(), 2);

    let out_dir = scratch.path().join("out-720p");
    let summary = transcode_to_hls(&hd_mp4, &out_dir, &ladder, &meta, 1)
        .await
        .expect("transcode multi-rendition 720p");

    assert_eq!(summary.renditions.len(), 2);
    let master_text = fs::read_to_string(out_dir.join(&summary.master_playlist_rel)).unwrap();
    assert!(master_text.contains("360p/index.m3u8"));
    assert!(master_text.contains("720p/index.m3u8"));
    assert!(out_dir.join("hls/360p/index.m3u8").exists());
    assert!(out_dir.join("hls/720p/index.m3u8").exists());
    assert!(out_dir.join("poster.webp").exists());
}

#[tokio::test]
async fn post_job_completion_sends_exact_path_secret_header_and_json_body() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().unwrap();

    let server_task = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut buf = vec![0u8; 8192];
        let mut total = 0;
        loop {
            let n = socket.read(&mut buf[total..]).await.unwrap();
            if n == 0 {
                break;
            }
            total += n;
            if let Some(pos) = buf[..total].windows(4).position(|w| w == b"\r\n\r\n") {
                let headers_str = String::from_utf8_lossy(&buf[..pos]);
                let content_len = headers_str
                    .lines()
                    .find_map(|l| {
                        let (k, v) = l.split_once(':')?;
                        if k.trim().eq_ignore_ascii_case("content-length") {
                            v.trim().parse::<usize>().ok()
                        } else {
                            None
                        }
                    })
                    .unwrap_or(0);
                if total >= pos + 4 + content_len {
                    break;
                }
            }
        }
        let raw = String::from_utf8_lossy(&buf[..total]).to_string();
        let _ = socket
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}")
            .await;
        raw
    });

    let job_id = Uuid::new_v4();
    let payload = build_completed_payload(
        42_000,
        vec![HlsRenditionPayload {
            height: 720,
            width: Some(1280),
            bitrate_kbps: Some(2928),
            playlist_key: Some("hls/720p/index.m3u8".to_string()),
        }],
        1280,
        720,
        5000,
        "video/mp4",
    );

    let http = reqwest::Client::new();
    post_job_completion(
        &http,
        &format!("http://{addr}/"),
        "super-secret-internal-key",
        job_id,
        &payload,
    )
    .await
    .expect("callback succeeds");

    let raw_req = server_task.await.unwrap();
    let (head, body) = raw_req.split_once("\r\n\r\n").unwrap();
    let mut lines = head.lines();
    let request_line = lines.next().unwrap();
    assert_eq!(
        request_line,
        format!("POST /api/internal/media/jobs/{job_id}/complete HTTP/1.1")
    );

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    assert_eq!(
        headers.get("x-zeno-internal-secret").map(String::as_str),
        Some("super-secret-internal-key")
    );

    let parsed_body: Value = serde_json::from_str(body).unwrap();
    assert_eq!(parsed_body["status"], "completed");
    assert_eq!(parsed_body["derivedBytes"], 42_000);
    assert_eq!(parsed_body["hlsRenditions"][0]["height"], 720);
    assert_eq!(
        parsed_body["hlsRenditions"][0]["playlistKey"],
        "hls/720p/index.m3u8"
    );
}

#[tokio::test]
async fn post_job_completion_retries_transient_502_and_fails_immediately_on_400() {
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    // 1. Returns 502 twice then 200 OK -> retries and succeeds
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let addr = listener.local_addr().unwrap();
    let attempts = Arc::new(AtomicUsize::new(0));
    let attempts_srv = Arc::clone(&attempts);

    let server_task = tokio::spawn(async move {
        for i in 0..3 {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let _ = socket.read(&mut buf).await;
            attempts_srv.fetch_add(1, Ordering::SeqCst);
            if i < 2 {
                let _ = socket
                    .write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 11\r\n\r\nbad gateway")
                    .await;
            } else {
                let _ = socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\n\r\n{\"ok\":true}")
                    .await;
            }
        }
    });

    let job_id = Uuid::new_v4();
    let payload = build_failed_payload("transient retry check");
    let http = reqwest::Client::new();
    post_job_completion(
        &http,
        &format!("http://{addr}"),
        "super-secret-internal-key",
        job_id,
        &payload,
    )
    .await
    .expect("post_job_completion should succeed on 3rd attempt after two 502 responses");
    server_task.await.unwrap();
    assert_eq!(attempts.load(Ordering::SeqCst), 3);

    // 2. Non-retryable 400 fails immediately without retries
    let listener_400 = TcpListener::bind("127.0.0.1:0").await.expect("bind 400");
    let addr_400 = listener_400.local_addr().unwrap();
    let attempts_400 = Arc::new(AtomicUsize::new(0));
    let attempts_400_srv = Arc::clone(&attempts_400);

    let server_400_task = tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener_400.accept().await {
            let mut buf = vec![0u8; 8192];
            let _ = socket.read(&mut buf).await;
            attempts_400_srv.fetch_add(1, Ordering::SeqCst);
            let _ = socket
                .write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 11\r\n\r\nbad payload")
                .await;
        }
    });

    let err = post_job_completion(
        &http,
        &format!("http://{addr_400}"),
        "super-secret-internal-key",
        job_id,
        &payload,
    )
    .await
    .expect_err("400 must fail immediately");
    assert!(err.to_string().contains("400"));
    assert_eq!(attempts_400.load(Ordering::SeqCst), 1);
    server_400_task.abort();
}
