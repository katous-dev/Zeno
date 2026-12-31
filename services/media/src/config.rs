use std::collections::HashMap;
use std::ffi::OsString;
use std::path::PathBuf;
use std::str::FromStr;

use clap::{Parser, ValueEnum};
use url::Url;

use crate::error::MediaError;

const DEFAULT_PORT: u16 = 8080;
const DEFAULT_DATABASE_URL: &str =
    "postgresql://rustfs_cloud:rustfs_cloud_dev@127.0.0.1:5432/rustfs_cloud";
const DEFAULT_REDIS_URL: &str = "redis://127.0.0.1:6379";
const DEFAULT_RUSTFS_INTERNAL_ENDPOINT: &str = "http://localhost:9000";
const DEFAULT_RUSTFS_ACCESS_KEY: &str = "rustfsadmin";
const DEFAULT_RUSTFS_SECRET_KEY: &str = "rustfsadmin";
const DEFAULT_RUSTFS_REGION: &str = "us-east-1";
const DEFAULT_MEDIA_DERIVED_BUCKET: &str = "zeno-media-derived";
const DEFAULT_MEDIA_CDN_HMAC_SECRET: &str = "dev-only-media-cdn-hmac-secret-32chars";
const DEFAULT_MEDIA_INTERNAL_WEBHOOK_SECRET: &str = "dev-only-media-internal-webhook-32c";
const DEFAULT_API_INTERNAL_URL: &str = "http://127.0.0.1:4000";
const DEFAULT_MEDIA_CACHE_MAX_BYTES: u64 = 1_073_741_824;
const DEFAULT_MEDIA_TMP_DIR: &str = "/var/lib/zeno-media-tmp";
const DEFAULT_FFMPEG_THREADS: u32 = 2;
const DEFAULT_MAX_INPUT_BYTES: u64 = 100 * 1024 * 1024;
const DEFAULT_MAX_SOURCE_PIXELS: u64 = 100_000_000;
const DEFAULT_MAX_OUTPUT_DIM: u32 = 4096;
const DEFAULT_MAX_CONCURRENT_TRANSFORMS: usize = 4;
const DEFAULT_WORKER_CONCURRENCY: usize = 1;

/// Execution mode for the single `zeno-media` binary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum RunMode {
    Gateway,
    Worker,
}

impl FromStr for RunMode {
    type Err = MediaError;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "gateway" => Ok(Self::Gateway),
            "worker" => Ok(Self::Worker),
            other => Err(MediaError::Config(format!(
                "invalid run mode '{other}', expected 'gateway' or 'worker'"
            ))),
        }
    }
}

#[derive(Debug, Parser)]
#[command(name = "zeno-media", about = "Zeno Media Gateway and HLS Worker")]
struct CliArgs {
    /// Service execution mode (`gateway` or `worker`).
    #[arg(long, value_enum)]
    mode: Option<RunMode>,
}

/// Complete runtime configuration shared across gateway and worker modes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppConfig {
    pub mode: RunMode,
    pub port: u16,
    pub database_url: String,
    pub redis_url: String,
    pub rustfs_internal_endpoint: String,
    pub rustfs_access_key: String,
    pub rustfs_secret_key: String,
    pub rustfs_region: String,
    pub media_derived_bucket: String,
    pub media_cdn_hmac_secret: String,
    pub media_internal_webhook_secret: String,
    pub api_internal_url: String,
    pub media_cache_dir: Option<PathBuf>,
    pub media_cache_max_bytes: u64,
    pub media_tmp_dir: PathBuf,
    pub ffmpeg_threads: u32,
    pub max_input_bytes: u64,
    pub max_source_pixels: u64,
    pub max_output_dim: u32,
    pub max_concurrent_transforms: usize,
    pub worker_concurrency: usize,
}

impl AppConfig {
    /// Loads configuration from process CLI arguments and environment variables.
    pub fn from_env() -> Result<Self, MediaError> {
        let env: HashMap<String, String> = std::env::vars().collect();
        Self::from_args_and_env(std::env::args_os(), &env)
    }

    /// Loads configuration from an explicit CLI argument list and env map.
    pub fn from_args_and_env<I, T>(
        args: I,
        env: &HashMap<String, String>,
    ) -> Result<Self, MediaError>
    where
        I: IntoIterator<Item = T>,
        T: Into<OsString> + Clone,
    {
        let cli = CliArgs::try_parse_from(args).map_err(|e| match e.kind() {
            clap::error::ErrorKind::DisplayHelp | clap::error::ErrorKind::DisplayVersion => {
                MediaError::CliHelp(e.to_string())
            }
            _ => MediaError::Config(format!("invalid CLI arguments: {e}")),
        })?;

        let mode = match cli.mode {
            Some(m) => m,
            None => match env
                .get("MEDIA_MODE")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                Some(raw) => raw.parse::<RunMode>()?,
                None => RunMode::Gateway,
            },
        };

        let port = env_parsed(env, "PORT", DEFAULT_PORT)?;
        if port == 0 {
            return Err(MediaError::Config(
                "PORT must be greater than 0".to_string(),
            ));
        }

        let database_url = env_non_empty(env, "DATABASE_URL", DEFAULT_DATABASE_URL)?;
        let redis_url = env_non_empty(env, "REDIS_URL", DEFAULT_REDIS_URL)?;
        let rustfs_internal_endpoint = env_url(
            env,
            "RUSTFS_INTERNAL_ENDPOINT",
            DEFAULT_RUSTFS_INTERNAL_ENDPOINT,
        )?;
        let rustfs_access_key = env_non_empty(env, "RUSTFS_ACCESS_KEY", DEFAULT_RUSTFS_ACCESS_KEY)?;
        let rustfs_secret_key = env_non_empty(env, "RUSTFS_SECRET_KEY", DEFAULT_RUSTFS_SECRET_KEY)?;
        let rustfs_region = env_non_empty(env, "RUSTFS_REGION", DEFAULT_RUSTFS_REGION)?;
        let media_derived_bucket =
            env_non_empty(env, "MEDIA_DERIVED_BUCKET", DEFAULT_MEDIA_DERIVED_BUCKET)?;
        if !(3..=63).contains(&media_derived_bucket.len()) {
            return Err(MediaError::Config(
                "MEDIA_DERIVED_BUCKET must be between 3 and 63 characters".to_string(),
            ));
        }

        let media_cdn_hmac_secret =
            env_non_empty(env, "MEDIA_CDN_HMAC_SECRET", DEFAULT_MEDIA_CDN_HMAC_SECRET)?;
        let media_internal_webhook_secret = env_non_empty(
            env,
            "MEDIA_INTERNAL_WEBHOOK_SECRET",
            DEFAULT_MEDIA_INTERNAL_WEBHOOK_SECRET,
        )?;
        let api_internal_url = env_url(env, "API_INTERNAL_URL", DEFAULT_API_INTERNAL_URL)?;

        let media_cache_dir = env
            .get("MEDIA_CACHE_DIR")
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
            .map(PathBuf::from);
        let media_cache_max_bytes =
            env_parsed(env, "MEDIA_CACHE_MAX_BYTES", DEFAULT_MEDIA_CACHE_MAX_BYTES)?;

        let media_tmp_dir =
            PathBuf::from(env_non_empty(env, "MEDIA_TMP_DIR", DEFAULT_MEDIA_TMP_DIR)?);
        let ffmpeg_threads = env_positive(env, "FFMPEG_THREADS", DEFAULT_FFMPEG_THREADS)?;
        let max_input_bytes = env_positive(env, "MAX_INPUT_BYTES", DEFAULT_MAX_INPUT_BYTES)?;
        let max_source_pixels = env_positive(env, "MAX_SOURCE_PIXELS", DEFAULT_MAX_SOURCE_PIXELS)?;
        let max_output_dim = env_positive(env, "MAX_OUTPUT_DIM", DEFAULT_MAX_OUTPUT_DIM)?;
        let max_concurrent_transforms = env_positive(
            env,
            "MAX_CONCURRENT_TRANSFORMS",
            DEFAULT_MAX_CONCURRENT_TRANSFORMS,
        )?;
        let worker_concurrency =
            env_positive(env, "WORKER_CONCURRENCY", DEFAULT_WORKER_CONCURRENCY)?;

        Ok(Self {
            mode,
            port,
            database_url,
            redis_url,
            rustfs_internal_endpoint,
            rustfs_access_key,
            rustfs_secret_key,
            rustfs_region,
            media_derived_bucket,
            media_cdn_hmac_secret,
            media_internal_webhook_secret,
            api_internal_url,
            media_cache_dir,
            media_cache_max_bytes,
            media_tmp_dir,
            ffmpeg_threads,
            max_input_bytes,
            max_source_pixels,
            max_output_dim,
            max_concurrent_transforms,
            worker_concurrency,
        })
    }
}

fn env_non_empty(
    env: &HashMap<String, String>,
    key: &str,
    default: &str,
) -> Result<String, MediaError> {
    match env.get(key) {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                Err(MediaError::Config(format!("{key} must not be empty")))
            } else {
                Ok(trimmed.to_string())
            }
        }
        None => Ok(default.to_string()),
    }
}

fn env_url(env: &HashMap<String, String>, key: &str, default: &str) -> Result<String, MediaError> {
    let raw = env_non_empty(env, key, default)?;
    let parsed = Url::parse(&raw)
        .map_err(|e| MediaError::Config(format!("{key} is not a valid URL: {e}")))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(MediaError::Config(format!(
            "{key} must use http or https scheme"
        )));
    }
    Ok(raw.trim_end_matches('/').to_string())
}

fn env_parsed<T>(env: &HashMap<String, String>, key: &str, default: T) -> Result<T, MediaError>
where
    T: FromStr,
    T::Err: std::fmt::Display,
{
    match env.get(key) {
        Some(raw) => raw
            .trim()
            .parse::<T>()
            .map_err(|e| MediaError::Config(format!("invalid {key}: {e}"))),
        None => Ok(default),
    }
}

fn env_positive<T>(env: &HashMap<String, String>, key: &str, default: T) -> Result<T, MediaError>
where
    T: FromStr + PartialOrd + From<u8>,
    T::Err: std::fmt::Display,
{
    let val = env_parsed(env, key, default)?;
    if val < T::from(1u8) {
        return Err(MediaError::Config(format!("{key} must be at least 1")));
    }
    Ok(val)
}

pub fn video_encoder() -> Result<&'static str, MediaError> {
    match std::env::var("VIDEO_ENCODER").as_deref().unwrap_or("auto") {
        "auto" => Ok("auto"),
        "qsv" => Ok("qsv"),
        "vaapi" => Ok("vaapi"),
        "cpu" => Ok("cpu"),
        _ => Err(MediaError::Config("invalid VIDEO_ENCODER".into())),
    }
}
