use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::engine::general_purpose::{STANDARD as BASE64_STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use bytes::Bytes;
use md5::{Digest as _, Md5};
use sha2::Sha256;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use zeno_media::config::{AppConfig, RunMode};
use zeno_media::crypto::{
    decode_ops_b64, parse_preset, sign_image_hmac, sign_video_hls_hmac, verify_image_hmac,
    verify_video_hls_hmac, FitMode, OutputFormat, TransformOps,
};
use zeno_media::error::MediaError;
use zeno_media::s3::{S3Client, S3Config};

#[derive(Debug, Clone)]
struct RecordedRequest {
    method: String,
    target: String,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

type MockResponder =
    Arc<dyn Fn(&RecordedRequest) -> (u16, Vec<(String, String)>, Vec<u8>) + Send + Sync>;

async fn start_mock_s3_server(
    responder: MockResponder,
) -> (
    String,
    Arc<Mutex<Vec<RecordedRequest>>>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock");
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
                loop {
                    let Some(req) = read_http_request(&mut socket).await else {
                        break;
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
                    break;
                }
            });
        }
    });

    (format!("http://{addr}"), recorded, handle)
}

async fn read_http_request(socket: &mut tokio::net::TcpStream) -> Option<RecordedRequest> {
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

    let content_length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);

    let mut body = buf[header_end..].to_vec();
    while body.len() < content_length {
        let n = socket.read(&mut tmp).await.ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_length);

    Some(RecordedRequest {
        method,
        target,
        headers,
        body,
    })
}

fn test_s3_client(endpoint: String) -> S3Client {
    S3Client::new(S3Config {
        endpoint,
        access_key: "test-access".to_string(),
        secret_key: "test-secret".to_string(),
        region: "us-east-1".to_string(),
    })
    .expect("create S3Client")
}

#[test]
fn config_parses_defaults_and_cli_mode() {
    let empty_env: HashMap<String, String> = HashMap::new();
    let cfg = AppConfig::from_args_and_env(["zeno-media"], &empty_env).expect("default config");
    assert_eq!(cfg.mode, RunMode::Gateway);
    assert_eq!(cfg.port, 8080);
    assert_eq!(cfg.rustfs_region, "us-east-1");
    assert_eq!(cfg.media_derived_bucket, "zeno-media-derived");
    assert_eq!(cfg.media_cache_max_bytes, 1_073_741_824);
    assert_eq!(cfg.worker_concurrency, 1);
    assert_eq!(cfg.max_output_dim, 4096);
    assert_eq!(cfg.media_cache_dir, None);

    let mut env = HashMap::new();
    env.insert("PORT".to_string(), "9090".to_string());
    env.insert(
        "MEDIA_CACHE_DIR".to_string(),
        "/var/cache/zeno-media".to_string(),
    );
    env.insert("WORKER_CONCURRENCY".to_string(), "2".to_string());

    let worker_cfg =
        AppConfig::from_args_and_env(["zeno-media", "--mode", "worker"], &env).expect("worker");
    assert_eq!(worker_cfg.mode, RunMode::Worker);
    assert_eq!(worker_cfg.port, 9090);
    assert_eq!(worker_cfg.worker_concurrency, 2);
    assert_eq!(
        worker_cfg.media_cache_dir,
        Some(std::path::PathBuf::from("/var/cache/zeno-media"))
    );

    let bad = AppConfig::from_args_and_env(["zeno-media", "--mode", "invalid"], &empty_env);
    assert!(bad.is_err());
}

#[test]
fn preset_lookup_matches_spec() {
    assert_eq!(
        parse_preset("thumb").unwrap(),
        TransformOps {
            w: Some(200),
            h: Some(200),
            fit: FitMode::Cover,
            q: 80,
            f: OutputFormat::Webp,
        }
    );
    assert_eq!(
        parse_preset("sm").unwrap(),
        TransformOps {
            w: Some(480),
            h: None,
            fit: FitMode::Inside,
            q: 82,
            f: OutputFormat::Webp,
        }
    );
    assert_eq!(
        parse_preset("md").unwrap(),
        TransformOps {
            w: Some(960),
            h: None,
            fit: FitMode::Inside,
            q: 82,
            f: OutputFormat::Webp,
        }
    );
    assert_eq!(
        parse_preset("lg").unwrap(),
        TransformOps {
            w: Some(1600),
            h: None,
            fit: FitMode::Inside,
            q: 85,
            f: OutputFormat::Webp,
        }
    );
    let orig = parse_preset("orig").unwrap();
    assert_eq!(orig.w, None);
    assert_eq!(orig.h, None);
    assert_eq!(orig.f, OutputFormat::Orig);

    assert!(matches!(
        parse_preset("xl"),
        Err(MediaError::InvalidPreset(_))
    ));
    assert!(matches!(
        parse_preset(""),
        Err(MediaError::InvalidPreset(_))
    ));
}

#[test]
fn decode_ops_b64_validates_fields_and_bounds() {
    // `{}` encoded in base64url without padding is `e30`
    let empty = decode_ops_b64("e30", 4096).expect("empty ops");
    assert_eq!(empty.w, None);
    assert_eq!(empty.h, None);
    assert_eq!(empty.fit, FitMode::Inside);
    assert_eq!(empty.f, OutputFormat::Orig);

    let full_b64 =
        URL_SAFE_NO_PAD.encode(r#"{"w":400,"h":300,"fit":"cover","q":80,"f":"webp"}"#.as_bytes());
    assert_eq!(
        full_b64,
        "eyJ3Ijo0MDAsImgiOjMwMCwiZml0IjoiY292ZXIiLCJxIjo4MCwiZiI6IndlYnAifQ"
    );
    assert_eq!(
        decode_ops_b64(&full_b64, 4096).unwrap(),
        TransformOps {
            w: Some(400),
            h: Some(300),
            fit: FitMode::Cover,
            q: 80,
            f: OutputFormat::Webp,
        }
    );

    let width_only_b64 = URL_SAFE_NO_PAD.encode(br#"{"w":800}"#);
    assert_eq!(
        decode_ops_b64(&width_only_b64, 4096).unwrap(),
        TransformOps {
            w: Some(800),
            h: None,
            fit: FitMode::Inside,
            q: 82,
            f: OutputFormat::Webp,
        }
    );

    let invalid_cases = [
        ("not-valid-json", URL_SAFE_NO_PAD.encode(b"{bad")),
        ("padded-b64", "e30=".to_string()),
        ("w-zero", URL_SAFE_NO_PAD.encode(br#"{"w":0}"#)),
        ("h-zero", URL_SAFE_NO_PAD.encode(br#"{"h":0}"#)),
        ("w-over-4096", URL_SAFE_NO_PAD.encode(br#"{"w":4097}"#)),
        ("h-over-4096", URL_SAFE_NO_PAD.encode(br#"{"h":4097}"#)),
        ("q-zero", URL_SAFE_NO_PAD.encode(br#"{"q":0}"#)),
        ("q-over-95", URL_SAFE_NO_PAD.encode(br#"{"q":96}"#)),
        ("bad-fit", URL_SAFE_NO_PAD.encode(br#"{"fit":"fill"}"#)),
        ("bad-format", URL_SAFE_NO_PAD.encode(br#"{"f":"bmp"}"#)),
        ("unknown-field", URL_SAFE_NO_PAD.encode(br#"{"width":100}"#)),
    ];
    for (label, raw) in invalid_cases {
        let res = decode_ops_b64(&raw, 4096);
        assert!(
            matches!(res, Err(MediaError::InvalidOps(_))),
            "expected InvalidOps for case {label}, got {res:?}"
        );
    }

    // Custom max_dim enforcement
    let w_2049 = URL_SAFE_NO_PAD.encode(br#"{"w":2049}"#);
    assert!(matches!(
        decode_ops_b64(&w_2049, 2048),
        Err(MediaError::InvalidOps(_))
    ));
}

#[test]
fn hmac_image_and_video_match_node_phase1_vectors_and_verify() {
    let secret = "dev-only-media-cdn-hmac-secret-32chars";
    let exp = 1_800_000_000u64;
    let ops_b64 = "eyJ3Ijo0MDAsImgiOjMwMCwiZml0IjoiY292ZXIiLCJxIjo4MCwiZiI6IndlYnAifQ";
    let bucket = "bucket-1";
    let key = "photos/cat.jpg";

    let img_sig = sign_image_hmac(secret, exp, ops_b64, bucket, key);
    assert!(!img_sig.contains('='));
    assert_eq!(img_sig, "pOD7GIkqW_F43cAhr_0BTXczE-x3bFRJF1h_apW-YtI");

    verify_image_hmac(secret, &img_sig, exp, ops_b64, bucket, key, exp - 10).unwrap();
    verify_image_hmac(secret, &img_sig, exp, ops_b64, bucket, key, exp).unwrap();

    // Expired
    assert!(matches!(
        verify_image_hmac(secret, &img_sig, exp, ops_b64, bucket, key, exp + 1),
        Err(MediaError::ExpiredToken)
    ));

    // Tampered signature, ops, bucket, key, exp, or wrong secret
    assert!(matches!(
        verify_image_hmac(secret, "tampered", exp, ops_b64, bucket, key, exp - 10),
        Err(MediaError::InvalidSignature(_))
    ));
    assert!(matches!(
        verify_image_hmac(secret, &img_sig, exp + 1, ops_b64, bucket, key, exp - 10),
        Err(MediaError::InvalidSignature(_))
    ));
    assert!(matches!(
        verify_image_hmac(secret, &img_sig, exp, "e30", bucket, key, exp - 10),
        Err(MediaError::InvalidSignature(_))
    ));
    assert!(matches!(
        verify_image_hmac(
            secret,
            &img_sig,
            exp,
            ops_b64,
            "other-bucket",
            key,
            exp - 10
        ),
        Err(MediaError::InvalidSignature(_))
    ));
    assert!(matches!(
        verify_image_hmac(
            secret,
            &img_sig,
            exp,
            ops_b64,
            bucket,
            "photos/dog.jpg",
            exp - 10
        ),
        Err(MediaError::InvalidSignature(_))
    ));
    assert!(matches!(
        verify_image_hmac(
            "wrong-secret",
            &img_sig,
            exp,
            ops_b64,
            bucket,
            key,
            exp - 10
        ),
        Err(MediaError::InvalidSignature(_))
    ));

    let asset_id = "550e8400-e29b-41d4-a716-446655440000";
    let vs_sig = sign_video_hls_hmac(secret, exp, asset_id);
    assert!(!vs_sig.contains('='));
    assert_eq!(vs_sig, "XcT2I0hmxAKzdAuu0Ttelk8dTfyLuwbnBwxj7X-AO_E");

    verify_video_hls_hmac(secret, &vs_sig, exp, asset_id, exp - 1).unwrap();
    assert!(matches!(
        verify_video_hls_hmac(secret, &vs_sig, exp, asset_id, exp + 1),
        Err(MediaError::ExpiredToken)
    ));
    assert!(matches!(
        verify_video_hls_hmac(secret, &vs_sig, exp, "other-asset", exp - 1),
        Err(MediaError::InvalidSignature(_))
    ));
    assert!(matches!(
        verify_video_hls_hmac("wrong-secret", &vs_sig, exp, asset_id, exp - 1),
        Err(MediaError::InvalidSignature(_))
    ));
}

#[tokio::test]
async fn s3_client_signs_path_style_requests_and_executes_object_ops() {
    let payload_bytes = b"hello rustfs media engine".to_vec();
    let payload_clone = payload_bytes.clone();

    let responder: MockResponder =
        Arc::new(
            move |req| match (req.method.as_str(), req.target.as_str()) {
                ("GET", "/media-bucket/folder/my%20photo.jpg")
                    if req.headers.get("range").map(String::as_str) == Some("bytes=0-15") =>
                {
                    let prefix = &payload_clone[..16];
                    (
                        206,
                        vec![
                            (
                                "Content-Range".to_string(),
                                format!("bytes 0-15/{}", payload_clone.len()),
                            ),
                            ("Content-Type".to_string(), "image/jpeg".to_string()),
                            ("ETag".to_string(), "\"etag-123\"".to_string()),
                        ],
                        prefix.to_vec(),
                    )
                }
                ("GET", "/media-bucket/missing.jpg") => (404, vec![], b"<Error/>".to_vec()),
                ("GET", "/media-bucket/forbidden.jpg") => (403, vec![], b"<Error/>".to_vec()),
                ("GET", "/media-bucket/empty.bin")
                    if req.headers.get("range").map(String::as_str) == Some("bytes=0-15") =>
                {
                    (
                        416,
                        vec![("Content-Range".to_string(), "bytes */0".to_string())],
                        vec![],
                    )
                }
                ("HEAD", "/media-bucket/empty.bin") => (
                    200,
                    vec![
                        (
                            "Content-Type".to_string(),
                            "application/octet-stream".to_string(),
                        ),
                        ("ETag".to_string(), "\"empty-etag\"".to_string()),
                    ],
                    vec![],
                ),
                ("HEAD", "/media-bucket/folder/my%20photo.jpg") => (
                    200,
                    vec![
                        ("Content-Type".to_string(), "image/jpeg".to_string()),
                        ("ETag".to_string(), "\"etag-123\"".to_string()),
                    ],
                    vec![],
                ),
                ("GET", "/media-bucket/folder/my%20photo.jpg") => (
                    200,
                    vec![
                        ("Content-Type".to_string(), "image/jpeg".to_string()),
                        ("ETag".to_string(), "\"etag-123\"".to_string()),
                    ],
                    payload_clone.clone(),
                ),
                ("PUT", "/media-bucket/derived/out.webp") => (200, vec![], vec![]),
                ("PUT", "/media-bucket/derived/seg_0001.ts") => (200, vec![], vec![]),
                ("GET", target) if target.starts_with("/media-bucket?list-type=2") => {
                    if target.contains("prefix=empty-prefix%2F") {
                        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>"#;
                        (
                            200,
                            vec![("Content-Type".to_string(), "application/xml".to_string())],
                            xml.as_bytes().to_vec(),
                        )
                    } else if target.contains("continuation-token=page2") {
                        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>false</IsTruncated>
  <Contents><Key>derived/a/seg_0001.ts</Key></Contents>
</ListBucketResult>"#;
                        (
                            200,
                            vec![("Content-Type".to_string(), "application/xml".to_string())],
                            xml.as_bytes().to_vec(),
                        )
                    } else {
                        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>page2</NextContinuationToken>
  <Contents><Key>derived/a/master.m3u8</Key></Contents>
  <Contents><Key>derived/a/index.m3u8</Key></Contents>
</ListBucketResult>"#;
                        (
                            200,
                            vec![("Content-Type".to_string(), "application/xml".to_string())],
                            xml.as_bytes().to_vec(),
                        )
                    }
                }
                ("POST", "/media-bucket?delete=") | ("POST", "/media-bucket?delete") => {
                    (200, vec![], b"<DeleteResult/>".to_vec())
                }
                _ => (404, vec![], vec![]),
            },
        );

    let (endpoint, recorded, server_handle) = start_mock_s3_server(responder).await;
    let client = test_s3_client(endpoint);

    // 1. get_object_head_and_prefix
    let head = client
        .get_object_head_and_prefix("media-bucket", "folder/my photo.jpg", 16)
        .await
        .expect("head and prefix");
    assert_eq!(head.content_length, Some(payload_bytes.len() as u64));
    assert_eq!(head.etag.as_deref(), Some("\"etag-123\""));
    assert_eq!(head.content_type.as_deref(), Some("image/jpeg"));
    assert_eq!(head.prefix.as_ref(), &payload_bytes[..16]);

    // 404 maps to MediaError::NotFound, 403 maps to MediaError::Forbidden
    let missing = client
        .get_object_head_and_prefix("media-bucket", "missing.jpg", 16)
        .await;
    assert!(matches!(missing, Err(MediaError::NotFound(_))));

    let forbidden = client
        .get_object_head_and_prefix("media-bucket", "forbidden.jpg", 16)
        .await;
    assert!(matches!(forbidden, Err(MediaError::Forbidden(_))));

    // 0-byte object returns 416 on Range and falls back to HEAD
    let empty_head = client
        .get_object_head_and_prefix("media-bucket", "empty.bin", 16)
        .await
        .expect("empty object head");
    assert_eq!(empty_head.content_length, Some(0));
    assert!(empty_head.prefix.is_empty());
    assert_eq!(empty_head.etag.as_deref(), Some("\"empty-etag\""));

    // prefix_bytes == 0 performs HEAD without body
    let head_only = client
        .get_object_head_and_prefix("media-bucket", "folder/my photo.jpg", 0)
        .await
        .expect("head only");
    assert!(head_only.prefix.is_empty());
    assert_eq!(head_only.etag.as_deref(), Some("\"etag-123\""));

    // 2. get_object_bytes + max_bytes guard
    let obj = client
        .get_object_bytes("media-bucket", "folder/my photo.jpg", Some(1024))
        .await
        .expect("get_object_bytes");
    assert_eq!(obj.bytes.as_ref(), payload_bytes.as_slice());
    assert_eq!(obj.content_length, payload_bytes.len() as u64);

    let too_large = client
        .get_object_bytes("media-bucket", "folder/my photo.jpg", Some(10))
        .await;
    assert!(matches!(too_large, Err(MediaError::PayloadTooLarge(_))));

    // 3. get_object_to_file
    let tmp_dir = tempfile::tempdir().expect("tempdir");
    let download_path = tmp_dir.path().join("downloaded.jpg");
    let written = client
        .get_object_to_file("media-bucket", "folder/my photo.jpg", &download_path)
        .await
        .expect("get_object_to_file");
    assert_eq!(written, payload_bytes.len() as u64);
    assert_eq!(
        tokio::fs::read(&download_path).await.unwrap(),
        payload_bytes
    );

    // 4. put_object
    let put_body = Bytes::from_static(b"RIFFwebpdata");
    client
        .put_object(
            "media-bucket",
            "derived/out.webp",
            put_body.clone(),
            "image/webp",
        )
        .await
        .expect("put_object");

    // 5. put_file
    let upload_path = tmp_dir.path().join("seg_0001.ts");
    let seg_bytes = b"ts-segment-bytes-12345";
    tokio::fs::write(&upload_path, seg_bytes).await.unwrap();
    let uploaded_len = client
        .put_file(
            "media-bucket",
            "derived/seg_0001.ts",
            &upload_path,
            "video/mp2t",
        )
        .await
        .expect("put_file");
    assert_eq!(uploaded_len, seg_bytes.len() as u64);

    // 6. delete_prefix (paginated, empty match, and blank prefix guard)
    let deleted = client
        .delete_prefix("media-bucket", "derived/a/")
        .await
        .expect("delete_prefix");
    assert_eq!(deleted, 3);

    let deleted_none = client
        .delete_prefix("media-bucket", "empty-prefix/")
        .await
        .expect("delete_prefix empty");
    assert_eq!(deleted_none, 0);

    let blank_prefix = client.delete_prefix("media-bucket", "   ").await;
    assert!(matches!(blank_prefix, Err(MediaError::Config(_))));

    // Inspect recorded wire requests for SigV4 compliance
    let reqs = recorded.lock().expect("lock").clone();

    let put_req = reqs
        .iter()
        .find(|r| r.method == "PUT" && r.target == "/media-bucket/derived/out.webp")
        .expect("recorded put_object");
    let auth = put_req
        .headers
        .get("authorization")
        .expect("authorization header");
    assert!(
        auth.starts_with("AWS4-HMAC-SHA256 Credential=test-access/")
            && auth.contains("/us-east-1/s3/aws4_request,")
            && auth.contains("SignedHeaders=")
            && auth.contains("host")
            && auth.contains("Signature="),
        "unexpected SigV4 authorization header: {auth}"
    );
    assert!(put_req.headers.contains_key("x-amz-date"));
    let expected_sha = hex::encode(Sha256::digest(&put_body));
    assert_eq!(
        put_req
            .headers
            .get("x-amz-content-sha256")
            .map(String::as_str),
        Some(expected_sha.as_str())
    );
    assert_eq!(
        put_req.headers.get("content-type").map(String::as_str),
        Some("image/webp")
    );
    assert_eq!(put_req.body, put_body.as_ref());

    let put_file_req = reqs
        .iter()
        .find(|r| r.method == "PUT" && r.target == "/media-bucket/derived/seg_0001.ts")
        .expect("recorded put_file");
    assert_eq!(put_file_req.body, seg_bytes);
    let expected_seg_sha = hex::encode(Sha256::digest(seg_bytes));
    assert_eq!(
        put_file_req
            .headers
            .get("x-amz-content-sha256")
            .map(String::as_str),
        Some(expected_seg_sha.as_str())
    );

    let delete_reqs: Vec<&RecordedRequest> = reqs
        .iter()
        .filter(|r| r.method == "POST" && r.target.starts_with("/media-bucket?delete"))
        .collect();
    assert_eq!(
        delete_reqs.len(),
        2,
        "expected one DeleteObjects POST per page"
    );

    let mut all_delete_xml = String::new();
    for delete_req in delete_reqs {
        let delete_xml = String::from_utf8(delete_req.body.clone()).unwrap();
        let expected_md5 = BASE64_STANDARD.encode(Md5::digest(&delete_req.body));
        assert_eq!(
            delete_req.headers.get("content-md5").map(String::as_str),
            Some(expected_md5.as_str())
        );
        all_delete_xml.push_str(&delete_xml);
    }
    assert!(all_delete_xml.contains("<Key>derived/a/master.m3u8</Key>"));
    assert!(all_delete_xml.contains("<Key>derived/a/index.m3u8</Key>"));
    assert!(all_delete_xml.contains("<Key>derived/a/seg_0001.ts</Key>"));

    server_handle.abort();
}

#[tokio::test]
async fn delete_prefix_returns_s3_error_on_partial_delete_result_errors() {
    let responder: MockResponder =
        Arc::new(|req| match (req.method.as_str(), req.target.as_str()) {
            ("GET", target) if target.starts_with("/media-bucket?list-type=2") => {
                let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>false</IsTruncated>
  <Contents><Key>derived/b/master.m3u8</Key></Contents>
  <Contents><Key>derived/b/seg_0001.ts</Key></Contents>
</ListBucketResult>"#;
                (
                    200,
                    vec![("Content-Type".to_string(), "application/xml".to_string())],
                    xml.as_bytes().to_vec(),
                )
            }
            ("POST", "/media-bucket?delete=") | ("POST", "/media-bucket?delete") => {
                let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<DeleteResult>
  <Error>
    <Key>derived/b/seg_0001.ts</Key>
    <Code>AccessDenied</Code>
    <Message>Denied</Message>
  </Error>
</DeleteResult>"#;
                (
                    200,
                    vec![("Content-Type".to_string(), "application/xml".to_string())],
                    xml.as_bytes().to_vec(),
                )
            }
            _ => (404, vec![], vec![]),
        });

    let (endpoint, _recorded, server_handle) = start_mock_s3_server(responder).await;
    let client = test_s3_client(endpoint);

    let err = client
        .delete_prefix("media-bucket", "derived/b/")
        .await
        .expect_err("expected S3 error on <DeleteResult><Error>");
    match err {
        MediaError::S3 { status, message } => {
            assert_eq!(status, Some(200));
            assert!(message.contains("derived/b/seg_0001.ts"), "msg={message}");
            assert!(message.contains("AccessDenied"), "msg={message}");
            assert!(message.contains("Denied"), "msg={message}");
        }
        other => panic!("expected MediaError::S3, got {other:?}"),
    }

    server_handle.abort();
}

#[test]
fn m1_unicode_signature() {
    assert_eq!(
        zeno_media::crypto::sign_image_hmac(
            "fixture-only",
            1900000000,
            "e30",
            "demo",
            "ảnh/đẹp 1.png"
        ),
        "sqYjahjtlUlw6hQp8ElaVfQ6-SbB25chfsmcfKHJdks"
    );
}
