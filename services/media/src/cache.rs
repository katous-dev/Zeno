use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use bytes::Bytes;
use sha2::{Digest, Sha256};

use crate::error::MediaError;

const ENTRY_MAGIC: &[u8; 4] = b"ZMC1";
const CACHE_FILE_EXT: &str = "cache";

/// Cached derived image payload returned by `DiskLruCache::get`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CachedEntry {
    pub content_type: String,
    pub bytes: Bytes,
}

#[derive(Debug, Default)]
struct LruState {
    entries: HashMap<String, CacheMeta>,
    total_bytes: u64,
    next_seq: u64,
    initialized: bool,
}

#[derive(Debug, Clone, Copy)]
struct CacheMeta {
    size: u64,
    seq: u64,
}

/// Bounded local disk LRU cache for Caddy-only image transformation deployments.
/// Disabled cleanly when `dir` is `None` or `max_bytes == 0`.
#[derive(Debug, Clone)]
pub struct DiskLruCache {
    dir: Option<PathBuf>,
    max_bytes: u64,
    state: Arc<Mutex<LruState>>,
}

impl DiskLruCache {
    /// Creates a new `DiskLruCache` backed by `dir` up to `max_bytes`.
    pub fn new(dir: Option<PathBuf>, max_bytes: u64) -> Self {
        Self {
            dir,
            max_bytes,
            state: Arc::new(Mutex::new(LruState::default())),
        }
    }

    /// Returns `true` when caching is active.
    pub fn is_enabled(&self) -> bool {
        self.dir.is_some() && self.max_bytes > 0
    }

    /// Computes a collision-free SHA-256 hex cache key from `(bucket, key, etag, ops_desc)`.
    pub fn build_key(bucket: &str, key: &str, etag: &str, ops_desc: &str) -> String {
        let mut hasher = Sha256::new();
        for part in [bucket, key, etag, ops_desc] {
            hasher.update((part.len() as u64).to_be_bytes());
            hasher.update(part.as_bytes());
        }
        hex::encode(hasher.finalize())
    }

    /// Looks up a cached entry by `cache_key`, refreshing its LRU position on hit.
    pub fn get(&self, cache_key: &str) -> Result<Option<CachedEntry>, MediaError> {
        let Some(dir) = &self.dir else {
            return Ok(None);
        };
        if self.max_bytes == 0 {
            return Ok(None);
        }
        validate_cache_key(cache_key)?;

        self.ensure_initialized(dir)?;

        let path = entry_path(dir, cache_key);
        let raw = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let mut guard = self.state.lock().expect("cache mutex poisoned");
                if let Some(removed) = guard.entries.remove(cache_key) {
                    guard.total_bytes = guard.total_bytes.saturating_sub(removed.size);
                }
                return Ok(None);
            }
            Err(e) => return Err(MediaError::Io(e)),
        };

        let Some(entry) = decode_entry(&raw) else {
            // Remove corrupt or truncated cache file silently and treat as cache miss.
            let _ = fs::remove_file(&path);
            let mut guard = self.state.lock().expect("cache mutex poisoned");
            if let Some(removed) = guard.entries.remove(cache_key) {
                guard.total_bytes = guard.total_bytes.saturating_sub(removed.size);
            }
            return Ok(None);
        };

        let mut guard = self.state.lock().expect("cache mutex poisoned");
        let seq = next_sequence(&mut guard);
        let size = raw.len() as u64;
        if let Some(prev) = guard.entries.insert(
            cache_key.to_string(),
            CacheMeta { size, seq },
        ) {
            guard.total_bytes = guard.total_bytes.saturating_sub(prev.size) + size;
        } else {
            guard.total_bytes = guard.total_bytes.saturating_add(size);
        }

        Ok(Some(entry))
    }

    /// Atomically stores a derived image entry and evicts least-recently-used entries
    /// until total cache size on disk fits within `max_bytes`.
    pub fn put(&self, cache_key: &str, content_type: &str, data: &[u8]) -> Result<(), MediaError> {
        let Some(dir) = &self.dir else {
            return Ok(());
        };
        if self.max_bytes == 0 {
            return Ok(());
        }
        validate_cache_key(cache_key)?;

        let encoded = encode_entry(content_type, data)?;
        let entry_size = encoded.len() as u64;
        if entry_size > self.max_bytes {
            // Single artifact larger than the entire cache budget: skip without evicting hot entries.
            return Ok(());
        }

        fs::create_dir_all(dir)?;
        self.ensure_initialized(dir)?;

        let seq_for_tmp = {
            let mut guard = self.state.lock().expect("cache mutex poisoned");
            next_sequence(&mut guard)
        };

        let tmp_name = format!(".tmp-{cache_key}-{}-{seq_for_tmp}", std::process::id());
        let tmp_path = dir.join(tmp_name);
        let final_path = entry_path(dir, cache_key);

        {
            let mut file = fs::File::create(&tmp_path)?;
            file.write_all(&encoded)?;
            file.flush()?;
        }
        if let Err(err) = fs::rename(&tmp_path, &final_path) {
            let _ = fs::remove_file(&tmp_path);
            return Err(MediaError::Io(err));
        }

        let mut guard = self.state.lock().expect("cache mutex poisoned");
        let seq = next_sequence(&mut guard);
        if let Some(prev) = guard
            .entries
            .insert(cache_key.to_string(), CacheMeta { size: entry_size, seq })
        {
            guard.total_bytes = guard.total_bytes.saturating_sub(prev.size);
        }
        guard.total_bytes = guard.total_bytes.saturating_add(entry_size);

        while guard.total_bytes > self.max_bytes {
            let victim = guard
                .entries
                .iter()
                .filter(|(k, _)| k.as_str() != cache_key)
                .min_by_key(|(_, meta)| meta.seq)
                .map(|(k, meta)| (k.clone(), meta.size));

            let Some((victim_key, victim_size)) = victim else {
                break;
            };
            guard.entries.remove(&victim_key);
            guard.total_bytes = guard.total_bytes.saturating_sub(victim_size);
            let _ = fs::remove_file(entry_path(dir, &victim_key));
        }

        Ok(())
    }

    fn ensure_initialized(&self, dir: &Path) -> Result<(), MediaError> {
        let mut guard = self.state.lock().expect("cache mutex poisoned");
        if guard.initialized {
            return Ok(());
        }
        guard.initialized = true;

        let Ok(read_dir) = fs::read_dir(dir) else {
            return Ok(());
        };

        let mut disk_entries: Vec<(String, u64, u128)> = Vec::new();
        for item in read_dir.flatten() {
            let path = item.path();
            let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
                continue;
            };
            if ext != CACHE_FILE_EXT {
                continue;
            }
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()) else {
                continue;
            };
            if validate_cache_key(stem).is_err() {
                continue;
            }
            let Ok(meta) = item.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let mtime_ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            disk_entries.push((stem.to_string(), meta.len(), mtime_ns));
        }

        disk_entries.sort_by_key(|(_, _, ts)| *ts);
        for (key, size, _) in disk_entries {
            let seq = next_sequence(&mut guard);
            guard.entries.insert(key, CacheMeta { size, seq });
            guard.total_bytes = guard.total_bytes.saturating_add(size);
        }

        Ok(())
    }
}

fn next_sequence(state: &mut LruState) -> u64 {
    state.next_seq = state.next_seq.saturating_add(1);
    state.next_seq
}

fn entry_path(dir: &Path, cache_key: &str) -> PathBuf {
    dir.join(format!("{cache_key}.{CACHE_FILE_EXT}"))
}

fn validate_cache_key(cache_key: &str) -> Result<(), MediaError> {
    if cache_key.is_empty()
        || !cache_key
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(MediaError::InvalidOps(
            "cache key must be non-empty alphanumeric/hyphen/underscore".to_string(),
        ));
    }
    Ok(())
}

fn encode_entry(content_type: &str, data: &[u8]) -> Result<Vec<u8>, MediaError> {
    let ct_bytes = content_type.as_bytes();
    let ct_len = u16::try_from(ct_bytes.len())
        .map_err(|_| MediaError::Internal("content_type exceeds u16 length".to_string()))?;
    let mut out = Vec::with_capacity(6 + ct_bytes.len() + data.len());
    out.extend_from_slice(ENTRY_MAGIC);
    out.extend_from_slice(&ct_len.to_be_bytes());
    out.extend_from_slice(ct_bytes);
    out.extend_from_slice(data);
    Ok(out)
}

fn decode_entry(raw: &[u8]) -> Option<CachedEntry> {
    if raw.len() < 6 || &raw[0..4] != ENTRY_MAGIC {
        return None;
    }
    let ct_len = u16::from_be_bytes([raw[4], raw[5]]) as usize;
    let payload_start = 6 + ct_len;
    if raw.len() < payload_start {
        return None;
    }
    let content_type = std::str::from_utf8(&raw[6..payload_start]).ok()?.to_string();
    let bytes = Bytes::copy_from_slice(&raw[payload_start..]);
    Some(CachedEntry {
        content_type,
        bytes,
    })
}
