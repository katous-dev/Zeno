use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sqlx::postgres::PgPoolOptions;
use sqlx::{PgPool, Row};
use tokio::io::AsyncReadExt;
use tokio::sync::{watch, Semaphore};
use uuid::Uuid;

use crate::config::AppConfig;
use crate::error::MediaError;
use crate::ffmpeg::{build_hls_ladder, probe_video, transcode_to_hls};
use crate::magic::{detect_magic_bytes, SafeMediaType};
use crate::s3::S3Client;

const MEDIA_JOBS_NOTIFY_KEY: &str = "media:jobs:notify";
const REDIS_BRPOP_TIMEOUT_SECS: usize = 5;
const HEARTBEAT_INTERVAL_SECS: u64 = 30;
const CALLBACK_ERROR_MAX_CHARS: usize = 4000;
const CALLBACK_MAX_ATTEMPTS: usize = 5;
const CALLBACK_BASE_BACKOFF_MS: u64 = 250;
const MAGIC_PREFIX_BYTES: usize = 512;

/// RAII scratch directory guard that removes the per-job temp directory on drop.
#[derive(Debug)]
pub struct TempJobDir {
    pub path: PathBuf,
}

impl TempJobDir {
    /// Creates `<base_dir>/<job_id>`, replacing any stale directory left by a prior crash.
    pub fn new(base_dir: &Path, job_id: &str) -> Result<Self, MediaError> {
        let trimmed = job_id.trim();
        if trimmed.is_empty()
            || trimmed == "."
            || trimmed == ".."
            || !trimmed
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        {
            return Err(MediaError::Config(format!(
                "invalid job_id for TempJobDir: '{job_id}'"
            )));
        }

        let path = base_dir.join(trimmed);
        if path.exists() {
            std::fs::remove_dir_all(&path)?;
        }
        std::fs::create_dir_all(&path)?;
        Ok(Self { path })
    }
}

impl Drop for TempJobDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Job record atomically claimed from `media_jobs` joined with asset, bucket, and plan limits.
#[derive(Debug, Clone)]
pub struct ClaimedJob {
    pub job_id: Uuid,
    pub asset_id: Uuid,
    pub user_id: Uuid,
    pub bucket_id: Uuid,
    pub attempts: i32,
    pub max_attempts: i32,
    pub object_key: String,
    pub source_size_bytes: u64,
    pub derived_bucket: String,
    pub derived_prefix: String,
    pub rustfs_bucket_name: String,
    pub max_video_duration_sec: Option<u32>,
    pub max_video_transcode_bytes: Option<u64>,
}

/// Rendition descriptor sent to `POST /api/internal/media/jobs/{jobId}/complete`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HlsRenditionPayload {
    pub height: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bitrate_kbps: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub playlist_key: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WorkerJobResultStatus {
    Completed,
    Failed,
}

/// Callback body matching `completeWorkerJobSchema` in `apps/api/src/modules/media/media-uploads.service.ts`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CompleteWorkerJobPayload {
    pub status: WorkerJobResultStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub derived_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hls_renditions: Option<Vec<HlsRenditionPayload>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_detected: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Builds a `completed` callback payload matching `completeWorkerJobSchema`.
pub fn build_completed_payload(
    derived_bytes: u64,
    hls_renditions: Vec<HlsRenditionPayload>,
    width: u32,
    height: u32,
    duration_ms: u64,
    mime_detected: &str,
) -> CompleteWorkerJobPayload {
    CompleteWorkerJobPayload {
        status: WorkerJobResultStatus::Completed,
        derived_bytes: Some(derived_bytes),
        hls_renditions: Some(hls_renditions),
        width: (width > 0).then_some(width),
        height: (height > 0).then_some(height),
        duration_ms: Some(duration_ms),
        mime_detected: (!mime_detected.trim().is_empty()).then(|| mime_detected.to_string()),
        error: None,
    }
}

/// Builds a `failed` callback payload with error message truncated to 4000 characters.
pub fn build_failed_payload(error: &str) -> CompleteWorkerJobPayload {
    CompleteWorkerJobPayload {
        status: WorkerJobResultStatus::Failed,
        derived_bytes: None,
        hls_renditions: None,
        width: None,
        height: None,
        duration_ms: None,
        mime_detected: None,
        error: Some(truncate_chars(error, CALLBACK_ERROR_MAX_CHARS).to_string()),
    }
}

/// Validates plan transcode byte size and duration limits for a video job.
pub fn validate_video_limits(
    source_size_bytes: u64,
    duration_ms: u64,
    max_video_transcode_bytes: Option<u64>,
    max_video_duration_sec: Option<u32>,
) -> Result<(), MediaError> {
    if let Some(max_bytes) = max_video_transcode_bytes {
        if source_size_bytes > max_bytes {
            return Err(MediaError::PayloadTooLarge(format!(
                "VIDEO_LIMIT_EXCEEDED: video size {source_size_bytes} bytes exceeds plan limit {max_bytes} bytes"
            )));
        }
    }

    if let Some(max_sec) = max_video_duration_sec {
        let max_ms = (max_sec as u64).saturating_mul(1000);
        if duration_ms > max_ms {
            return Err(MediaError::InvalidOps(format!(
                "VIDEO_LIMIT_EXCEEDED: video duration {duration_ms}ms exceeds plan limit {max_sec}s"
            )));
        }
    }

    Ok(())
}

/// Atomically claims the next pending or expired lease `video_hls` job
/// using `FOR UPDATE OF j SKIP LOCKED`, increments `attempts`, and marks the asset `processing`.
pub async fn claim_next_job(
    pool: &PgPool,
    worker_id: &str,
) -> Result<Option<ClaimedJob>, MediaError> {
    let mut tx = pool
        .begin()
        .await
        .map_err(|e| MediaError::Internal(format!("begin claim tx failed: {e}")))?;

    let row = sqlx::query(
        r#"
        WITH candidate AS (
            SELECT j.id
            FROM media_jobs j
            JOIN media_assets a ON a.id = j.asset_id
            JOIN buckets b ON b.id = j.bucket_id AND b.workspace_id=j.workspace_id
            JOIN workspaces w ON w.id=j.workspace_id AND w.status='active' AND w.deleted_at IS NULL
            JOIN plans pl ON pl.id=w.plan_id AND pl.allow_video_hls
            WHERE j.job_type = 'video_hls'
              AND a.deleted_at IS NULL AND a.superseded_at IS NULL AND a.upload_complete
              AND a.workspace_id=j.workspace_id AND b.state='active' AND a.source_size_bytes<=pl.max_video_transcode_bytes
              AND b.deleted_at IS NULL
              AND (
                  j.status = 'pending'
                  OR (
                      j.status = 'processing'
                      AND j.locked_until < NOW()
                  )
              )
              AND j.attempts < j.max_attempts
            ORDER BY j.created_at ASC
            FOR UPDATE OF j SKIP LOCKED
            LIMIT 1
        ),
        claimed AS (
            UPDATE media_jobs j
            SET
                status = 'processing',
                attempts = j.attempts + 1,
                locked_by = $1,
                locked_at = NOW(), locked_until = NOW() + INTERVAL '90 seconds',
                started_at = COALESCE(j.started_at, NOW())
            FROM candidate c
            WHERE j.id = c.id
            RETURNING j.id, j.asset_id, j.workspace_id, j.bucket_id, j.attempts, j.max_attempts
        )
        SELECT
            c.id AS job_id,
            c.asset_id,
            c.workspace_id AS user_id,
            c.bucket_id,
            c.attempts,
            c.max_attempts,
            a.object_key,
            a.source_size_bytes,
            a.derived_bucket,
            a.derived_prefix,
            b.rustfs_bucket_name,
            p.max_video_duration_sec,
            p.max_video_transcode_bytes
        FROM claimed c
        JOIN media_assets a ON a.id = c.asset_id
        JOIN buckets b ON b.id = c.bucket_id
        JOIN workspaces u ON u.id = c.workspace_id
        JOIN plans p ON p.id = u.plan_id
        "#,
    )
    .bind(worker_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(|e| MediaError::Internal(format!("PostgreSQL claim_next_job failed: {e}")))?;

    let Some(row) = row else {
        tx.commit()
            .await
            .map_err(|e| MediaError::Internal(format!("commit empty claim tx failed: {e}")))?;
        return Ok(None);
    };

    let job_id: Uuid = row
        .try_get("job_id")
        .map_err(|e| MediaError::Internal(format!("decode job_id: {e}")))?;
    let asset_id: Uuid = row
        .try_get("asset_id")
        .map_err(|e| MediaError::Internal(format!("decode asset_id: {e}")))?;

    sqlx::query(
        r#"
        UPDATE media_assets
        SET hls_status = 'processing', updated_at = NOW()
        WHERE id = $1
          AND hls_status IN ('pending', 'processing')
        "#,
    )
    .bind(asset_id)
    .execute(&mut *tx)
    .await
    .map_err(|e| MediaError::Internal(format!("update media_assets processing failed: {e}")))?;

    tx.commit()
        .await
        .map_err(|e| MediaError::Internal(format!("commit claim tx failed: {e}")))?;

    let source_size_raw: i64 = row
        .try_get("source_size_bytes")
        .map_err(|e| MediaError::Internal(format!("decode source_size_bytes: {e}")))?;
    let max_duration_raw: Option<i32> = row
        .try_get("max_video_duration_sec")
        .map_err(|e| MediaError::Internal(format!("decode max_video_duration_sec: {e}")))?;
    let max_bytes_raw: Option<i64> = row
        .try_get("max_video_transcode_bytes")
        .map_err(|e| MediaError::Internal(format!("decode max_video_transcode_bytes: {e}")))?;

    Ok(Some(ClaimedJob {
        job_id,
        asset_id,
        user_id: row
            .try_get("user_id")
            .map_err(|e| MediaError::Internal(format!("decode user_id: {e}")))?,
        bucket_id: row
            .try_get("bucket_id")
            .map_err(|e| MediaError::Internal(format!("decode bucket_id: {e}")))?,
        attempts: row
            .try_get("attempts")
            .map_err(|e| MediaError::Internal(format!("decode attempts: {e}")))?,
        max_attempts: row
            .try_get("max_attempts")
            .map_err(|e| MediaError::Internal(format!("decode max_attempts: {e}")))?,
        object_key: row
            .try_get("object_key")
            .map_err(|e| MediaError::Internal(format!("decode object_key: {e}")))?,
        source_size_bytes: u64::try_from(source_size_raw).unwrap_or(0),
        derived_bucket: row
            .try_get("derived_bucket")
            .map_err(|e| MediaError::Internal(format!("decode derived_bucket: {e}")))?,
        derived_prefix: row
            .try_get("derived_prefix")
            .map_err(|e| MediaError::Internal(format!("decode derived_prefix: {e}")))?,
        rustfs_bucket_name: row
            .try_get("rustfs_bucket_name")
            .map_err(|e| MediaError::Internal(format!("decode rustfs_bucket_name: {e}")))?,
        max_video_duration_sec: max_duration_raw.and_then(|v| u32::try_from(v).ok()),
        max_video_transcode_bytes: max_bytes_raw.and_then(|v| u64::try_from(v).ok()),
    }))
}

/// Reclaims a stale `processing` job that already reached `attempts >= max_attempts` so it can be
/// finalized via the API failure callback rather than remaining stuck forever.
async fn claim_exhausted_stale_job(
    pool: &PgPool,
    worker_id: &str,
) -> Result<Option<(Uuid, i32)>, MediaError> {
    let row = sqlx::query(
        r#"
        WITH candidate AS (
            SELECT j.id
            FROM media_jobs j
            WHERE j.job_type = 'video_hls'
              AND j.status = 'processing'
              AND j.locked_until < NOW()
              AND j.attempts >= j.max_attempts
            ORDER BY j.locked_at ASC
            FOR UPDATE OF j SKIP LOCKED
            LIMIT 1
        )
        UPDATE media_jobs j
        SET locked_by = $1, locked_at = NOW(), locked_until = NOW() + INTERVAL '90 seconds'
        FROM candidate c
        WHERE j.id = c.id
        RETURNING j.id, j.attempts
        "#,
    )
    .bind(worker_id)
    .fetch_optional(pool)
    .await
    .map_err(|e| MediaError::Internal(format!("stale exhausted job check failed: {e}")))?;

    Ok(row.and_then(|r| Some((r.try_get("id").ok()?, r.try_get("attempts").ok()?))))
}

/// Posts the completion or failure result for `job_id` to `apps/api` internal callback endpoint,
/// retrying transient HTTP 5xx/429 and transport errors with bounded exponential backoff.
pub async fn post_job_completion(
    http: &reqwest::Client,
    api_internal_url: &str,
    internal_secret: &str,
    job_id: Uuid,
    payload: &CompleteWorkerJobPayload,
) -> Result<(), MediaError> {
    post_attempt(http, api_internal_url, internal_secret, job_id, payload, 0).await
}
async fn post_attempt(
    http: &reqwest::Client,
    api_internal_url: &str,
    internal_secret: &str,
    job_id: Uuid,
    payload: &CompleteWorkerJobPayload,
    claim: i32,
) -> Result<(), MediaError> {
    let url = format!(
        "{}/api/internal/media/jobs/{}/complete",
        api_internal_url.trim_end_matches('/'),
        job_id
    );
    let body = serde_json::to_vec(payload)
        .map_err(|e| MediaError::Internal(format!("serialize callback payload failed: {e}")))?;

    let mut last_err: Option<MediaError> = None;

    for attempt in 1..=CALLBACK_MAX_ATTEMPTS {
        match http
            .post(&url)
            .header("X-Zeno-Internal-Secret", internal_secret)
            .header("X-Zeno-Claim-Attempt", claim)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body.clone())
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => return Ok(()),
            Ok(resp) => {
                let status = resp.status();
                let code = status.as_u16();
                let text = resp.text().await.unwrap_or_default();
                let err = MediaError::Internal(format!(
                    "internal callback POST {url} failed with HTTP {status}: {}",
                    truncate_chars(text.trim(), 500)
                ));
                let retryable = code >= 500 || code == 429;
                if !retryable || attempt == CALLBACK_MAX_ATTEMPTS {
                    return Err(err);
                }
                tracing::warn!(
                    %job_id,
                    attempt,
                    max_attempts = CALLBACK_MAX_ATTEMPTS,
                    status = code,
                    "transient HTTP error posting job completion; retrying"
                );
                last_err = Some(err);
            }
            Err(req_err) => {
                let err = MediaError::Http(req_err);
                if attempt == CALLBACK_MAX_ATTEMPTS {
                    return Err(err);
                }
                tracing::warn!(
                    %job_id,
                    attempt,
                    max_attempts = CALLBACK_MAX_ATTEMPTS,
                    error = %err,
                    "transport error posting job completion; retrying"
                );
                last_err = Some(err);
            }
        }

        let delay_ms = CALLBACK_BASE_BACKOFF_MS.saturating_mul(1u64 << (attempt - 1));
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    }

    Err(last_err.unwrap_or_else(|| {
        MediaError::Internal(format!("internal callback POST {url} failed after retries"))
    }))
}

/// Executes a single claimed transcode job: downloads source video, inspects magic bytes + `ffprobe`,
/// validates plan limits, runs FFmpeg HLS + poster generation, uploads derived artifacts to S3,
/// and reports completion or failure back to `apps/api`.
pub async fn process_single_job(
    config: &AppConfig,
    pool: &PgPool,
    s3: &S3Client,
    http: &reqwest::Client,
    worker_id: &str,
    job: ClaimedJob,
) -> Result<(), MediaError> {
    let job_id = job.job_id;
    let job_id_str = job_id.to_string();
    let temp_dir = TempJobDir::new(
        &config.media_tmp_dir,
        &format!("{}-{}", job_id_str, job.attempts),
    )?;

    let hb_pool = pool.clone();
    let hb_worker = worker_id.to_string();
    let heartbeat_handle = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(HEARTBEAT_INTERVAL_SECS));
        interval.tick().await;
        loop {
            interval.tick().await;
            if let Err(err) = sqlx::query(
                r#"
                UPDATE media_jobs
                SET locked_at = NOW(), locked_until = NOW() + INTERVAL '90 seconds'
                WHERE id = $1
                  AND status = 'processing'
                  AND locked_by = $2 AND locked_until>now()
                "#,
            )
            .bind(job_id)
            .bind(&hb_worker)
            .execute(&hb_pool)
            .await
            {
                tracing::warn!(%job_id, error = %err, "worker heartbeat update failed");
            }
        }
    });

    let outcome = tokio::select! {
        result=execute_job_pipeline(config,s3,&job,&temp_dir.path)=>result,
        err=monitor_scratch(&config.media_tmp_dir)=>Err(err),
    };
    heartbeat_handle.abort();
    let _ = heartbeat_handle.await;

    match outcome {
        Ok(payload) => {
            post_attempt(
                http,
                &config.api_internal_url,
                &config.media_internal_webhook_secret,
                job_id,
                &payload,
                job.attempts,
            )
            .await?;
            tracing::info!(
                %job_id,
                asset_id = %job.asset_id,
                derived_bytes = payload.derived_bytes.unwrap_or(0),
                "completed video HLS job"
            );
            Ok(())
        }
        Err(err) => {
            let can_retry = is_retryable_error(&err) && job.attempts < job.max_attempts;
            if can_retry {
                tracing::warn!(
                    %job_id,
                    attempt = job.attempts,
                    max_attempts = job.max_attempts,
                    error = %err,
                    "transient job error; releasing lock for retry"
                );
                let msg = truncate_chars(&err.to_string(), CALLBACK_ERROR_MAX_CHARS).to_string();
                let _ = sqlx::query(
                    r#"
                    UPDATE media_jobs
                    SET status = 'pending', locked_by = NULL, locked_at = NULL, locked_until = NULL, last_error = $2
                    WHERE id = $1 AND locked_by = $3 AND status = 'processing' AND locked_until>now()
                    "#,
                )
                .bind(job_id)
                .bind(msg)
                .bind(worker_id)
                .execute(pool)
                .await;
                return Err(err);
            }

            tracing::error!(%job_id, asset_id = %job.asset_id, error = %err, "video HLS job failed");
            let failed_payload = build_failed_payload(&err.to_string());
            post_attempt(
                http,
                &config.api_internal_url,
                &config.media_internal_webhook_secret,
                job_id,
                &failed_payload,
                job.attempts,
            )
            .await?;
            Ok(())
        }
    }
}

async fn execute_job_pipeline(
    config: &AppConfig,
    s3: &S3Client,
    job: &ClaimedJob,
    work_dir: &Path,
) -> Result<CompleteWorkerJobPayload, MediaError> {
    validate_video_limits(
        job.source_size_bytes,
        0,
        job.max_video_transcode_bytes,
        None,
    )?;

    let source_path = work_dir.join("source.bin");
    let downloaded_bytes = s3
        .get_object_to_file(&job.rustfs_bucket_name, &job.object_key, &source_path)
        .await?;

    validate_video_limits(downloaded_bytes, 0, job.max_video_transcode_bytes, None)?;

    let prefix = read_file_prefix(&source_path, MAGIC_PREFIX_BYTES).await?;
    let detected = detect_magic_bytes(&prefix, Some(&job.object_key));
    if !matches!(detected, SafeMediaType::Mp4 | SafeMediaType::Webm) {
        return Err(MediaError::UnsupportedMediaType(format!(
            "source video must be MP4 or WebM (detected {})",
            detected.content_type()
        )));
    }

    let metadata = probe_video(&source_path).await?;
    validate_video_limits(
        downloaded_bytes,
        metadata.duration_ms,
        job.max_video_transcode_bytes,
        job.max_video_duration_sec,
    )?;

    let ladder = build_hls_ladder(metadata.width, metadata.height);
    if ladder.is_empty() {
        return Err(MediaError::UnsupportedMediaType(
            "source video dimensions are too small for HLS transcoding".to_string(),
        ));
    }

    let output_dir = work_dir.join("out");
    let summary = transcode_to_hls(
        &source_path,
        &output_dir,
        &ladder,
        &metadata,
        config.ffmpeg_threads,
    )
    .await?;

    let prefix_clean = job.derived_prefix.trim_end_matches('/');
    if summary.total_bytes > 8 * 1024 * 1024 * 1024 {
        return Err(MediaError::PayloadTooLarge(
            "derived output exceeds job limit".into(),
        ));
    }
    for file in &summary.files {
        let dest_key = if prefix_clean.is_empty() {
            file.rel_path.clone()
        } else {
            format!("{prefix_clean}/{}", file.rel_path)
        };
        s3.put_file(
            &job.derived_bucket,
            &dest_key,
            &file.abs_path,
            file.content_type,
        )
        .await?;
    }

    let renditions = summary
        .renditions
        .iter()
        .map(|r| HlsRenditionPayload {
            height: r.height,
            width: Some(r.width),
            bitrate_kbps: Some(r.bitrate_kbps),
            playlist_key: Some(r.playlist_rel.clone()),
        })
        .collect();

    Ok(build_completed_payload(
        summary.total_bytes,
        renditions,
        metadata.width,
        metadata.height,
        metadata.duration_ms,
        detected.content_type(),
    ))
}

async fn read_file_prefix(path: &Path, max_len: usize) -> Result<Vec<u8>, MediaError> {
    let mut file = tokio::fs::File::open(path).await?;
    let mut buf = vec![0u8; max_len];
    let mut read_total = 0;
    while read_total < max_len {
        let n = file.read(&mut buf[read_total..]).await?;
        if n == 0 {
            break;
        }
        read_total += n;
    }
    buf.truncate(read_total);
    Ok(buf)
}

fn is_retryable_error(err: &MediaError) -> bool {
    match err {
        MediaError::S3 { status, .. } => matches!(status, None | Some(500..=599) | Some(429)),
        MediaError::Http(_) | MediaError::Io(_) => true,
        _ => false,
    }
}

/// Runs the `media-worker` daemon loop: sweeps PostgreSQL `media_jobs`, listens for fast Redis
/// `BRPOP media:jobs:notify 5` wake-up signals, executes jobs concurrently up to `worker_concurrency`,
/// and drains active jobs on SIGINT/SIGTERM.
pub async fn serve(config: AppConfig) -> Result<(), MediaError> {
    tokio::fs::create_dir_all(&config.media_tmp_dir).await?;

    let max_pg_conns = (config.worker_concurrency as u32).saturating_add(4).max(8);
    crate::config::video_encoder()?;
    let pool = PgPoolOptions::new()
        .max_connections(max_pg_conns)
        .connect(&config.database_url)
        .await
        .map_err(|e| {
            MediaError::Internal(format!("worker failed to connect to PostgreSQL: {e}"))
        })?;

    let redis_client = match redis::Client::open(config.redis_url.as_str()) {
        Ok(client) => Some(client),
        Err(err) => {
            tracing::warn!(error = %err, "invalid REDIS_URL; worker will poll PostgreSQL every 5s");
            None
        }
    };

    let s3 = S3Client::from_app_config(&config)?;
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .build()?;

    let worker_id = format!(
        "zeno-media-worker-{}-{}",
        std::process::id(),
        Uuid::new_v4()
    );
    cleanup_stale(&pool, &config.media_tmp_dir).await?;
    let semaphore = Arc::new(Semaphore::new(config.worker_concurrency));
    let (shutdown_tx, mut shutdown_rx) = watch::channel(false);

    tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        let _ = shutdown_tx.send(true);
    });

    tracing::info!(
        %worker_id,
        concurrency = config.worker_concurrency,
        ffmpeg_threads = config.ffmpeg_threads,
        tmp_dir = %config.media_tmp_dir.display(),
        "media-worker loop started"
    );

    let config = Arc::new(config);
    let mut redis_conn: Option<redis::aio::MultiplexedConnection> = None;

    loop {
        if *shutdown_rx.borrow() {
            break;
        }

        let permit = tokio::select! {
            res = semaphore.clone().acquire_owned() => {
                res.map_err(|_| MediaError::Internal("worker semaphore closed".to_string()))?
            }
            _ = shutdown_rx.changed() => {
                break;
            }
        };

        if *shutdown_rx.borrow() {
            drop(permit);
            break;
        }

        if let Ok(Some((stale_job_id, claim))) = claim_exhausted_stale_job(&pool, &worker_id).await
        {
            let _ = post_attempt(
                &http,
                &config.api_internal_url,
                &config.media_internal_webhook_secret,
                stale_job_id,
                &build_failed_payload("worker lock expired after exceeding max attempts"),
                claim,
            )
            .await;
            drop(permit);
            continue;
        }

        match claim_next_job(&pool, &worker_id).await {
            Ok(Some(job)) => {
                let cfg = Arc::clone(&config);
                let pool_c = pool.clone();
                let s3_c = s3.clone();
                let http_c = http.clone();
                let worker_c = worker_id.clone();

                tokio::spawn(async move {
                    let _permit = permit;
                    if let Err(err) =
                        process_single_job(&cfg, &pool_c, &s3_c, &http_c, &worker_c, job).await
                    {
                        tracing::warn!(error = %err, "worker job execution returned error");
                    }
                });
                continue;
            }
            Ok(None) => {
                drop(permit);
            }
            Err(err) => {
                drop(permit);
                tracing::error!(error = %err, "failed to claim next media job from PostgreSQL");
            }
        }

        tokio::select! {
            _ = wait_for_wake_signal(&redis_client, &mut redis_conn) => {}
            _ = shutdown_rx.changed() => {
                break;
            }
        }
    }

    tracing::info!(%worker_id, "media-worker shutting down; waiting for active jobs");
    let _ = semaphore
        .acquire_many(config.worker_concurrency as u32)
        .await;
    tracing::info!(%worker_id, "media-worker shutdown complete");
    Ok(())
}

async fn wait_for_wake_signal(
    redis_client: &Option<redis::Client>,
    cached_conn: &mut Option<redis::aio::MultiplexedConnection>,
) {
    let Some(client) = redis_client else {
        tokio::time::sleep(Duration::from_secs(REDIS_BRPOP_TIMEOUT_SECS as u64)).await;
        return;
    };

    if cached_conn.is_none() {
        match client.get_multiplexed_async_connection().await {
            Ok(conn) => *cached_conn = Some(conn),
            Err(err) => {
                tracing::warn!(error = %err, "Redis wake-up connect failed; falling back to 5s sleep");
                tokio::time::sleep(Duration::from_secs(REDIS_BRPOP_TIMEOUT_SECS as u64)).await;
                return;
            }
        }
    }

    if let Some(conn) = cached_conn.as_mut() {
        let res: redis::RedisResult<Option<(String, String)>> = redis::cmd("BRPOP")
            .arg(MEDIA_JOBS_NOTIFY_KEY)
            .arg(REDIS_BRPOP_TIMEOUT_SECS)
            .query_async(conn)
            .await;

        if let Err(err) = res {
            tracing::warn!(error = %err, "Redis BRPOP wake-up failed; resetting connection");
            *cached_conn = None;
            tokio::time::sleep(Duration::from_secs(REDIS_BRPOP_TIMEOUT_SECS as u64)).await;
        }
    }
}

async fn wait_for_shutdown_signal() {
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
}

fn truncate_chars(s: &str, max_chars: usize) -> &str {
    match s.char_indices().nth(max_chars) {
        Some((idx, _)) => &s[..idx],
        None => s,
    }
}

async fn cleanup_stale(pool: &PgPool, base: &Path) -> Result<(), MediaError> {
    let mut entries = tokio::fs::read_dir(base).await?;
    while let Some(entry) = entries.next_entry().await? {
        if !entry.file_type().await?.is_dir() {
            continue;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some((raw, attempt)) = name.rsplit_once('-') else {
            continue;
        };
        let (Ok(id), Ok(n)) = (Uuid::parse_str(raw), attempt.parse::<i32>()) else {
            continue;
        };
        let stale=sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT FROM media_jobs WHERE id=$1 AND (attempts>$2 OR status IN ('completed','failed','cancelled')))")
            .bind(id).bind(n).fetch_one(pool).await.map_err(|_|MediaError::Internal("scratch lease check failed".into()))?;
        if stale {
            tokio::fs::remove_dir_all(entry.path()).await?;
        }
    }
    Ok(())
}

async fn scratch_size(root: &Path, limit: u64) -> Result<u64, MediaError> {
    let mut dirs = vec![root.to_path_buf()];
    let mut total = 0u64;
    while let Some(dir) = dirs.pop() {
        let mut entries = tokio::fs::read_dir(dir).await?;
        while let Some(entry) = entries.next_entry().await? {
            let kind = entry.file_type().await?;
            if kind.is_dir() {
                dirs.push(entry.path())
            } else if kind.is_file() {
                total = total.saturating_add(entry.metadata().await?.len());
                if total > limit {
                    return Err(MediaError::PayloadTooLarge(
                        "scratch budget exceeded".into(),
                    ));
                }
            }
        }
    }
    Ok(total)
}
async fn monitor_scratch(root: &Path) -> MediaError {
    let limit = std::env::var("MEDIA_SCRATCH_MAX_BYTES")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(16u64 << 30);
    loop {
        if let Err(e) = scratch_size(root, limit).await {
            return e;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}
#[tokio::test]
async fn scratch_limit() {
    let tmp = tempfile::tempdir().unwrap();
    let guard = TempJobDir::new(tmp.path(), "test-1").unwrap();
    tokio::fs::write(guard.path.join("test"), b"abc")
        .await
        .unwrap();
    assert!(scratch_size(tmp.path(), 2).await.is_err());
    drop(guard);
    assert_eq!(scratch_size(tmp.path(), 2).await.unwrap(), 0);
}
