use std::collections::HashMap;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_MAX_AGE, CACHE_CONTROL, CONTENT_DISPOSITION, CONTENT_SECURITY_POLICY,
    CONTENT_TYPE, ORIGIN, VARY, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use bytes::Bytes;
use serde_json::json;
use tokio::net::TcpListener;
use tokio::sync::Semaphore;
use uuid::Uuid;

use crate::cache::DiskLruCache;
use crate::config::AppConfig;
use crate::crypto::{
    decode_ops_b64, parse_preset, verify_image_hmac, verify_video_hls_hmac, OutputFormat,
    TransformOps,
};
use crate::error::MediaError;
use crate::hls::rewrite_m3u8_with_token;
use crate::image_ops::{transform_image, TransformLimits};
use crate::magic::{detect_magic_bytes, SafeMediaType};
use crate::metadata::{BucketAccessMeta, MetadataLookup, PgRedisMetadataRepo};
use crate::s3::S3Client;

const CACHE_CONTROL_PUBLIC: &str = "public, max-age=31536000, immutable";
const CACHE_CONTROL_PRIVATE: &str = "private, no-store";
const MAGIC_PREFIX_BYTES: usize = 512;

/// Shared state for the `media-gateway` Axum HTTP server.
pub struct GatewayState {
    pub config: AppConfig,
    pub s3: S3Client,
    pub metadata: Arc<dyn MetadataLookup>,
    pub cache: DiskLruCache,
    pub transform_semaphore: Arc<Semaphore>,
}

impl GatewayState {
    /// Builds `GatewayState` from `AppConfig`, `S3Client`, and a `MetadataLookup` implementation.
    pub fn new(
        config: AppConfig,
        s3: S3Client,
        metadata: Arc<dyn MetadataLookup>,
    ) -> Self {
        let cache = DiskLruCache::new(config.media_cache_dir.clone(), config.media_cache_max_bytes);
        let transform_semaphore = Arc::new(Semaphore::new(config.max_concurrent_transforms));
        Self {
            config,
            s3,
            metadata,
            cache,
            transform_semaphore,
        }
    }
}

/// Error wrapper so `MediaError` converts into a hardened gateway HTTP response.
struct GatewayError(MediaError);

impl From<MediaError> for GatewayError {
    fn from(err: MediaError) -> Self {
        Self(err)
    }
}

impl IntoResponse for GatewayError {
    fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.0.http_status())
            .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let public_message = match &self.0 {
            MediaError::Internal(_) | MediaError::Config(_) => {
                tracing::error!(error = %self.0, "gateway error");
                "Internal server error".to_string()
            }
            MediaError::S3 { .. } | MediaError::Io(_) | MediaError::Http(_) => {
                tracing::error!(error = %self.0, "gateway error");
                "Upstream storage error".to_string()
            }
            other => other.to_string(),
        };
        let body = Json(json!({ "error": public_message }));
        let mut resp = (status, body).into_response();
        apply_security_headers(resp.headers_mut());
        resp
    }
}

/// Builds the Axum router for `media-gateway`.
pub fn build_router(state: Arc<GatewayState>) -> Router {
    Router::new()
        .route("/health", get(handle_health))
        .route(
            "/p/{preset}/{bucket}/{*key}",
            get(handle_public_image).options(handle_bucket_preflight_p),
        )
        .route(
            "/s/{sig}/{exp}/{ops}/{bucket}/{*key}",
            get(handle_signed_image).options(handle_bucket_preflight_s),
        )
        .route(
            "/v/{asset_id}/{*rest}",
            get(handle_public_video).options(handle_asset_preflight_v),
        )
        .route(
            "/vs/{first}/{*tail}",
            get(handle_signed_video).options(handle_asset_preflight_vs),
        )
        .with_state(state)
}

/// Starts the `media-gateway` HTTP server on `0.0.0.0:{config.port}` with graceful shutdown.
pub async fn serve(config: AppConfig) -> Result<(), MediaError> {
    let s3 = S3Client::from_app_config(&config)?;
    let repo = PgRedisMetadataRepo::from_app_config(&config).await?;
    let state = Arc::new(GatewayState::new(config.clone(), s3, Arc::new(repo)));
    let app = build_router(state);

    let addr = format!("0.0.0.0:{}", config.port);
    let listener = TcpListener::bind(&addr).await?;
    tracing::info!(%addr, "media-gateway listening");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|e| MediaError::Internal(format!("gateway server error: {e}")))
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("media-gateway shutting down gracefully");
}

async fn handle_health() -> impl IntoResponse {
    Json(json!({
        "status": "ok",
        "mode": "gateway",
    }))
}

async fn handle_public_image(
    State(state): State<Arc<GatewayState>>,
    Path((preset, bucket, raw_key)): Path<(String, String, String)>,
    req_headers: HeaderMap,
) -> Result<Response, GatewayError> {
    let ops = parse_preset(&preset)?;
    let key = validate_relative_path(&raw_key)?;

    let meta = lookup_bucket_or_err(&state, &bucket).await?;
    if !meta.is_public_read {
        return Err(MediaError::Forbidden("bucket is private".to_string()).into());
    }

    let req_origin = extract_origin(&req_headers);
    let ops_desc = format!("preset:{preset}");
    serve_image_or_passthrough(&state, &meta, &key, ops, &ops_desc, req_origin).await
}

async fn handle_signed_image(
    State(state): State<Arc<GatewayState>>,
    Path((sig, exp_raw, ops_b64, bucket, raw_key)): Path<(String, String, String, String, String)>,
    req_headers: HeaderMap,
) -> Result<Response, GatewayError> {
    let key = validate_relative_path(&raw_key)?;
    let exp = exp_raw
        .parse::<u64>()
        .map_err(|_| MediaError::InvalidSignature("invalid expiration timestamp".to_string()))?;

    verify_image_hmac(
        &state.config.media_cdn_hmac_secret,
        &sig,
        exp,
        &ops_b64,
        &bucket,
        &key,
        now_secs(),
    )?;

    let ops = decode_ops_b64(&ops_b64, state.config.max_output_dim)?;
    let meta = lookup_bucket_or_err(&state, &bucket).await?;

    let req_origin = extract_origin(&req_headers);
    let ops_desc = format!("ops:{ops_b64}");
    serve_image_or_passthrough(&state, &meta, &key, ops, &ops_desc, req_origin).await
}

async fn handle_public_video(
    State(state): State<Arc<GatewayState>>,
    Path((asset_id, raw_rest)): Path<(String, String)>,
    req_headers: HeaderMap,
) -> Result<Response, GatewayError> {
    let rest = validate_relative_path(&raw_rest)?;
    let req_origin = extract_origin(&req_headers);
    serve_video_asset(&state, &asset_id, &rest, None, true, req_origin).await
}

async fn handle_signed_video(
    State(state): State<Arc<GatewayState>>,
    Path((first, tail)): Path<(String, String)>,
    Query(query): Query<HashMap<String, String>>,
    req_headers: HeaderMap,
) -> Result<Response, GatewayError> {
    let req_origin = extract_origin(&req_headers);
    let (asset_id, rest, sig, exp) = parse_signed_video_route(&first, &tail, &query)?;

    verify_video_hls_hmac(
        &state.config.media_cdn_hmac_secret,
        &sig,
        exp,
        &asset_id,
        now_secs(),
    )?;

    serve_video_asset(
        &state,
        &asset_id,
        &rest,
        Some((&sig, exp)),
        false,
        req_origin,
    )
    .await
}

async fn handle_bucket_preflight_p(
    State(state): State<Arc<GatewayState>>,
    Path((_preset, bucket, _raw_key)): Path<(String, String, String)>,
    req_headers: HeaderMap,
) -> Result<Response, GatewayError> {
    let meta = lookup_bucket_or_err(&state, &bucket).await?;
    Ok(build_preflight_response(&meta, extract_origin(&req_headers)))
}

async fn handle_bucket_preflight_s(
    State(state): State<Arc<GatewayState>>,
    Path((_sig, _exp, _ops, bucket, _raw_key)): Path<(String, String, String, String, String)>,
    req_headers: HeaderMap,
) -> Result<Response, GatewayError> {
    let meta = lookup_bucket_or_err(&state, &bucket).await?;
    Ok(build_preflight_response(&meta, extract_origin(&req_headers)))
}

async fn handle_asset_preflight_v(
    State(state): State<Arc<GatewayState>>,
    Path((asset_id, _raw_rest)): Path<(String, String)>,
    req_headers: HeaderMap,
) -> Result<Response, GatewayError> {
    let asset = state
        .metadata
        .get_asset_video_meta(&asset_id)
        .await?
        .ok_or_else(|| MediaError::NotFound("video asset not found".to_string()))?;
    ensure_bucket_accessible(&asset.bucket)?;
    Ok(build_preflight_response(
        &asset.bucket,
        extract_origin(&req_headers),
    ))
}

async fn handle_asset_preflight_vs(
    State(state): State<Arc<GatewayState>>,
    Path((first, tail)): Path<(String, String)>,
    req_headers: HeaderMap,
) -> Result<Response, GatewayError> {
    let asset_id = extract_signed_video_asset_id(&first, &tail)?;
    let asset = state
        .metadata
        .get_asset_video_meta(&asset_id)
        .await?
        .ok_or_else(|| MediaError::NotFound("video asset not found".to_string()))?;
    ensure_bucket_accessible(&asset.bucket)?;
    Ok(build_preflight_response(
        &asset.bucket,
        extract_origin(&req_headers),
    ))
}

async fn serve_image_or_passthrough(
    state: &Arc<GatewayState>,
    bucket: &BucketAccessMeta,
    key: &str,
    ops: TransformOps,
    ops_desc: &str,
    req_origin: Option<&str>,
) -> Result<Response, GatewayError> {
    let is_passthrough = ops.f == OutputFormat::Orig && ops.w.is_none() && ops.h.is_none();

    let head = state
        .s3
        .get_object_head_and_prefix(&bucket.rustfs_bucket_name, key, MAGIC_PREFIX_BYTES)
        .await?;

    if is_passthrough {
        let prefix_type = detect_magic_bytes(&head.prefix, Some(key));
        let obj = state
            .s3
            .get_object_bytes(&bucket.rustfs_bucket_name, key, None)
            .await?;

        // Re-inspect downloaded payload to prevent TOCTOU mismatches.
        let detected = if prefix_type == SafeMediaType::UnsafeOrUnknown {
            SafeMediaType::UnsafeOrUnknown
        } else {
            detect_magic_bytes(&obj.bytes, Some(key))
        };

        let (content_type, disposition) = if detected.is_safe_inline() {
            (detected.content_type(), "inline")
        } else {
            ("application/octet-stream", "attachment")
        };

        return Ok(build_media_response(
            obj.bytes,
            content_type,
            disposition,
            bucket,
            req_origin,
        ));
    }

    if let Some(len) = head.content_length {
        if len > state.config.max_input_bytes {
            return Err(MediaError::PayloadTooLarge(format!(
                "source object size {len} exceeds max_input_bytes {}",
                state.config.max_input_bytes
            ))
            .into());
        }
    }

    let head_type = detect_magic_bytes(&head.prefix, Some(key));
    if !head_type.is_raster_image() {
        return Err(MediaError::UnsupportedMediaType(format!(
            "cannot transform non-raster object (detected {})",
            head_type.content_type()
        ))
        .into());
    }

    let cache_key = head
        .etag
        .as_deref()
        .map(|etag| DiskLruCache::build_key(&bucket.rustfs_bucket_name, key, etag, ops_desc));

    if state.cache.is_enabled() {
        if let Some(ref ckey) = cache_key {
            match state.cache.get(ckey) {
                Ok(Some(cached)) => {
                    return Ok(build_media_response(
                        cached.bytes,
                        &cached.content_type,
                        "inline",
                        bucket,
                        req_origin,
                    ));
                }
                Ok(None) => {}
                Err(err) => {
                    tracing::warn!(cache_key = %ckey, error = %err, "disk LRU cache read error");
                }
            }
        }
    }

    let obj = state
        .s3
        .get_object_bytes(
            &bucket.rustfs_bucket_name,
            key,
            Some(state.config.max_input_bytes),
        )
        .await?;

    let full_type = detect_magic_bytes(&obj.bytes, Some(key));
    if !full_type.is_raster_image() {
        return Err(MediaError::UnsupportedMediaType(format!(
            "cannot transform non-raster object (detected {})",
            full_type.content_type()
        ))
        .into());
    }

    let limits = TransformLimits::from_app_config(&state.config);
    let permit = state
        .transform_semaphore
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| MediaError::Internal("transform concurrency semaphore closed".to_string()))?;

    let input_bytes = obj.bytes;
    let transformed = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        transform_image(&input_bytes, &ops, &limits)
    })
    .await
    .map_err(|e| MediaError::Internal(format!("transform worker panicked: {e}")))??;

    if state.cache.is_enabled() {
        let final_cache_key = cache_key.or_else(|| {
            obj.etag
                .as_deref()
                .map(|etag| DiskLruCache::build_key(&bucket.rustfs_bucket_name, key, etag, ops_desc))
        });
        if let Some(ref ckey) = final_cache_key {
            if let Err(err) = state
                .cache
                .put(ckey, transformed.content_type, &transformed.bytes)
            {
                tracing::warn!(cache_key = %ckey, error = %err, "disk LRU cache write error");
            }
        }
    }

    Ok(build_media_response(
        transformed.bytes,
        transformed.content_type,
        "inline",
        bucket,
        req_origin,
    ))
}

async fn serve_video_asset(
    state: &Arc<GatewayState>,
    asset_id: &str,
    rest: &str,
    signed_token: Option<(&str, u64)>,
    require_public_bucket: bool,
    req_origin: Option<&str>,
) -> Result<Response, GatewayError> {
    if rest != "poster.webp" && !rest.starts_with("hls/") {
        return Err(MediaError::NotFound("unsupported video asset path".to_string()).into());
    }

    let asset = state
        .metadata
        .get_asset_video_meta(asset_id)
        .await?
        .ok_or_else(|| MediaError::NotFound("video asset not found".to_string()))?;

    ensure_bucket_accessible(&asset.bucket)?;
    if require_public_bucket && !asset.bucket.is_public_read {
        return Err(MediaError::Forbidden("bucket is private".to_string()).into());
    }
    if asset.hls_status != "ready" {
        return Err(MediaError::NotFound("video HLS is not ready".to_string()).into());
    }

    let prefix = asset.derived_prefix.trim_end_matches('/');
    let s3_key = format!("{prefix}/{rest}");
    let obj = state
        .s3
        .get_object_bytes(&asset.derived_bucket, &s3_key, None)
        .await?;

    let detected = detect_magic_bytes(&obj.bytes, Some(rest));
    if rest.ends_with(".m3u8") {
        if detected != SafeMediaType::HlsPlaylist {
            return Err(MediaError::UnsupportedMediaType(
                "invalid HLS playlist payload".to_string(),
            )
            .into());
        }
        let text = std::str::from_utf8(&obj.bytes).map_err(|_| {
            MediaError::UnsupportedMediaType("HLS playlist is not valid UTF-8".to_string())
        })?;
        let body_bytes = match signed_token {
            Some((token, exp)) => Bytes::from(rewrite_m3u8_with_token(text, token, exp)),
            None => obj.bytes,
        };
        return Ok(build_media_response(
            body_bytes,
            SafeMediaType::HlsPlaylist.content_type(),
            "inline",
            &asset.bucket,
            req_origin,
        ));
    }

    let (content_type, disposition) = if detected.is_safe_inline() {
        (detected.content_type(), "inline")
    } else {
        ("application/octet-stream", "attachment")
    };

    Ok(build_media_response(
        obj.bytes,
        content_type,
        disposition,
        &asset.bucket,
        req_origin,
    ))
}

async fn lookup_bucket_or_err(
    state: &GatewayState,
    bucket_name: &str,
) -> Result<BucketAccessMeta, GatewayError> {
    let meta = state
        .metadata
        .get_bucket_meta(bucket_name)
        .await?
        .ok_or_else(|| MediaError::NotFound(format!("bucket '{bucket_name}' not found")))?;
    ensure_bucket_accessible(&meta)?;
    Ok(meta)
}

fn ensure_bucket_accessible(meta: &BucketAccessMeta) -> Result<(), MediaError> {
    if meta.deleted {
        return Err(MediaError::NotFound(format!(
            "bucket '{}' has been deleted",
            meta.rustfs_bucket_name
        )));
    }
    if meta.user_suspended {
        return Err(MediaError::Forbidden("account is suspended".to_string()));
    }
    if !meta.cdn_enabled {
        return Err(MediaError::Forbidden("CDN is disabled for this bucket".to_string()));
    }
    Ok(())
}

fn parse_signed_video_route(
    first: &str,
    tail: &str,
    query: &HashMap<String, String>,
) -> Result<(String, String, String, u64), MediaError> {
    let trimmed_tail = tail.trim_start_matches('/');
    if Uuid::parse_str(first).is_ok() {
        let rest = validate_relative_path(trimmed_tail)?;
        let token = query
            .get("token")
            .filter(|t| !t.is_empty())
            .cloned()
            .ok_or_else(|| MediaError::InvalidSignature("missing HLS token".to_string()))?;
        let exp = query
            .get("exp")
            .and_then(|v| v.parse::<u64>().ok())
            .ok_or_else(|| MediaError::InvalidSignature("missing or invalid exp".to_string()))?;
        return Ok((first.to_string(), rest, token, exp));
    }

    let (exp_str, after_exp) = trimmed_tail
        .split_once('/')
        .ok_or_else(|| MediaError::NotFound("invalid signed video path".to_string()))?;
    let (asset_id, raw_rest) = after_exp
        .split_once('/')
        .ok_or_else(|| MediaError::NotFound("invalid signed video path".to_string()))?;

    let exp = exp_str
        .parse::<u64>()
        .map_err(|_| MediaError::InvalidSignature("invalid expiration timestamp".to_string()))?;
    let rest = validate_relative_path(raw_rest)?;

    if let Some(q_token) = query.get("token") {
        if q_token != first {
            return Err(MediaError::InvalidSignature(
                "query token does not match signed URL".to_string(),
            ));
        }
    }
    if let Some(q_exp_str) = query.get("exp") {
        if !query.contains_key("token") {
            return Err(MediaError::InvalidSignature(
                "query exp provided without token".to_string(),
            ));
        }
        let q_exp = q_exp_str
            .parse::<u64>()
            .map_err(|_| MediaError::InvalidSignature("invalid query expiration".to_string()))?;
        if q_exp != exp {
            return Err(MediaError::InvalidSignature(
                "query exp does not match signed URL".to_string(),
            ));
        }
    }

    Ok((asset_id.to_string(), rest, first.to_string(), exp))
}

fn extract_signed_video_asset_id(first: &str, tail: &str) -> Result<String, MediaError> {
    if Uuid::parse_str(first).is_ok() {
        return Ok(first.to_string());
    }
    let trimmed_tail = tail.trim_start_matches('/');
    let (_, after_exp) = trimmed_tail
        .split_once('/')
        .ok_or_else(|| MediaError::NotFound("invalid signed video path".to_string()))?;
    let (asset_id, _) = after_exp
        .split_once('/')
        .ok_or_else(|| MediaError::NotFound("invalid signed video path".to_string()))?;
    Ok(asset_id.to_string())
}

fn validate_relative_path(raw: &str) -> Result<String, MediaError> {
    let trimmed = raw.trim_start_matches('/');
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains('\\') {
        return Err(MediaError::InvalidOps("invalid object key".to_string()));
    }
    if trimmed
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return Err(MediaError::InvalidOps("invalid object key".to_string()));
    }
    Ok(trimmed.to_string())
}

fn build_media_response(
    bytes: Bytes,
    content_type: &str,
    content_disposition: &str,
    bucket: &BucketAccessMeta,
    req_origin: Option<&str>,
) -> Response {
    let mut resp = Response::new(Body::from(bytes));
    *resp.status_mut() = StatusCode::OK;

    let headers = resp.headers_mut();
    if let Ok(val) = HeaderValue::from_str(content_type) {
        headers.insert(CONTENT_TYPE, val);
    }
    if let Ok(val) = HeaderValue::from_str(content_disposition) {
        headers.insert(CONTENT_DISPOSITION, val);
    }

    let cache_control = if bucket.is_public_read {
        CACHE_CONTROL_PUBLIC
    } else {
        CACHE_CONTROL_PRIVATE
    };
    headers.insert(CACHE_CONTROL, HeaderValue::from_static(cache_control));
    apply_security_headers(headers);
    apply_cors_headers(headers, req_origin, &bucket.cdn_cors_origins);

    resp
}

fn build_preflight_response(bucket: &BucketAccessMeta, req_origin: Option<&str>) -> Response {
    let cors = resolve_cors(req_origin, &bucket.cdn_cors_origins);
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = if cors.allowed {
        StatusCode::NO_CONTENT
    } else {
        StatusCode::FORBIDDEN
    };

    let headers = resp.headers_mut();
    apply_security_headers(headers);
    apply_cors_decision(headers, &cors);

    if cors.allowed {
        headers.insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET, HEAD, OPTIONS"),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("Range, Content-Type"),
        );
        headers.insert(ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    }

    resp
}

fn apply_security_headers(headers: &mut HeaderMap) {
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static("sandbox"));
}

struct CorsDecision {
    allowed: bool,
    allow_origin_header: Option<HeaderValue>,
    vary_origin: bool,
}

fn resolve_cors(req_origin: Option<&str>, allowed_origins: &[String]) -> CorsDecision {
    if allowed_origins.iter().any(|o| o.trim() == "*") {
        return CorsDecision {
            allowed: true,
            allow_origin_header: Some(HeaderValue::from_static("*")),
            vary_origin: false,
        };
    }

    let matched = req_origin.and_then(|origin| {
        allowed_origins
            .iter()
            .find(|allowed| allowed.trim() == origin)
            .and_then(|_| HeaderValue::from_str(origin).ok())
    });

    CorsDecision {
        allowed: matched.is_some(),
        allow_origin_header: matched,
        vary_origin: true,
    }
}

fn apply_cors_headers(
    headers: &mut HeaderMap,
    req_origin: Option<&str>,
    allowed_origins: &[String],
) {
    let cors = resolve_cors(req_origin, allowed_origins);
    apply_cors_decision(headers, &cors);
}

fn apply_cors_decision(headers: &mut HeaderMap, cors: &CorsDecision) {
    if let Some(ref val) = cors.allow_origin_header {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, val.clone());
    }
    if cors.vary_origin {
        headers.insert(VARY, HeaderValue::from_static("Origin"));
    }
}

fn extract_origin(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
