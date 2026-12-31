use thiserror::Error;

/// Unified error type for the Zeno Media gateway and worker service.
#[derive(Debug, Error)]
pub enum MediaError {
    #[error("{0}")]
    CliHelp(String),

    #[error("configuration error: {0}")]
    Config(String),

    #[error("invalid signature: {0}")]
    InvalidSignature(String),

    #[error("signed url expired")]
    ExpiredToken,

    #[error("invalid transform ops: {0}")]
    InvalidOps(String),

    #[error("unknown preset: {0}")]
    InvalidPreset(String),

    #[error("object not found: {0}")]
    NotFound(String),

    #[error("access forbidden: {0}")]
    Forbidden(String),

    #[error("payload exceeds maximum allowed size: {0}")]
    PayloadTooLarge(String),

    #[error("unsupported media type: {0}")]
    UnsupportedMediaType(String),

    #[error("s3 error (status {status:?}): {message}")]
    S3 { status: Option<u16>, message: String },

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("http client error: {0}")]
    Http(#[from] reqwest::Error),

    #[error("internal error: {0}")]
    Internal(String),
}

impl MediaError {
    /// Maps the domain error to an appropriate HTTP status code for the gateway.
    pub fn http_status(&self) -> u16 {
        match self {
            Self::CliHelp(_) => 200,
            Self::Config(_) | Self::Internal(_) => 500,
            Self::InvalidSignature(_) | Self::ExpiredToken | Self::Forbidden(_) => 403,
            Self::InvalidOps(_) | Self::InvalidPreset(_) => 400,
            Self::NotFound(_) => 404,
            Self::PayloadTooLarge(_) => 413,
            Self::UnsupportedMediaType(_) => 415,
            Self::S3 { status, .. } => status.unwrap_or(502),
            Self::Io(_) | Self::Http(_) => 502,
        }
    }
}
