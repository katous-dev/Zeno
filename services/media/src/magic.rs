/// Classified media types based on magic-byte header inspection.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SafeMediaType {
    Jpeg,
    Png,
    Webp,
    Avif,
    Gif,
    Mp4,
    Webm,
    HlsPlaylist,
    HlsSegment,
    UnsafeOrUnknown,
}

impl SafeMediaType {
    /// Returns the safe canonical `Content-Type` header for this media type.
    pub fn content_type(&self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::Webp => "image/webp",
            Self::Avif => "image/avif",
            Self::Gif => "image/gif",
            Self::Mp4 => "video/mp4",
            Self::Webm => "video/webm",
            Self::HlsPlaylist => "application/vnd.apple.mpegurl",
            Self::HlsSegment => "video/mp2t",
            Self::UnsafeOrUnknown => "application/octet-stream",
        }
    }

    /// Returns `true` only for safe raster image formats allowed through the transform pipeline.
    pub fn is_raster_image(&self) -> bool {
        matches!(
            self,
            Self::Jpeg | Self::Png | Self::Webp | Self::Avif | Self::Gif
        )
    }

    /// Returns `true` when the content can be served `inline` on `cdn.<domain>`.
    pub fn is_safe_inline(&self) -> bool {
        !matches!(self, Self::UnsafeOrUnknown)
    }
}

const UNSAFE_MARKUP_PREFIXES: &[&[u8]] = &[
    b"<svg",
    b"<?xml",
    b"<!doctype",
    b"<html",
    b"<script",
    b"<head",
    b"<body",
    b"<iframe",
    b"<!--",
];

const UNSAFE_EXTENSIONS: &[&str] = &[
    "html", "htm", "js", "mjs", "cjs", "svg", "svgz", "xml", "xhtml", "wasm",
];

/// Inspects the leading bytes of an object (plus an optional object key hint for
/// containerless formats such as `.ts` MPEG-TS segments) to classify safe media
/// vs active/unknown content before decoding or serving `inline`.
pub fn detect_magic_bytes(header: &[u8], key_hint: Option<&str>) -> SafeMediaType {
    if header.is_empty() {
        return SafeMediaType::UnsafeOrUnknown;
    }

    let trimmed = trim_bom_and_ascii_ws(header);
    if has_unsafe_markup_prefix(trimmed) {
        return SafeMediaType::UnsafeOrUnknown;
    }

    if has_unsafe_extension(key_hint) {
        return SafeMediaType::UnsafeOrUnknown;
    }

    // JPEG: FF D8 FF
    if header.len() >= 3 && header[0] == 0xFF && header[1] == 0xD8 && header[2] == 0xFF {
        return SafeMediaType::Jpeg;
    }

    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if header.starts_with(&[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
        return SafeMediaType::Png;
    }

    // GIF: GIF87a / GIF89a
    if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        return SafeMediaType::Gif;
    }

    // WebP: RIFF <4 bytes> WEBP
    if header.len() >= 12 && &header[0..4] == b"RIFF" && &header[8..12] == b"WEBP" {
        return SafeMediaType::Webp;
    }

    // ISO BMFF (`ftyp` / `styp`): AVIF vs MP4
    if let Some(bmff) = detect_iso_bmff(header) {
        return bmff;
    }

    // WebM (EBML header 1A 45 DF A3)
    if header.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) && is_webm_ebml(header, key_hint) {
        return SafeMediaType::Webm;
    }

    // HLS Playlist (#EXTM3U)
    if trimmed.starts_with(b"#EXTM3U") {
        return SafeMediaType::HlsPlaylist;
    }

    // MPEG-TS segment (sync byte 0x47 on 188-byte packet boundaries)
    if is_mpeg_ts(header, key_hint) {
        return SafeMediaType::HlsSegment;
    }

    SafeMediaType::UnsafeOrUnknown
}

fn trim_bom_and_ascii_ws(mut bytes: &[u8]) -> &[u8] {
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        bytes = rest;
    }
    while let Some((&first, rest)) = bytes.split_first() {
        if first.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

fn has_unsafe_markup_prefix(trimmed: &[u8]) -> bool {
    UNSAFE_MARKUP_PREFIXES.iter().any(|prefix| {
        trimmed.len() >= prefix.len() && trimmed[..prefix.len()].eq_ignore_ascii_case(prefix)
    })
}

fn extension_lowercase(key_hint: Option<&str>) -> Option<String> {
    let hint = key_hint?.trim();
    let without_query = hint.split(['?', '#']).next().unwrap_or(hint);
    let file_name = without_query.rsplit('/').next().unwrap_or(without_query);
    let (_, ext) = file_name.rsplit_once('.')?;
    Some(ext.to_ascii_lowercase())
}

fn has_unsafe_extension(key_hint: Option<&str>) -> bool {
    let Some(ext) = extension_lowercase(key_hint) else {
        return false;
    };
    UNSAFE_EXTENSIONS.iter().any(|blocked| *blocked == ext)
}

fn detect_iso_bmff(header: &[u8]) -> Option<SafeMediaType> {
    if header.len() < 12 {
        return None;
    }

    let box_type = &header[4..8];
    if box_type == b"styp" {
        let brand = &header[8..12];
        if matches!(brand, b"msdh" | b"msix" | b"dash" | b"cmfc" | b"iso5") {
            return Some(SafeMediaType::Mp4);
        }
        return None;
    }

    if box_type != b"ftyp" {
        return None;
    }

    let major_brand = &header[8..12];
    if matches!(major_brand, b"avif" | b"avis") {
        return Some(SafeMediaType::Avif);
    }

    let box_size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
    let scan_end = if box_size >= 16 {
        box_size.min(header.len())
    } else {
        header.len()
    };

    if matches!(major_brand, b"mif1" | b"msf1") && scan_end >= 20 {
        for chunk in header[16..scan_end].chunks_exact(4) {
            if chunk == b"avif" || chunk == b"avis" {
                return Some(SafeMediaType::Avif);
            }
        }
    }

    const MP4_BRANDS: &[&[u8; 4]] = &[
        b"isom", b"iso2", b"iso5", b"iso6", b"mp41", b"mp42", b"avc1", b"M4V ", b"M4A ", b"dash",
        b"f4v ", b"qt  ",
    ];
    if MP4_BRANDS.iter().any(|b| *b == major_brand) {
        return Some(SafeMediaType::Mp4);
    }

    if scan_end >= 20 {
        for chunk in header[16..scan_end].chunks_exact(4) {
            if matches!(chunk, b"isom" | b"mp41" | b"mp42" | b"iso5" | b"dash") {
                return Some(SafeMediaType::Mp4);
            }
        }
    }

    None
}

fn is_webm_ebml(header: &[u8], key_hint: Option<&str>) -> bool {
    let window_limit = header.len().min(128);
    let prefix = &header[..window_limit];
    if contains_bytes(prefix, b"matroska") {
        return false;
    }
    if contains_bytes(prefix, b"webm") {
        return true;
    }
    extension_lowercase(key_hint).as_deref() == Some("webm")
}

fn is_mpeg_ts(header: &[u8], key_hint: Option<&str>) -> bool {
    if header.first() != Some(&0x47) {
        return false;
    }
    if extension_lowercase(key_hint).as_deref() == Some("ts") {
        return header.len() < 189 || header[188] == 0x47;
    }
    header.len() >= 377 && header[188] == 0x47 && header[376] == 0x47
}

fn contains_bytes(haystack: &[u8], needle: &[u8]) -> bool {
    if needle.is_empty() || haystack.len() < needle.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}
