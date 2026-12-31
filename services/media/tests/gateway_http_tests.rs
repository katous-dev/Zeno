use std::collections::HashMap;
use std::io::Cursor;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use axum::body::Body;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use http::{Request, StatusCode};
use http_body_util::BodyExt;
use image::{ImageEncoder, Rgba, RgbaImage};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tower::ServiceExt;
use uuid::Uuid;

use zeno_media::config::AppConfig;
use zeno_media::crypto::{sign_image_hmac, sign_video_hls_hmac};
use zeno_media::error::MediaError;
use zeno_media::gateway::{build_router, GatewayState};
use zeno_media::hls::rewrite_m3u8_with_token;
use zeno_media::metadata::{AssetVideoMeta, BucketAccessMeta, MetadataLookup};
use zeno_media::s3::S3Client;

#[derive(Debug, Clone)]
struct RecordedS3Request {
    method: String,
    target: String,
    headers: HashMap<String, String>,
}

type MockS3Responder =
    Arc<dyn Fn(&RecordedS3Request) -> (u16, Vec<(String, String)>, Vec<u8>) + Send + Sync>;

async fn start_mock_s3_server(
    responder: MockS3Responder,
) -> (String, Arc<Mutex<Vec<RecordedS3Request>>>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock s3");
    let addr = listener.local_addr().expect("local addr");
    let recorded = Arc::new(Mutex::new(Vec::new()));
    let recorded_clone = Arc::clone(&recorded);

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let responder = Arc::clone(&responder);
            let recorded_clone = Arc::clone(&recorded_clone);
            tokio::spawn(async move {
                let Some(req) = read_http_request(&mut socket).await else {
                    return;
                };
                let (status, resp_headers, resp_body) = responder(&req);
                recorded_clone.lock().expect("lock").push(req);

                let reason = match status {
                    200 => "OK",
                    204 => "No Content",
                    206 => "Partial Content",
                    403 => "Forbidden",
                    404 => "Not Found",
                    416 => "Range Not Satisfiable",
                    _ => "Error",
                };
                let mut head = format!(
                    "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
                    resp_body.len()
                );
                for (k, v) in resp_headers {
                    head.push_str(&format!("{k}: {v}\r\n"));
                }
                head.push_str("\r\n");

                let _ = socket.write_all(head.as_bytes()).await;
                if !resp_body.is_empty() {
                    let _ = socket.write_all(&resp_body).await;
                }
                let _ = socket.flush().await;
            });
        }
    });

    (format!("http://{addr}"), recorded, handle)
}

async fn read_http_request(socket: &mut tokio::net::TcpStream) -> Option<RecordedS3Request> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let header_end;
    loop {
        let n = socket.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = pos + 4;
            break;
        }
    }

    let head_str = String::from_utf8_lossy(&buf[..header_end - 4]);
    let mut lines = head_str.split("\r\n");
    let request_line = lines.next()?;
    let mut req_parts = request_line.split_whitespace();
    let method = req_parts.next()?.to_string();
    let target = req_parts.next()?.to_string();

    let mut headers = HashMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    Some(RecordedS3Request {
        method,
        target,
        headers,
    })
}

fn serve_object_with_range(
    req: &RecordedS3Request,
    data: &[u8],
    content_type: &str,
    etag: &str,
) -> (u16, Vec<(String, String)>, Vec<u8>) {
    if req.method == "HEAD" {
        return (
            200,
            vec![
                ("Content-Type".into(), content_type.into()),
                ("Content-Length".into(), data.len().to_string()),
                ("ETag".into(), format!("\"{etag}\"")),
            ],
            Vec::new(),
        );
    }

    if let Some(range_hdr) = req.headers.get("range") {
        if let Some(spec) = range_hdr.strip_prefix("bytes=") {
            if let Some((start_s, end_s)) = spec.split_once('-') {
                let start = start_s.parse::<usize>().unwrap_or(0);
                let end = end_s.parse::<usize>().unwrap_or(data.len().saturating_sub(1));
                if start >= data.len() {
                    return (416, vec![], Vec::new());
                }
                let actual_end = end.min(data.len() - 1);
                let slice = data[start..=actual_end].to_vec();
                return (
                    206,
                    vec![
                        ("Content-Type".into(), content_type.into()),
                        (
                            "Content-Range".into(),
                            format!("bytes {start}-{actual_end}/{}", data.len()),
                        ),
                        ("ETag".into(), format!("\"{etag}\"")),
                    ],
                    slice,
                );
            }
        }
    }

    (
        200,
        vec![
            ("Content-Type".into(), content_type.into()),
            ("ETag".into(), format!("\"{etag}\"")),
        ],
        data.to_vec(),
    )
}

struct MockMetadataRepo {
    buckets: HashMap<String, BucketAccessMeta>,
    assets: HashMap<String, AssetVideoMeta>,
}

#[async_trait]
impl MetadataLookup for MockMetadataRepo {
    async fn get_bucket_meta(
        &self,
        rustfs_bucket_name: &str,
    ) -> Result<Option<BucketAccessMeta>, MediaError> {
        Ok(self.buckets.get(rustfs_bucket_name).cloned())
    }

    async fn get_asset_video_meta(
        &self,
        asset_id: &str,
    ) -> Result<Option<AssetVideoMeta>, MediaError> {
        Ok(self.assets.get(asset_id).cloned())
    }
}

fn make_png_bytes(width: u32, height: u32) -> Vec<u8> {
    let mut img = RgbaImage::new(width, height);
    for (x, y, px) in img.enumerate_pixels_mut() {
        *px = Rgba([(x % 255) as u8, (y % 255) as u8, 180, 255]);
    }
    let mut out = Cursor::new(Vec::new());
    image::codecs::png::PngEncoder::new(&mut out)
        .write_image(&img, width, height, image::ExtendedColorType::Rgba8)
        .expect("encode png");
    out.into_inner()
}

fn make_ts_segment_bytes() -> Vec<u8> {
    let mut buf = vec![0u8; 376];
    buf[0] = 0x47;
    buf[188] = 0x47;
    buf
}

fn now_sec() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("time")
        .as_secs()
}

fn test_config(s3_endpoint: String) -> AppConfig {
    let mut env = HashMap::new();
    env.insert("RUSTFS_INTERNAL_ENDPOINT".into(), s3_endpoint);
    env.insert("MEDIA_CDN_HMAC_SECRET".into(), "test-cdn-hmac-secret-32-chars-min".into());
    env.insert("MEDIA_CACHE_MAX_BYTES".into(), "0".into());
    AppConfig::from_args_and_env(["zeno-media", "--mode", "gateway"], &env).expect("config")
}

fn build_test_fixture() -> (
    HashMap<String, BucketAccessMeta>,
    HashMap<String, AssetVideoMeta>,
    Uuid,
    Uuid,
    Uuid,
) {
    let user_id = Uuid::new_v4();
    let public_bucket = BucketAccessMeta {
        bucket_id: Uuid::new_v4(),
        user_id,
        rustfs_bucket_name: "u1-pub-assets".into(),
        is_public_read: true,
        cdn_enabled: true,
        cdn_cors_origins: vec!["*".into()],
        deleted: false,
        user_suspended: false,
    };
    let private_bucket = BucketAccessMeta {
        bucket_id: Uuid::new_v4(),
        user_id,
        rustfs_bucket_name: "u1-priv-assets".into(),
        is_public_read: false,
        cdn_enabled: true,
        cdn_cors_origins: vec!["https://app.example.com".into()],
        deleted: false,
        user_suspended: false,
    };
    let suspended_bucket = BucketAccessMeta {
        bucket_id: Uuid::new_v4(),
        user_id: Uuid::new_v4(),
        rustfs_bucket_name: "u2-suspended".into(),
        is_public_read: true,
        cdn_enabled: true,
        cdn_cors_origins: vec!["*".into()],
        deleted: false,
        user_suspended: true,
    };
    let cdn_disabled_bucket = BucketAccessMeta {
        bucket_id: Uuid::new_v4(),
        user_id,
        rustfs_bucket_name: "u1-no-cdn".into(),
        is_public_read: true,
        cdn_enabled: false,
        cdn_cors_origins: vec!["*".into()],
        deleted: false,
        user_suspended: false,
    };

    let public_asset_id = Uuid::new_v4();
    let private_asset_id = Uuid::new_v4();
    let pending_asset_id = Uuid::new_v4();

    let mut buckets = HashMap::new();
    buckets.insert(public_bucket.rustfs_bucket_name.clone(), public_bucket.clone());
    buckets.insert(private_bucket.rustfs_bucket_name.clone(), private_bucket.clone());
    buckets.insert(suspended_bucket.rustfs_bucket_name.clone(), suspended_bucket);
    buckets.insert(cdn_disabled_bucket.rustfs_bucket_name.clone(), cdn_disabled_bucket);

    let mut assets = HashMap::new();
    assets.insert(
        public_asset_id.to_string(),
        AssetVideoMeta {
            asset_id: public_asset_id,
            bucket: public_bucket.clone(),
            derived_bucket: "zeno-media-derived".into(),
            derived_prefix: format!("{user_id}/{}/{public_asset_id}", public_bucket.bucket_id),
            hls_status: "ready".into(),
        },
    );
    assets.insert(
        private_asset_id.to_string(),
        AssetVideoMeta {
            asset_id: private_asset_id,
            bucket: private_bucket.clone(),
            derived_bucket: "zeno-media-derived".into(),
            derived_prefix: format!("{user_id}/{}/{private_asset_id}", private_bucket.bucket_id),
            hls_status: "ready".into(),
        },
    );
    assets.insert(
        pending_asset_id.to_string(),
        AssetVideoMeta {
            asset_id: pending_asset_id,
            bucket: public_bucket.clone(),
            derived_bucket: "zeno-media-derived".into(),
            derived_prefix: format!("{user_id}/{}/{pending_asset_id}", public_bucket.bucket_id),
            hls_status: "processing".into(),
        },
    );

    (buckets, assets, public_asset_id, private_asset_id, pending_asset_id)
}

fn s3_responder_for_fixture(
    png_bytes: Vec<u8>,
    master_m3u8: Vec<u8>,
    rendition_m3u8: Vec<u8>,
    ts_bytes: Vec<u8>,
) -> MockS3Responder {
    let svg_bytes = br#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#.to_vec();
    let html_bytes = b"<!doctype html><html><script>alert(1)</script></html>".to_vec();

    Arc::new(move |req: &RecordedS3Request| {
        let path = req.target.split('?').next().unwrap_or(&req.target);
        if path.ends_with("/photo.png") {
            serve_object_with_range(req, &png_bytes, "image/png", "etag-photo-1")
        } else if path.ends_with("/evil.svg") {
            serve_object_with_range(req, &svg_bytes, "image/svg+xml", "etag-svg-1")
        } else if path.ends_with("/spoofed.png") {
            serve_object_with_range(req, &svg_bytes, "image/png", "etag-spoof-1")
        } else if path.ends_with("/evil.html") {
            serve_object_with_range(req, &html_bytes, "text/html", "etag-html-1")
        } else if path.ends_with("/hls/master.m3u8") {
            serve_object_with_range(req, &master_m3u8, "application/vnd.apple.mpegurl", "etag-m3u8")
        } else if path.ends_with("/hls/720p/index.m3u8") {
            serve_object_with_range(req, &rendition_m3u8, "application/vnd.apple.mpegurl", "etag-720p")
        } else if path.ends_with("/hls/720p/seg_0001.ts") {
            serve_object_with_range(req, &ts_bytes, "video/mp2t", "etag-ts-1")
        } else {
            (404, vec![], b"NoSuchKey".to_vec())
        }
    })
}

async fn read_body_bytes(resp: axum::response::Response) -> (StatusCode, http::HeaderMap, Vec<u8>) {
    let status = resp.status();
    let headers = resp.headers().clone();
    let body = resp.into_body().collect().await.expect("collect body").to_bytes();
    (status, headers, body.to_vec())
}

#[tokio::test]
async fn health_returns_ok_json() {
    let (s3_url, _, handle) = start_mock_s3_server(Arc::new(|_| (404, vec![], vec![]))).await;
    let cfg = test_config(s3_url);
    let s3 = S3Client::from_app_config(&cfg).expect("s3");
    let (buckets, assets, _, _, _) = build_test_fixture();
    let state = Arc::new(GatewayState::new(
        cfg,
        s3,
        Arc::new(MockMetadataRepo { buckets, assets }),
    ));
    let app = build_router(state);

    let resp = app
        .oneshot(Request::builder().uri("/health").body(Body::empty()).unwrap())
        .await
        .expect("oneshot");
    let (status, _, body) = read_body_bytes(resp).await;
    assert_eq!(status, StatusCode::OK);
    let json: serde_json::Value = serde_json::from_slice(&body).expect("json");
    assert_eq!(json["status"], "ok");
    assert_eq!(json["mode"], "gateway");
    handle.abort();
}

#[tokio::test]
async fn public_preset_transforms_png_to_webp_with_security_and_cache_headers() {
    let png = make_png_bytes(1200, 800);
    let (s3_url, _, handle) =
        start_mock_s3_server(s3_responder_for_fixture(png, vec![], vec![], vec![])).await;
    let cfg = test_config(s3_url);
    let s3 = S3Client::from_app_config(&cfg).expect("s3");
    let (buckets, assets, _, _, _) = build_test_fixture();
    let state = Arc::new(GatewayState::new(
        cfg,
        s3,
        Arc::new(MockMetadataRepo { buckets, assets }),
    ));
    let app = build_router(state);

    let resp = app
        .oneshot(
            Request::builder()
                .uri("/p/md/u1-pub-assets/photo.png?v=etag-photo-1")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .expect("oneshot");
    let (status, headers, body) = read_body_bytes(resp).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get("content-type").unwrap(), "image/webp");
    assert_eq!(headers.get("content-disposition").unwrap(), "inline");
    assert_eq!(
        headers.get("cache-control").unwrap(),
        "public, max-age=31536000, immutable"
    );
    assert_eq!(headers.get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(headers.get("content-security-policy").unwrap(), "sandbox");
    assert_eq!(headers.get("access-control-allow-origin").unwrap(), "*");

    assert!(body.len() >= 12 && &body[0..4] == b"RIFF" && &body[8..12] == b"WEBP");
    let decoded = image::load_from_memory(&body).expect("decode webp");
    assert_eq!(decoded.width(), 960);
    assert_eq!(decoded.height(), 640);
    handle.abort();
}

#[tokio::test]
async fn svg_and_html_xss_neutralized_on_orig_and_rejected_on_transform() {
    let png = make_png_bytes(64, 64);
    let (s3_url, _, handle) =
        start_mock_s3_server(s3_responder_for_fixture(png, vec![], vec![], vec![])).await;
    let cfg = test_config(s3_url);
    let s3 = S3Client::from_app_config(&cfg).expect("s3");
    let (buckets, assets, _, _, _) = build_test_fixture();
    let state = Arc::new(GatewayState::new(
        cfg,
        s3,
        Arc::new(MockMetadataRepo { buckets, assets }),
    ));
    let app = build_router(state);

    // 1. /p/md/.../evil.svg -> 415
    let resp_svg_md = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/md/u1-pub-assets/evil.svg")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, _) = read_body_bytes(resp_svg_md).await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(headers.get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(headers.get("content-security-policy").unwrap(), "sandbox");

    // 2. /p/md/.../spoofed.png (<svg> disguised as .png) -> 415
    let resp_spoof = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/md/u1-pub-assets/spoofed.png")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_spoof.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // 3. /p/orig/.../evil.svg -> 200 attachment + application/octet-stream + CSP sandbox + nosniff
    let resp_svg_orig = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/orig/u1-pub-assets/evil.svg")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, _) = read_body_bytes(resp_svg_orig).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get("content-type").unwrap(), "application/octet-stream");
    assert_eq!(headers.get("content-disposition").unwrap(), "attachment");
    assert_eq!(headers.get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(headers.get("content-security-policy").unwrap(), "sandbox");

    // 4. /p/orig/.../evil.html -> 200 attachment + application/octet-stream
    let resp_html_orig = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/orig/u1-pub-assets/evil.html")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, _) = read_body_bytes(resp_html_orig).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get("content-type").unwrap(), "application/octet-stream");
    assert_eq!(headers.get("content-disposition").unwrap(), "attachment");
    assert_eq!(headers.get("content-security-policy").unwrap(), "sandbox");

    // 5. /p/orig/.../photo.png -> 200 inline + image/png
    let resp_png_orig = app
        .oneshot(
            Request::builder()
                .uri("/p/orig/u1-pub-assets/photo.png")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, _) = read_body_bytes(resp_png_orig).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get("content-type").unwrap(), "image/png");
    assert_eq!(headers.get("content-disposition").unwrap(), "inline");
    handle.abort();
}

#[tokio::test]
async fn private_bucket_suspended_user_and_cdn_disabled_return_403_while_over_quota_is_not_blocked() {
    let png = make_png_bytes(100, 100);
    let (s3_url, _, handle) =
        start_mock_s3_server(s3_responder_for_fixture(png, vec![], vec![], vec![])).await;
    let cfg = test_config(s3_url);
    let secret = cfg.media_cdn_hmac_secret.clone();
    let s3 = S3Client::from_app_config(&cfg).expect("s3");
    let (buckets, assets, _, _, _) = build_test_fixture();
    let state = Arc::new(GatewayState::new(
        cfg,
        s3,
        Arc::new(MockMetadataRepo { buckets, assets }),
    ));
    let app = build_router(state);

    // Private bucket on /p/... -> 403
    let resp_priv = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/md/u1-priv-assets/photo.png")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_priv.status(), StatusCode::FORBIDDEN);

    // Suspended user on /p/... -> 403
    let resp_susp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/md/u2-suspended/photo.png")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_susp.status(), StatusCode::FORBIDDEN);

    // cdn_enabled = false on /p/... -> 403
    let resp_disabled = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/md/u1-no-cdn/photo.png")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_disabled.status(), StatusCode::FORBIDDEN);

    // Signed /s/... on suspended or cdn_enabled=false -> 403
    let exp = now_sec() + 300;
    let ops_b64 = URL_SAFE_NO_PAD.encode(br#"{"w":50,"f":"webp"}"#);
    let sig_susp = sign_image_hmac(&secret, exp, &ops_b64, "u2-suspended", "photo.png");
    let resp_signed_susp = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/s/{sig_susp}/{exp}/{ops_b64}/u2-suspended/photo.png"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_signed_susp.status(), StatusCode::FORBIDDEN);

    // Active public bucket (even if tenant were over quota — BucketAccessMeta has no quota block) -> 200
    let resp_ok = app
        .oneshot(
            Request::builder()
                .uri("/p/md/u1-pub-assets/photo.png")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_ok.status(), StatusCode::OK);
    handle.abort();
}

#[tokio::test]
async fn signed_image_route_serves_private_bucket_with_private_no_store_and_rejects_tampering() {
    let png = make_png_bytes(400, 300);
    let (s3_url, _, handle) =
        start_mock_s3_server(s3_responder_for_fixture(png, vec![], vec![], vec![])).await;
    let cfg = test_config(s3_url);
    let secret = cfg.media_cdn_hmac_secret.clone();
    let s3 = S3Client::from_app_config(&cfg).expect("s3");
    let (buckets, assets, _, _, _) = build_test_fixture();
    let state = Arc::new(GatewayState::new(
        cfg,
        s3,
        Arc::new(MockMetadataRepo { buckets, assets }),
    ));
    let app = build_router(state);

    let exp = now_sec() + 300;
    let ops_b64 = URL_SAFE_NO_PAD.encode(br#"{"w":200,"q":80,"f":"webp"}"#);
    let sig = sign_image_hmac(&secret, exp, &ops_b64, "u1-priv-assets", "photo.png");

    let resp_ok = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/s/{sig}/{exp}/{ops_b64}/u1-priv-assets/photo.png"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, body) = read_body_bytes(resp_ok).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get("content-type").unwrap(), "image/webp");
    assert_eq!(headers.get("cache-control").unwrap(), "private, no-store");
    assert_eq!(headers.get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(headers.get("content-security-policy").unwrap(), "sandbox");
    let decoded = image::load_from_memory(&body).expect("decode webp");
    assert_eq!(decoded.width(), 200);

    // Tampered signature -> 403
    let resp_tampered = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/s/tampered-sig/{exp}/{ops_b64}/u1-priv-assets/photo.png"
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_tampered.status(), StatusCode::FORBIDDEN);

    // Expired signature -> 403
    let expired = 1_600_000_000u64;
    let sig_expired = sign_image_hmac(&secret, expired, &ops_b64, "u1-priv-assets", "photo.png");
    let resp_expired = app
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/s/{sig_expired}/{expired}/{ops_b64}/u1-priv-assets/photo.png"
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_expired.status(), StatusCode::FORBIDDEN);
    handle.abort();
}

#[tokio::test]
async fn hls_playlist_rewriting_and_signed_video_segment_enforcement() {
    let master_playlist = "\
#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"English\",URI=\"audio/index.m3u8\"
#EXT-X-STREAM-INF:BANDWIDTH=2800000,RESOLUTION=1280x720,AUDIO=\"audio\"
720p/index.m3u8
";
    let rendition_playlist = "\
#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:4
#EXT-X-KEY:METHOD=AES-128,URI=\"keys/enc.key?kid=1\"
#EXT-X-MAP:URI=\"init.mp4\"
#EXTINF:4.000,
seg_0001.ts
#EXT-X-ENDLIST
";
    let rewritten_unit = rewrite_m3u8_with_token(rendition_playlist, "tok123", 9999);
    assert!(rewritten_unit.contains("URI=\"keys/enc.key?kid=1&token=tok123&exp=9999\""));
    assert!(rewritten_unit.contains("URI=\"init.mp4?token=tok123&exp=9999\""));
    assert!(rewritten_unit.contains("\nseg_0001.ts?token=tok123&exp=9999\n"));

    let ts_bytes = make_ts_segment_bytes();
    let (s3_url, _, handle) = start_mock_s3_server(s3_responder_for_fixture(
        make_png_bytes(16, 16),
        master_playlist.as_bytes().to_vec(),
        rendition_playlist.as_bytes().to_vec(),
        ts_bytes,
    ))
    .await;

    let cfg = test_config(s3_url);
    let secret = cfg.media_cdn_hmac_secret.clone();
    let s3 = S3Client::from_app_config(&cfg).expect("s3");
    let (buckets, assets, public_asset_id, private_asset_id, pending_asset_id) =
        build_test_fixture();
    let state = Arc::new(GatewayState::new(
        cfg,
        s3,
        Arc::new(MockMetadataRepo { buckets, assets }),
    ));
    let app = build_router(state);

    // Public /v/ on private asset -> 403
    let resp_v_priv = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/v/{private_asset_id}/hls/master.m3u8"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_v_priv.status(), StatusCode::FORBIDDEN);

    // Public /v/ on non-ready asset -> 404
    let resp_v_pending = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/v/{pending_asset_id}/hls/master.m3u8"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_v_pending.status(), StatusCode::NOT_FOUND);

    // Public /v/ on ready public asset -> 200 unmodified playlist
    let resp_v_pub = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/v/{public_asset_id}/hls/master.m3u8"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, body) = read_body_bytes(resp_v_pub).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers.get("content-type").unwrap(),
        "application/vnd.apple.mpegurl"
    );
    assert_eq!(
        headers.get("cache-control").unwrap(),
        "public, max-age=31536000, immutable"
    );
    let body_text = String::from_utf8(body).unwrap();
    assert!(body_text.contains("\n720p/index.m3u8\n"));

    // Signed /vs/ master playlist -> 200 with rewritten URIs and private, no-store
    let exp = now_sec() + 300;
    let priv_id_str = private_asset_id.to_string();
    let sig = sign_video_hls_hmac(&secret, exp, &priv_id_str);
    let resp_vs_master = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/vs/{sig}/{exp}/{private_asset_id}/hls/master.m3u8"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, body) = read_body_bytes(resp_vs_master).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get("cache-control").unwrap(), "private, no-store");
    let master_text = String::from_utf8(body).unwrap();
    assert!(master_text.contains(&format!(
        "URI=\"audio/index.m3u8?token={sig}&exp={exp}\""
    )));
    assert!(master_text.contains(&format!("720p/index.m3u8?token={sig}&exp={exp}")));

    // Signed /vs/ rendition playlist -> rewrites EXT-X-MAP, EXT-X-KEY, and .ts segment
    let resp_vs_rend = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/vs/{sig}/{exp}/{private_asset_id}/hls/720p/index.m3u8?token={sig}&exp={exp}"
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, _, body) = read_body_bytes(resp_vs_rend).await;
    assert_eq!(status, StatusCode::OK);
    let rend_text = String::from_utf8(body).unwrap();
    assert!(rend_text.contains(&format!("URI=\"init.mp4?token={sig}&exp={exp}\"")));
    assert!(rend_text.contains(&format!("seg_0001.ts?token={sig}&exp={exp}")));

    // Valid segment fetch via /vs/{sig}/{exp}/{assetId}/hls/720p/seg_0001.ts?token={sig}&exp={exp}
    let resp_seg_ok = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/vs/{sig}/{exp}/{private_asset_id}/hls/720p/seg_0001.ts?token={sig}&exp={exp}"
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, _) = read_body_bytes(resp_seg_ok).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers.get("content-type").unwrap(), "video/mp2t");

    // Valid segment fetch via /vs/{assetId}/hls/720p/seg_0001.ts?token={sig}&exp={exp}
    let resp_seg_query_only = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/vs/{private_asset_id}/hls/720p/seg_0001.ts?token={sig}&exp={exp}"
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_seg_query_only.status(), StatusCode::OK);

    // Mismatched query token on segment fetch -> 403
    let resp_seg_bad_tok = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/vs/{sig}/{exp}/{private_asset_id}/hls/720p/seg_0001.ts?token=badtoken&exp={exp}"
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_seg_bad_tok.status(), StatusCode::FORBIDDEN);

    // Missing query token on /vs/{assetId}/... -> 403
    let resp_seg_missing_tok = app
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/vs/{private_asset_id}/hls/720p/seg_0001.ts"
                ))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(resp_seg_missing_tok.status(), StatusCode::FORBIDDEN);

    handle.abort();
}

#[tokio::test]
async fn per_bucket_cors_allowlist_echoes_matching_origin_and_rejects_disallowed_origins() {
    let png = make_png_bytes(128, 128);
    let (s3_url, _, handle) =
        start_mock_s3_server(s3_responder_for_fixture(png, vec![], vec![], vec![])).await;
    let cfg = test_config(s3_url);
    let secret = cfg.media_cdn_hmac_secret.clone();
    let s3 = S3Client::from_app_config(&cfg).expect("s3");
    let (buckets, assets, _, _, _) = build_test_fixture();
    let state = Arc::new(GatewayState::new(
        cfg,
        s3,
        Arc::new(MockMetadataRepo { buckets, assets }),
    ));
    let app = build_router(state);

    let exp = now_sec() + 300;
    let ops_b64 = URL_SAFE_NO_PAD.encode(br#"{"w":64,"f":"webp"}"#);
    let sig = sign_image_hmac(&secret, exp, &ops_b64, "u1-priv-assets", "photo.png");
    let path = format!("/s/{sig}/{exp}/{ops_b64}/u1-priv-assets/photo.png");

    // 1. GET with allowed Origin -> echoes Origin + Vary: Origin
    let resp_allowed = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(&path)
                .header("Origin", "https://app.example.com")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, _) = read_body_bytes(resp_allowed).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers.get("access-control-allow-origin").unwrap(),
        "https://app.example.com"
    );
    assert_eq!(headers.get("vary").unwrap(), "Origin");

    // 2. GET with disallowed Origin -> omits Access-Control-Allow-Origin
    let resp_disallowed = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(&path)
                .header("Origin", "https://evil.example.com")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, _) = read_body_bytes(resp_disallowed).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers.get("access-control-allow-origin").is_none());
    assert_eq!(headers.get("vary").unwrap(), "Origin");

    // 3. OPTIONS preflight with allowed Origin -> 204 + ACAO + Vary: Origin + Allow-Methods
    let resp_opt_ok = app
        .clone()
        .oneshot(
            Request::builder()
                .method("OPTIONS")
                .uri(&path)
                .header("Origin", "https://app.example.com")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, _) = read_body_bytes(resp_opt_ok).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        headers.get("access-control-allow-origin").unwrap(),
        "https://app.example.com"
    );
    assert_eq!(headers.get("vary").unwrap(), "Origin");
    let methods = headers
        .get("access-control-allow-methods")
        .unwrap()
        .to_str()
        .unwrap();
    assert!(methods.contains("GET") && methods.contains("HEAD") && methods.contains("OPTIONS"));

    // 4. OPTIONS preflight with disallowed Origin -> 403 + no ACAO
    let resp_opt_bad = app
        .oneshot(
            Request::builder()
                .method("OPTIONS")
                .uri(&path)
                .header("Origin", "https://evil.example.com")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, headers, _) = read_body_bytes(resp_opt_bad).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(headers.get("access-control-allow-origin").is_none());

    handle.abort();
}

struct FailingMetadataRepo;

#[async_trait]
impl MetadataLookup for FailingMetadataRepo {
    async fn get_bucket_meta(
        &self,
        _rustfs_bucket_name: &str,
    ) -> Result<Option<BucketAccessMeta>, MediaError> {
        Err(MediaError::Internal(
            "postgres sqlx error: password authentication failed for user zeno_secret_user".into(),
        ))
    }

    async fn get_asset_video_meta(
        &self,
        _asset_id: &str,
    ) -> Result<Option<AssetVideoMeta>, MediaError> {
        Err(MediaError::Internal(
            "SELECT * FROM media_assets WHERE secret_col = 'leak'".into(),
        ))
    }
}

#[tokio::test]
async fn gateway_sanitizes_internal_and_s3_5xx_error_responses() {
    // 1. S3 500 returning raw XML must NOT leak XML/secret fields in JSON response body
    let (s3_url, _, handle) = start_mock_s3_server(Arc::new(|_| {
        (
            500,
            vec![("Content-Type".into(), "application/xml".into())],
            b"<Error><Code>InternalError</Code><Message>secret_bucket_disk_path=/var/lib/rustfs/vol1</Message></Error>".to_vec(),
        )
    }))
    .await;
    let cfg = test_config(s3_url);
    let s3 = S3Client::from_app_config(&cfg).expect("s3");
    let (buckets, assets, _, _, _) = build_test_fixture();
    let app_s3_err = build_router(Arc::new(GatewayState::new(
        cfg.clone(),
        s3.clone(),
        Arc::new(MockMetadataRepo { buckets, assets }),
    )));

    let resp_s3 = app_s3_err
        .oneshot(
            Request::builder()
                .uri("/p/md/u1-pub-assets/photo.png")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, _, body) = read_body_bytes(resp_s3).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    let body_text = String::from_utf8(body).unwrap();
    assert!(!body_text.contains("<Error>"));
    assert!(!body_text.contains("secret_bucket_disk_path"));
    let parsed: serde_json::Value = serde_json::from_str(&body_text).unwrap();
    assert_eq!(parsed["error"], "Upstream storage error");

    // 2. MetadataLookup Internal (PostgreSQL) error must NOT leak SQL/credentials
    let app_db_err = build_router(Arc::new(GatewayState::new(
        cfg,
        s3,
        Arc::new(FailingMetadataRepo),
    )));
    let resp_db = app_db_err
        .oneshot(
            Request::builder()
                .uri("/p/md/u1-pub-assets/photo.png")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let (status, _, body) = read_body_bytes(resp_db).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    let body_text = String::from_utf8(body).unwrap();
    assert!(!body_text.contains("postgres"));
    assert!(!body_text.contains("zeno_secret_user"));
    let parsed: serde_json::Value = serde_json::from_str(&body_text).unwrap();
    assert_eq!(parsed["error"], "Internal server error");

    handle.abort();
}
