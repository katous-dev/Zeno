use tracing_subscriber::EnvFilter;
use zeno_media::config::{AppConfig, RunMode};
use zeno_media::s3::S3Client;

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let cfg = match AppConfig::from_env() {
        Ok(cfg) => cfg,
        Err(zeno_media::error::MediaError::CliHelp(text)) => {
            print!("{text}");
            return;
        }
        Err(err) => {
            tracing::error!(error = %err, "failed to load media service configuration");
            std::process::exit(1);
        }
    };

    // Validate S3 client construction eagerly at startup.
    if let Err(err) = S3Client::from_app_config(&cfg) {
        tracing::error!(error = %err, "failed to initialize S3 client");
        std::process::exit(1);
    }

    match cfg.mode {
        RunMode::Gateway => {
            tracing::info!(port = cfg.port, "starting zeno-media in gateway mode");
            if let Err(err) = zeno_media::gateway::serve(cfg).await {
                tracing::error!(error = %err, "media-gateway terminated with error");
                std::process::exit(1);
            }
        }
        RunMode::Worker => {
            tracing::info!(
                concurrency = cfg.worker_concurrency,
                ffmpeg_threads = cfg.ffmpeg_threads,
                "starting zeno-media in worker mode"
            );
            if let Err(err) = zeno_media::worker::serve(cfg).await {
                tracing::error!(error = %err, "media-worker terminated with error");
                std::process::exit(1);
            }
        }
    }
}
