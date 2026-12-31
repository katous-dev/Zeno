use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

use crate::error::MediaError;

type HmacSha256 = Hmac<Sha256>;

const DEFAULT_QUALITY: u8 = 82;
const MAX_SPEC_DIM: u32 = 4096;
const MIN_QUALITY: u8 = 1;
const MAX_QUALITY: u8 = 95;

/// Image resize fit strategy matching `@rustfs-cloud/shared`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FitMode {
    Cover,
    Contain,
    Inside,
}

/// Explicit output image format matching `@rustfs-cloud/shared`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OutputFormat {
    Webp,
    Avif,
    Jpeg,
    Png,
    Orig,
}

/// Normalized image transform options resolved from a preset or `opsB64` token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransformOps {
    pub w: Option<u32>,
    pub h: Option<u32>,
    pub fit: FitMode,
    pub q: u8,
    pub f: OutputFormat,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RawTransformOps {
    w: Option<u32>,
    h: Option<u32>,
    fit: Option<FitMode>,
    q: Option<u8>,
    f: Option<OutputFormat>,
}

/// Resolves a named public CDN preset (`thumb`, `sm`, `md`, `lg`, `orig`).
pub fn parse_preset(name: &str) -> Result<TransformOps, MediaError> {
    match name {
        "thumb" => Ok(TransformOps {
            w: Some(200),
            h: Some(200),
            fit: FitMode::Cover,
            q: 80,
            f: OutputFormat::Webp,
        }),
        "sm" => Ok(TransformOps {
            w: Some(480),
            h: None,
            fit: FitMode::Inside,
            q: 82,
            f: OutputFormat::Webp,
        }),
        "md" => Ok(TransformOps {
            w: Some(960),
            h: None,
            fit: FitMode::Inside,
            q: 82,
            f: OutputFormat::Webp,
        }),
        "lg" => Ok(TransformOps {
            w: Some(1600),
            h: None,
            fit: FitMode::Inside,
            q: 85,
            f: OutputFormat::Webp,
        }),
        "orig" => Ok(TransformOps {
            w: None,
            h: None,
            fit: FitMode::Inside,
            q: 85,
            f: OutputFormat::Orig,
        }),
        other => Err(MediaError::InvalidPreset(other.to_string())),
    }
}

/// Decodes and validates a base64url (no padding) JSON `opsB64` segment against bounds.
pub fn decode_ops_b64(raw: &str, max_dim: u32) -> Result<TransformOps, MediaError> {
    if raw.is_empty() || raw.contains('=') {
        return Err(MediaError::InvalidOps(
            "opsB64 must be non-empty base64url without padding".to_string(),
        ));
    }

    let decoded = URL_SAFE_NO_PAD
        .decode(raw)
        .map_err(|e| MediaError::InvalidOps(format!("invalid base64url opsB64: {e}")))?;

    let parsed: RawTransformOps = serde_json::from_slice(&decoded)
        .map_err(|e| MediaError::InvalidOps(format!("invalid ops JSON: {e}")))?;

    let effective_max_dim = max_dim.min(MAX_SPEC_DIM);
    validate_dim("w", parsed.w, effective_max_dim)?;
    validate_dim("h", parsed.h, effective_max_dim)?;

    let q = match parsed.q {
        Some(q) if (MIN_QUALITY..=MAX_QUALITY).contains(&q) => q,
        Some(q) => {
            return Err(MediaError::InvalidOps(format!(
                "quality q={q} out of bounds ({MIN_QUALITY}..={MAX_QUALITY})"
            )));
        }
        None => DEFAULT_QUALITY,
    };

    let fit = parsed.fit.unwrap_or(FitMode::Inside);
    let f = match parsed.f {
        Some(fmt) => fmt,
        None if parsed.w.is_some() || parsed.h.is_some() => OutputFormat::Webp,
        None => OutputFormat::Orig,
    };

    Ok(TransformOps {
        w: parsed.w,
        h: parsed.h,
        fit,
        q,
        f,
    })
}

fn validate_dim(label: &str, value: Option<u32>, max_dim: u32) -> Result<(), MediaError> {
    if let Some(dim) = value {
        if dim == 0 || dim > max_dim {
            return Err(MediaError::InvalidOps(format!(
                "dimension {label}={dim} out of bounds (1..={max_dim})"
            )));
        }
    }
    Ok(())
}

/// Signs an image/object CDN request using the canonical `@rustfs-cloud/shared` message.
pub fn sign_image_hmac(
    secret: &str,
    exp: u64,
    ops_b64: &str,
    bucket: &str,
    key: &str,
) -> String {
    let canonical = format!("s:{exp}:{ops_b64}:{bucket}:{key}");
    sign_canonical_hmac(secret, &canonical)
}

/// Verifies an image/object CDN signature in constant time and enforces expiration.
pub fn verify_image_hmac(
    secret: &str,
    sig: &str,
    exp: u64,
    ops_b64: &str,
    bucket: &str,
    key: &str,
    now_sec: u64,
) -> Result<(), MediaError> {
    let canonical = format!("s:{exp}:{ops_b64}:{bucket}:{key}");
    verify_canonical_hmac(secret, sig, &canonical, exp, now_sec)
}

/// Signs a private video HLS request using the canonical `@rustfs-cloud/shared` message.
pub fn sign_video_hls_hmac(secret: &str, exp: u64, asset_id: &str) -> String {
    let canonical = format!("vs:{exp}:{asset_id}");
    sign_canonical_hmac(secret, &canonical)
}

/// Verifies a private video HLS signature in constant time and enforces expiration.
pub fn verify_video_hls_hmac(
    secret: &str,
    sig: &str,
    exp: u64,
    asset_id: &str,
    now_sec: u64,
) -> Result<(), MediaError> {
    let canonical = format!("vs:{exp}:{asset_id}");
    verify_canonical_hmac(secret, sig, &canonical, exp, now_sec)
}

fn sign_canonical_hmac(secret: &str, canonical: &str) -> String {
    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC-SHA256 accepts any key length");
    mac.update(canonical.as_bytes());
    let digest = mac.finalize().into_bytes();
    URL_SAFE_NO_PAD.encode(digest)
}

fn verify_canonical_hmac(
    secret: &str,
    sig: &str,
    canonical: &str,
    exp: u64,
    now_sec: u64,
) -> Result<(), MediaError> {
    if sig.contains('=') {
        return Err(MediaError::InvalidSignature(
            "signature must not contain base64 padding".to_string(),
        ));
    }

    let provided = URL_SAFE_NO_PAD
        .decode(sig)
        .map_err(|_| MediaError::InvalidSignature("malformed base64url signature".to_string()))?;

    let mut mac =
        HmacSha256::new_from_slice(secret.as_bytes()).expect("HMAC-SHA256 accepts any key length");
    mac.update(canonical.as_bytes());

    // `verify_slice` compares MAC tags in constant time.
    mac.verify_slice(&provided)
        .map_err(|_| MediaError::InvalidSignature("signature mismatch".to_string()))?;

    if now_sec > exp {
        return Err(MediaError::ExpiredToken);
    }

    Ok(())
}
