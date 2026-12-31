use std::path::Path;
use std::time::{Duration, SystemTime};

use aws_credential_types::Credentials;
use aws_sigv4::http_request::{
    sign, PayloadChecksumKind, PercentEncodingMode, SignableBody, SignableRequest,
    SigningInstructions, SigningSettings, UriPathNormalizationMode,
};
use aws_sigv4::sign::v4;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use bytes::{Bytes, BytesMut};
use md5::{Digest as _, Md5};
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use quick_xml::events::{BytesText, Event};
use quick_xml::Reader;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, CONTENT_LENGTH, CONTENT_TYPE, RANGE};
use reqwest::{Body, Client, Method, Response, StatusCode};
use sha2::Sha256;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_util::io::ReaderStream;
use url::Url;

use crate::config::AppConfig;
use crate::error::MediaError;

const S3_DELETE_BATCH_LIMIT: usize = 1000;
const FILE_STREAM_BUF_BYTES: usize = 64 * 1024;

/// RFC 3986 unreserved character set; everything else in a path segment or query value is encoded.
const AWS_URI_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

/// Connection and credential settings for path-style S3 requests to RustFS.
#[derive(Debug, Clone)]
pub struct S3Config {
    pub endpoint: String,
    pub access_key: String,
    pub secret_key: String,
    pub region: String,
}

/// Object metadata and leading bytes returned by a ranged `GET` / `HEAD`.
#[derive(Debug, Clone)]
pub struct HeadAndPrefix {
    pub content_length: Option<u64>,
    pub etag: Option<String>,
    pub content_type: Option<String>,
    pub prefix: Bytes,
}

/// Complete S3 object payload with HTTP metadata.
#[derive(Debug, Clone)]
pub struct S3ObjectData {
    pub bytes: Bytes,
    pub content_type: Option<String>,
    pub etag: Option<String>,
    pub content_length: u64,
}

/// Path-style AWS SigV4 S3 client backed by `reqwest` and `aws-sigv4`.
#[derive(Debug, Clone)]
pub struct S3Client {
    http: Client,
    endpoint: String,
    access_key: String,
    secret_key: String,
    region: String,
}

impl S3Client {
    /// Creates an S3 client from explicit endpoint and credential settings.
    pub fn new(config: S3Config) -> Result<Self, MediaError> {
        let parsed = Url::parse(&config.endpoint)
            .map_err(|e| MediaError::Config(format!("invalid S3 endpoint URL: {e}")))?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err(MediaError::Config(
                "S3 endpoint must use http or https scheme".to_string(),
            ));
        }

        let http = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .build()?;

        Ok(Self {
            http,
            endpoint: config.endpoint.trim_end_matches('/').to_string(),
            access_key: config.access_key,
            secret_key: config.secret_key,
            region: config.region,
        })
    }

    /// Creates an S3 client configured from `AppConfig` internal RustFS settings.
    pub fn from_app_config(cfg: &AppConfig) -> Result<Self, MediaError> {
        Self::new(S3Config {
            endpoint: cfg.rustfs_internal_endpoint.clone(),
            access_key: cfg.rustfs_access_key.clone(),
            secret_key: cfg.rustfs_secret_key.clone(),
            region: cfg.rustfs_region.clone(),
        })
    }

    /// Fetches object metadata and the leading `prefix_bytes` for magic-byte inspection.
    pub async fn get_object_head_and_prefix(
        &self,
        bucket: &str,
        key: &str,
        prefix_bytes: usize,
    ) -> Result<HeadAndPrefix, MediaError> {
        let url = self.object_url(bucket, key)?;

        if prefix_bytes == 0 {
            let resp = self
                .send_signed(Method::HEAD, &url, vec![], SignableBody::empty(), None)
                .await?;
            let status = resp.status();
            if !status.is_success() {
                return Err(map_s3_http_error(resp).await);
            }
            let headers = resp.headers();
            return Ok(HeadAndPrefix {
                content_length: parse_u64_header(headers, CONTENT_LENGTH.as_str()),
                etag: parse_string_header(headers, "etag"),
                content_type: parse_string_header(headers, CONTENT_TYPE.as_str()),
                prefix: Bytes::new(),
            });
        }

        let range_value = format!("bytes=0-{}", prefix_bytes - 1);
        let resp = self
            .send_signed(
                Method::GET,
                &url,
                vec![(RANGE.as_str(), range_value.as_str())],
                SignableBody::empty(),
                None,
            )
            .await?;

        let status = resp.status();
        if status == StatusCode::RANGE_NOT_SATISFIABLE {
            // Empty (0-byte) objects return 416 for `bytes=0-N`; confirm via HEAD for metadata.
            return Box::pin(self.get_object_head_and_prefix(bucket, key, 0)).await;
        }
        if !status.is_success() {
            return Err(map_s3_http_error(resp).await);
        }

        let headers = resp.headers().clone();
        let etag = parse_string_header(&headers, "etag");
        let content_type = parse_string_header(&headers, CONTENT_TYPE.as_str());
        let total_len = if status == StatusCode::PARTIAL_CONTENT {
            parse_content_range_total(&headers)
                .or_else(|| parse_u64_header(&headers, CONTENT_LENGTH.as_str()))
        } else {
            parse_u64_header(&headers, CONTENT_LENGTH.as_str())
        };

        let mut body = resp.bytes().await?;
        if body.len() > prefix_bytes {
            body = body.slice(..prefix_bytes);
        }

        Ok(HeadAndPrefix {
            content_length: total_len.or(Some(body.len() as u64)),
            etag,
            content_type,
            prefix: body,
        })
    }

    /// Downloads an S3 object into memory, aborting early if it exceeds `max_bytes`.
    pub async fn get_object_bytes(
        &self,
        bucket: &str,
        key: &str,
        max_bytes: Option<u64>,
    ) -> Result<S3ObjectData, MediaError> {
        let url = self.object_url(bucket, key)?;
        let mut resp = self
            .send_signed(Method::GET, &url, vec![], SignableBody::empty(), None)
            .await?;

        if !resp.status().is_success() {
            return Err(map_s3_http_error(resp).await);
        }

        let headers = resp.headers().clone();
        let header_len = parse_u64_header(&headers, CONTENT_LENGTH.as_str());
        if let (Some(limit), Some(len)) = (max_bytes, header_len) {
            if len > limit {
                return Err(MediaError::PayloadTooLarge(format!(
                    "object '{bucket}/{key}' size {len} exceeds limit {limit}"
                )));
            }
        }

        let mut buf = match header_len {
            Some(len) if len <= 16 * 1024 * 1024 => BytesMut::with_capacity(len as usize),
            _ => BytesMut::new(),
        };

        while let Some(chunk) = resp.chunk().await? {
            let next_len = buf.len() as u64 + chunk.len() as u64;
            if let Some(limit) = max_bytes {
                if next_len > limit {
                    return Err(MediaError::PayloadTooLarge(format!(
                        "object '{bucket}/{key}' exceeded streaming limit {limit}"
                    )));
                }
            }
            buf.extend_from_slice(&chunk);
        }

        let bytes = buf.freeze();
        let content_length = bytes.len() as u64;
        Ok(S3ObjectData {
            bytes,
            content_type: parse_string_header(&headers, CONTENT_TYPE.as_str()),
            etag: parse_string_header(&headers, "etag"),
            content_length,
        })
    }

    /// Streams an S3 object directly to `dest_path`, returning bytes written.
    pub async fn get_object_to_file(
        &self,
        bucket: &str,
        key: &str,
        dest_path: &Path,
    ) -> Result<u64, MediaError> {
        let url = self.object_url(bucket, key)?;
        let mut resp = self
            .send_signed(Method::GET, &url, vec![], SignableBody::empty(), None)
            .await?;

        if !resp.status().is_success() {
            return Err(map_s3_http_error(resp).await);
        }

        let mut file = tokio::fs::File::create(dest_path).await?;
        let mut total_written: u64 = 0;
        while let Some(chunk) = resp.chunk().await? {
            file.write_all(&chunk).await?;
            total_written += chunk.len() as u64;
        }
        file.flush().await?;
        Ok(total_written)
    }

    /// Uploads in-memory bytes to `bucket/key` using SigV4 SHA-256 payload signing.
    pub async fn put_object(
        &self,
        bucket: &str,
        key: &str,
        bytes: Bytes,
        content_type: &str,
    ) -> Result<(), MediaError> {
        let url = self.object_url(bucket, key)?;
        let len_header = bytes.len().to_string();
        let headers = vec![
            (CONTENT_TYPE.as_str(), content_type),
            (CONTENT_LENGTH.as_str(), len_header.as_str()),
        ];

        let resp = self
            .send_signed(
                Method::PUT,
                &url,
                headers,
                SignableBody::Bytes(&bytes),
                Some(Body::from(bytes.clone())),
            )
            .await?;

        if !resp.status().is_success() {
            return Err(map_s3_http_error(resp).await);
        }
        Ok(())
    }

    /// Streams a local file to `bucket/key` using a precomputed SHA-256 digest.
    pub async fn put_file(
        &self,
        bucket: &str,
        key: &str,
        path: &Path,
        content_type: &str,
    ) -> Result<u64, MediaError> {
        let (file_len, sha256_hex) = hash_file_sha256(path).await?;
        let url = self.object_url(bucket, key)?;
        let len_header = file_len.to_string();
        let headers = vec![
            (CONTENT_TYPE.as_str(), content_type),
            (CONTENT_LENGTH.as_str(), len_header.as_str()),
        ];

        let file = tokio::fs::File::open(path).await?;
        let stream = ReaderStream::with_capacity(file, FILE_STREAM_BUF_BYTES);
        let body = Body::wrap_stream(stream);

        let resp = self
            .send_signed(
                Method::PUT,
                &url,
                headers,
                SignableBody::Precomputed(sha256_hex),
                Some(body),
            )
            .await?;

        if !resp.status().is_success() {
            return Err(map_s3_http_error(resp).await);
        }
        Ok(file_len)
    }

    /// Lists and batch-deletes all objects under `prefix` in `bucket`, returning deleted count.
    pub async fn delete_prefix(&self, bucket: &str, prefix: &str) -> Result<u64, MediaError> {
        if prefix.trim().is_empty() {
            return Err(MediaError::Config(
                "delete_prefix requires a non-empty prefix".to_string(),
            ));
        }

        let mut deleted_total: u64 = 0;
        let mut continuation_token: Option<String> = None;

        loop {
            let list_url =
                self.list_objects_url(bucket, prefix, continuation_token.as_deref())?;
            let resp = self
                .send_signed(
                    Method::GET,
                    &list_url,
                    vec![],
                    SignableBody::empty(),
                    None,
                )
                .await?;
            if !resp.status().is_success() {
                return Err(map_s3_http_error(resp).await);
            }

            let xml_bytes = resp.bytes().await?;
            let page = parse_list_objects_v2_xml(&xml_bytes)?;

            for chunk in page.keys.chunks(S3_DELETE_BATCH_LIMIT) {
                self.delete_objects_batch(bucket, chunk).await?;
                deleted_total += chunk.len() as u64;
            }

            if page.is_truncated {
                match page.next_continuation_token {
                    Some(token) if !token.is_empty() => continuation_token = Some(token),
                    _ => break,
                }
            } else {
                break;
            }
        }

        Ok(deleted_total)
    }

    async fn delete_objects_batch(&self, bucket: &str, keys: &[String]) -> Result<(), MediaError> {
        if keys.is_empty() {
            return Ok(());
        }

        let payload = build_delete_objects_xml(keys)?;
        let md5_b64 = BASE64_STANDARD.encode(Md5::digest(&payload));
        let len_header = payload.len().to_string();
        let delete_url = format!("{}/{}?delete", self.endpoint, encode_segment(bucket));

        let headers = vec![
            (CONTENT_TYPE.as_str(), "application/xml"),
            ("content-md5", md5_b64.as_str()),
            (CONTENT_LENGTH.as_str(), len_header.as_str()),
        ];

        let resp = self
            .send_signed(
                Method::POST,
                &delete_url,
                headers,
                SignableBody::Bytes(&payload),
                Some(Body::from(payload.clone())),
            )
            .await?;

        let status = resp.status().as_u16();
        if !resp.status().is_success() {
            return Err(map_s3_http_error(resp).await);
        }

        let xml_bytes = resp.bytes().await?;
        if !xml_bytes.trim_ascii().is_empty() {
            let errors = parse_delete_objects_errors_xml(&xml_bytes)?;
            if !errors.is_empty() {
                let summary = errors
                    .iter()
                    .take(5)
                    .map(|e| format!("{} ({}: {})", e.key, e.code, e.message))
                    .collect::<Vec<_>>()
                    .join("; ");
                let extra = if errors.len() > 5 {
                    format!(" (+{} more)", errors.len() - 5)
                } else {
                    String::new()
                };
                return Err(MediaError::S3 {
                    status: Some(status),
                    message: format!(
                        "S3 DeleteObjects reported {} error(s): {summary}{extra}",
                        errors.len()
                    ),
                });
            }
        }
        Ok(())
    }

    async fn send_signed<'a>(
        &self,
        method: Method,
        url: &str,
        extra_headers: Vec<(&'a str, &'a str)>,
        signable_body: SignableBody<'a>,
        body: Option<Body>,
    ) -> Result<Response, MediaError> {
        let mut settings = SigningSettings::default();
        settings.percent_encoding_mode = PercentEncodingMode::Single;
        settings.payload_checksum_kind = PayloadChecksumKind::XAmzSha256;
        settings.uri_path_normalization_mode = UriPathNormalizationMode::Disabled;

        let creds = Credentials::new(
            &self.access_key,
            &self.secret_key,
            None,
            None,
            "zeno-media",
        );
        let identity = creds.into();
        let signing_params = v4::SigningParams::builder()
            .identity(&identity)
            .region(&self.region)
            .name("s3")
            .time(SystemTime::now())
            .settings(settings)
            .build()
            .map_err(|e| MediaError::Internal(format!("failed to build SigV4 params: {e}")))?
            .into();

        let signable_req = SignableRequest::new(
            method.as_str(),
            url,
            extra_headers.iter().copied(),
            signable_body,
        )
        .map_err(|e| MediaError::Internal(format!("failed to construct signable request: {e}")))?;

        let signing_output = sign(signable_req, &signing_params)
            .map_err(|e| MediaError::Internal(format!("SigV4 signing failed: {e}")))?;
        let (instructions, _) = signing_output.into_parts();

        let mut req_headers = HeaderMap::new();
        for (name, val) in extra_headers {
            let header_name = HeaderName::from_bytes(name.as_bytes())
                .map_err(|e| MediaError::Internal(format!("invalid header name '{name}': {e}")))?;
            let header_val = HeaderValue::from_str(val)
                .map_err(|e| MediaError::Internal(format!("invalid header value: {e}")))?;
            req_headers.insert(header_name, header_val);
        }
        apply_signing_instructions(instructions, &mut req_headers)?;

        let mut builder = self.http.request(method, url).headers(req_headers);
        if let Some(body) = body {
            builder = builder.body(body);
        }
        let resp = builder.send().await?;

        Ok(resp)
    }

    fn object_url(&self, bucket: &str, key: &str) -> Result<String, MediaError> {
        if bucket.trim().is_empty() || key.trim().is_empty() {
            return Err(MediaError::Config(
                "S3 bucket and key must not be empty".to_string(),
            ));
        }
        let encoded_bucket = encode_segment(bucket);
        let encoded_key = key
            .split('/')
            .map(encode_segment)
            .collect::<Vec<_>>()
            .join("/");
        Ok(format!("{}/{}/{}", self.endpoint, encoded_bucket, encoded_key))
    }

    fn list_objects_url(
        &self,
        bucket: &str,
        prefix: &str,
        continuation_token: Option<&str>,
    ) -> Result<String, MediaError> {
        let mut url = format!(
            "{}/{}?list-type=2&prefix={}",
            self.endpoint,
            encode_segment(bucket),
            encode_segment(prefix)
        );
        if let Some(token) = continuation_token {
            url.push_str("&continuation-token=");
            url.push_str(&encode_segment(token));
        }
        Ok(url)
    }
}

fn apply_signing_instructions(
    instructions: SigningInstructions,
    headers: &mut HeaderMap,
) -> Result<(), MediaError> {
    let (signed_headers, _) = instructions.into_parts();
    for header in signed_headers {
        let header_name = HeaderName::from_static(header.name());
        let mut header_val = HeaderValue::from_str(header.value())
            .map_err(|e| MediaError::Internal(format!("invalid signed header value: {e}")))?;
        header_val.set_sensitive(header.sensitive());
        headers.insert(header_name, header_val);
    }
    Ok(())
}

fn encode_segment(segment: &str) -> String {
    utf8_percent_encode(segment, AWS_URI_ENCODE_SET).to_string()
}

async fn hash_file_sha256(path: &Path) -> Result<(u64, String), MediaError> {
    use sha2::Digest as _;

    let mut file = tokio::fs::File::open(path).await?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; FILE_STREAM_BUF_BYTES];
    let mut total: u64 = 0;
    loop {
        let n = file.read(&mut buf).await?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
    Ok((total, hex::encode(hasher.finalize())))
}

async fn map_s3_http_error(resp: Response) -> MediaError {
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    let detail = if body.trim().is_empty() {
        format!("HTTP {status}")
    } else {
        body
    };
    match status {
        404 => MediaError::NotFound(detail),
        403 => MediaError::Forbidden(detail),
        _ => MediaError::S3 {
            status: Some(status),
            message: detail,
        },
    }
}

fn parse_string_header(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn parse_u64_header(headers: &HeaderMap, name: &str) -> Option<u64> {
    parse_string_header(headers, name).and_then(|v| v.parse::<u64>().ok())
}

fn parse_content_range_total(headers: &HeaderMap) -> Option<u64> {
    let raw = parse_string_header(headers, "content-range")?;
    let (_, total_part) = raw.rsplit_once('/')?;
    if total_part == "*" {
        return None;
    }
    total_part.trim().parse::<u64>().ok()
}

struct ListObjectsPage {
    keys: Vec<String>,
    is_truncated: bool,
    next_continuation_token: Option<String>,
}

fn parse_list_objects_v2_xml(xml: &[u8]) -> Result<ListObjectsPage, MediaError> {
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().trim_text(false);

    let mut buf = Vec::new();
    let mut path: Vec<String> = Vec::new();
    let mut current_text = String::new();
    let mut keys = Vec::new();
    let mut is_truncated = false;
    let mut next_continuation_token = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_string();
                path.push(tag);
                current_text.clear();
            }
            Ok(Event::Text(e)) => {
                let unescaped = e
                    .unescape()
                    .map_err(|err| MediaError::S3 {
                        status: None,
                        message: format!("failed to decode S3 XML text: {err}"),
                    })?;
                current_text.push_str(&unescaped);
            }
            Ok(Event::End(_)) => {
                match path.as_slice() {
                    [.., parent, leaf] if parent == "Contents" && leaf == "Key" => {
                        if !current_text.is_empty() {
                            keys.push(current_text.clone());
                        }
                    }
                    [.., leaf] if leaf == "IsTruncated" => {
                        is_truncated = current_text.trim().eq_ignore_ascii_case("true");
                    }
                    [.., leaf] if leaf == "NextContinuationToken" => {
                        let trimmed = current_text.trim();
                        if !trimmed.is_empty() {
                            next_continuation_token = Some(trimmed.to_string());
                        }
                    }
                    _ => {}
                }
                path.pop();
                current_text.clear();
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(MediaError::S3 {
                    status: None,
                    message: format!("invalid S3 ListObjectsV2 XML: {e}"),
                });
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(ListObjectsPage {
        keys,
        is_truncated,
        next_continuation_token,
    })
}

struct DeleteObjectError {
    key: String,
    code: String,
    message: String,
}

fn parse_delete_objects_errors_xml(xml: &[u8]) -> Result<Vec<DeleteObjectError>, MediaError> {
    let mut reader = Reader::from_reader(xml);
    reader.config_mut().trim_text(false);

    let mut buf = Vec::new();
    let mut path: Vec<String> = Vec::new();
    let mut current_text = String::new();
    let mut errors = Vec::new();
    let mut current_error: Option<DeleteObjectError> = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let tag = String::from_utf8_lossy(e.local_name().as_ref()).to_string();
                if path.last().map(String::as_str) == Some("DeleteResult") && tag == "Error" {
                    current_error = Some(DeleteObjectError {
                        key: String::new(),
                        code: String::new(),
                        message: String::new(),
                    });
                }
                path.push(tag);
                current_text.clear();
            }
            Ok(Event::Text(e)) => {
                let unescaped = e.unescape().map_err(|err| MediaError::S3 {
                    status: None,
                    message: format!("failed to decode S3 DeleteResult XML text: {err}"),
                })?;
                current_text.push_str(&unescaped);
            }
            Ok(Event::End(_)) => {
                match path.as_slice() {
                    [.., parent, leaf] if parent == "Error" => {
                        if let Some(err) = current_error.as_mut() {
                            match leaf.as_str() {
                                "Key" => err.key = current_text.clone(),
                                "Code" => err.code = current_text.trim().to_string(),
                                "Message" => err.message = current_text.trim().to_string(),
                                _ => {}
                            }
                        }
                    }
                    [.., parent, leaf] if parent == "DeleteResult" && leaf == "Error" => {
                        if let Some(err) = current_error.take() {
                            errors.push(err);
                        }
                    }
                    _ => {}
                }
                path.pop();
                current_text.clear();
            }
            Ok(Event::Eof) => break,
            Err(e) => {
                return Err(MediaError::S3 {
                    status: None,
                    message: format!("invalid S3 DeleteResult XML: {e}"),
                });
            }
            _ => {}
        }
        buf.clear();
    }

    Ok(errors)
}

fn build_delete_objects_xml(keys: &[String]) -> Result<Vec<u8>, MediaError> {
    let mut writer = quick_xml::Writer::new(Vec::new());
    writer
        .create_element("Delete")
        .write_inner_content(|w| {
            w.create_element("Quiet")
                .write_text_content(BytesText::new("true"))?;
            for key in keys {
                w.create_element("Object").write_inner_content(|ow| {
                    ow.create_element("Key")
                        .write_text_content(BytesText::new(key))?;
                    Ok(())
                })?;
            }
            Ok(())
        })
        .map_err(|e| MediaError::Internal(format!("failed to serialize DeleteObjects XML: {e}")))?;
    Ok(writer.into_inner())
}
