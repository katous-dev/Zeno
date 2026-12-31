use async_trait::async_trait;
use redis::aio::ConnectionManager;
use redis::AsyncCommands;
use serde::{Deserialize, Serialize};
use sqlx::postgres::{PgPoolOptions, PgRow};
use sqlx::types::Json;
use sqlx::{PgPool, Row};
use uuid::Uuid;

use crate::config::AppConfig;
use crate::error::MediaError;

const BUCKET_META_TTL_SECS: u64 = 30;
const PG_MAX_CONNECTIONS: u32 = 10;

/// Bucket and owner access flags evaluated by `media-gateway` on CDN reads.
/// Note: `is_over_quota` is intentionally excluded — over-quota tenants never lose CDN read access.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct BucketAccessMeta {
    pub bucket_id: Uuid,
    pub user_id: Uuid,
    pub rustfs_bucket_name: String,
    pub is_public_read: bool,
    pub cdn_enabled: bool,
    pub cdn_cors_origins: Vec<String>,
    pub deleted: bool,
    pub user_suspended: bool,
}

/// Video asset metadata joined with its owning bucket access policy.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AssetVideoMeta {
    pub asset_id: Uuid,
    pub bucket: BucketAccessMeta,
    pub derived_bucket: String,
    pub derived_prefix: String,
    pub hls_status: String,
}

/// Lookup abstraction for bucket and video asset access metadata.
#[async_trait]
pub trait MetadataLookup: Send + Sync {
    async fn get_bucket_meta(
        &self,
        rustfs_bucket_name: &str,
    ) -> Result<Option<BucketAccessMeta>, MediaError>;

    async fn get_asset_video_meta(
        &self,
        asset_id: &str,
    ) -> Result<Option<AssetVideoMeta>, MediaError>;
}

/// PostgreSQL + Redis metadata repository using `media:meta:bucket:<name>` (30s TTL).
#[derive(Clone)]
pub struct PgRedisMetadataRepo {
    pg: PgPool,
    redis: Option<ConnectionManager>,
}

impl PgRedisMetadataRepo {
    /// Connects to PostgreSQL and Redis using `AppConfig`.
    /// Redis connection failure at startup logs a warning and falls back to Postgres-only lookups.
    pub async fn from_app_config(cfg: &AppConfig) -> Result<Self, MediaError> {
        let pg = PgPoolOptions::new()
            .max_connections(PG_MAX_CONNECTIONS)
            .connect(&cfg.database_url)
            .await
            .map_err(|e| MediaError::Internal(format!("failed to connect to PostgreSQL: {e}")))?;

        let redis = match redis::Client::open(cfg.redis_url.as_str()) {
            Ok(client) => match ConnectionManager::new(client).await {
                Ok(mgr) => Some(mgr),
                Err(err) => {
                    tracing::warn!(error = %err, "Redis metadata cache unavailable at startup; falling back to PostgreSQL");
                    None
                }
            },
            Err(err) => {
                tracing::warn!(error = %err, "invalid REDIS_URL for metadata cache; falling back to PostgreSQL");
                None
            }
        };

        Ok(Self { pg, redis })
    }

    /// Creates a repository from an already-initialized pool and optional Redis manager.
    pub fn new(pg: PgPool, redis: Option<ConnectionManager>) -> Self {
        Self { pg, redis }
    }
}

#[async_trait]
impl MetadataLookup for PgRedisMetadataRepo {
    async fn get_bucket_meta(
        &self,
        rustfs_bucket_name: &str,
    ) -> Result<Option<BucketAccessMeta>, MediaError> {
        let cache_key = format!("media:meta:bucket:{rustfs_bucket_name}");

        if let Some(conn) = &self.redis {
            let mut conn = conn.clone();
            match conn.get::<_, Option<String>>(&cache_key).await {
                Ok(Some(raw_json)) => match serde_json::from_str::<BucketAccessMeta>(&raw_json) {
                    Ok(cached) => return Ok(Some(cached)),
                    Err(err) => {
                        tracing::warn!(
                            key = %cache_key,
                            error = %err,
                            "ignoring malformed cached bucket metadata in Redis"
                        );
                    }
                },
                Ok(None) => {}
                Err(err) => {
                    tracing::warn!(
                        key = %cache_key,
                        error = %err,
                        "Redis GET failed; falling back to PostgreSQL"
                    );
                }
            }
        }

        // Note: intentionally does NOT select or check `users.is_over_quota`.
        let row = sqlx::query(
            r#"
            SELECT
                b.id AS bucket_id,
                b.user_id,
                b.rustfs_bucket_name,
                b.is_public_read,
                b.cdn_enabled,
                b.cdn_cors_origins,
                (b.deleted_at IS NOT NULL) AS deleted,
                (u.status = 'suspended') AS user_suspended
            FROM buckets b
            JOIN users u ON u.id = b.user_id
            WHERE b.rustfs_bucket_name = $1
            ORDER BY (b.deleted_at IS NULL) DESC, b.created_at DESC
            LIMIT 1
            "#,
        )
        .bind(rustfs_bucket_name)
        .fetch_optional(&self.pg)
        .await
        .map_err(|e| MediaError::Internal(format!("PostgreSQL bucket lookup failed: {e}")))?;

        let Some(row) = row else {
            return Ok(None);
        };

        let meta = decode_bucket_meta(&row)?;

        if let Some(conn) = &self.redis {
            if let Ok(payload) = serde_json::to_string(&meta) {
                let mut conn = conn.clone();
                if let Err(err) = conn
                    .set_ex::<_, _, ()>(&cache_key, payload, BUCKET_META_TTL_SECS)
                    .await
                {
                    tracing::warn!(
                        key = %cache_key,
                        error = %err,
                        "Redis SETEX failed for bucket metadata"
                    );
                }
            }
        }

        Ok(Some(meta))
    }

    async fn get_asset_video_meta(
        &self,
        asset_id: &str,
    ) -> Result<Option<AssetVideoMeta>, MediaError> {
        let Ok(asset_uuid) = Uuid::parse_str(asset_id) else {
            return Ok(None);
        };

        let row = sqlx::query(
            r#"
            SELECT
                a.id AS asset_id,
                a.derived_bucket,
                a.derived_prefix,
                a.hls_status::text AS hls_status,
                b.id AS bucket_id,
                b.user_id,
                b.rustfs_bucket_name,
                b.is_public_read,
                b.cdn_enabled,
                b.cdn_cors_origins,
                (b.deleted_at IS NOT NULL OR a.deleted_at IS NOT NULL) AS deleted,
                (u.status = 'suspended') AS user_suspended
            FROM media_assets a
            JOIN buckets b ON b.id = a.bucket_id
            JOIN users u ON u.id = b.user_id
            WHERE a.id = $1
              AND a.deleted_at IS NULL
              AND a.kind = 'video'
            LIMIT 1
            "#,
        )
        .bind(asset_uuid)
        .fetch_optional(&self.pg)
        .await
        .map_err(|e| MediaError::Internal(format!("PostgreSQL asset lookup failed: {e}")))?;

        let Some(row) = row else {
            return Ok(None);
        };

        let bucket = decode_bucket_meta(&row)?;

        Ok(Some(AssetVideoMeta {
            asset_id: row
                .try_get("asset_id")
                .map_err(|e| MediaError::Internal(format!("decode asset_id: {e}")))?,
            bucket,
            derived_bucket: row
                .try_get("derived_bucket")
                .map_err(|e| MediaError::Internal(format!("decode derived_bucket: {e}")))?,
            derived_prefix: row
                .try_get("derived_prefix")
                .map_err(|e| MediaError::Internal(format!("decode derived_prefix: {e}")))?,
            hls_status: row
                .try_get("hls_status")
                .map_err(|e| MediaError::Internal(format!("decode hls_status: {e}")))?,
        }))
    }
}

fn decode_bucket_meta(row: &PgRow) -> Result<BucketAccessMeta, MediaError> {
    let cors: Json<Vec<String>> = row
        .try_get("cdn_cors_origins")
        .map_err(|e| MediaError::Internal(format!("decode cdn_cors_origins: {e}")))?;

    Ok(BucketAccessMeta {
        bucket_id: row
            .try_get("bucket_id")
            .map_err(|e| MediaError::Internal(format!("decode bucket_id: {e}")))?,
        user_id: row
            .try_get("user_id")
            .map_err(|e| MediaError::Internal(format!("decode user_id: {e}")))?,
        rustfs_bucket_name: row
            .try_get("rustfs_bucket_name")
            .map_err(|e| MediaError::Internal(format!("decode rustfs_bucket_name: {e}")))?,
        is_public_read: row
            .try_get("is_public_read")
            .map_err(|e| MediaError::Internal(format!("decode is_public_read: {e}")))?,
        cdn_enabled: row
            .try_get("cdn_enabled")
            .map_err(|e| MediaError::Internal(format!("decode cdn_enabled: {e}")))?,
        cdn_cors_origins: cors.0,
        deleted: row
            .try_get("deleted")
            .map_err(|e| MediaError::Internal(format!("decode deleted: {e}")))?,
        user_suspended: row
            .try_get("user_suspended")
            .map_err(|e| MediaError::Internal(format!("decode user_suspended: {e}")))?,
    })
}
