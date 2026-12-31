# Media Engine Phase 2: Rust Media Service (`services/media`), Caddy & Docker Infrastructure Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the standalone Rust `services/media` codebase running in two isolated modes/containers (`--mode gateway` serving `cdn.<domain>` and `--mode worker` executing durable FFmpeg HLS video jobs), wire Caddy routing for `{$CDN_DOMAIN}`, and integrate container resource limits & scratch volumes into `infra/docker-compose.dev.yml` and `infra/docker-compose.prod.yml`.

**Architecture:** `services/media` is a single Cargo workspace/crate using `axum` + `tokio` + `reqwest` (AWS SigV4 signed S3 calls to internal `rustfs:9000`), `sqlx` (PostgreSQL), `redis`, `image` + `fast_image_resize` + `webp`/`ravif`, and `ffmpeg`/`ffprobe` subprocesses in `--mode worker`. `media-gateway` verifies access (`is_public_read` / HMAC signatures), validates magic bytes, protects against decompression bombs, rewrites private `.m3u8` tokens, enforces per-bucket CORS & XSS headers, and optionally maintains a bounded disk LRU cache for Caddy-only setups.

**Tech Stack:** Rust (stable, `edition = "2021"`), `axum`, `tokio`, `sqlx` (Postgres), `redis`, `aws-sigv4` / `hmac` / `sha2`, `image`, `fast_image_resize`, `ffmpeg` + `ffprobe`, Docker, Caddy 2.

**Spec:** `docs/superpowers/specs/2026-11-29-rust-media-engine-design.md`

**Plan Series:** Phase 2 of 3 (depends on DB tables, Redis keys, and HMAC contract from `media-phase1-api-and-schema.md`).

## Global Constraints

- Single Rust codebase (`services/media`) producing one binary with CLI flag `--mode gateway | worker` so two separate containers (`media-gateway` and `media-worker`) run isolated in `docker-compose.prod.yml`.
- **Canonical HMAC contract (MUST match `packages/shared`):**
  - Image/Object `/s/<hmacSig>/<exp>/<opsB64>/<rustfsBucketName>/<key>`: `HMAC-SHA256(MEDIA_CDN_HMAC_SECRET, "s:{exp}:{opsB64}:{bucket}:{key}")` base64url no-pad, constant-time compare.
  - Private Video HLS `/vs/<hmacSig>/<exp>/<assetId>/hls/<rest>` (and `?token=<hmacSig>&exp=<exp>` on child playlists/segments): `HMAC-SHA256(MEDIA_CDN_HMAC_SECRET, "vs:{exp}:{assetId}")`.
- **Strict XSS & Content Security on `cdn.<domain>`:** Always return `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox` on every media/object response; inspect magic bytes from source object header before serving `inline`; force `Content-Type: application/octet-stream` + `Content-Disposition: attachment` on `.html`, `.htm`, `.js`, `.svg`, `.xml` and unrecognized active types (`/p/orig/...` only; reject on transform routes with `415`/`403`).
- **`is_over_quota` MUST NOT block CDN reads:** `media-gateway` checks `users.status !== 'suspended'`, `buckets.deleted_at IS NULL`, `buckets.cdn_enabled === true`, and bucket `is_public_read` (cached in Redis `media:meta:bucket:<name>` with 30s TTL + Postgres fallback).
- **Resource & Decompression Bomb Caps:** Configurable `MAX_INPUT_BYTES` (default 50 MiB for image transforms), `MAX_SOURCE_PIXELS` (default `100_000_000`), `MAX_OUTPUT_DIMENSION` (default `4096`), bounded image transform semaphore, `media-worker` concurrency `= 1`, dedicated scratch volume `/var/lib/zeno-media-tmp` cleaned in `Drop`/cleanup guard.

## Review Focus

1. **Decompression bomb & corrupt image header rejection:** A small compressed payload claiming dimensions `30000x30000` (exceeding `MAX_SOURCE_PIXELS`) MUST fail header inspection *before* allocating the pixel buffer (`413` / `422`), never panicking or OOMing `media-gateway`.
2. **SVG / HTML XSS neutralization on `cdn.<domain>`:** Requesting a stored `.svg` or `.html` via `/p/md/...` MUST fail (`415`), and requesting via `/p/orig/...` MUST return `Content-Type: application/octet-stream`, `Content-Disposition: attachment`, `Content-Security-Policy: sandbox`, and `X-Content-Type-Options: nosniff`.
3. **Private HLS playlist URI token rewriting:** Fetching `/vs/<sig>/<exp>/<assetId>/hls/master.m3u8` and child `<rendition>/index.m3u8` MUST rewrite every child `.m3u8` and segment URI to include `?token=<sig>&exp=<exp>`, while rejecting tampered/expired tokens or cross-asset segment requests (`403`).
4. **Caddy-only LRU disk cache eviction & ETag keying:** Under `MEDIA_CACHE_MAX_BYTES`, exceeding cap MUST evict least-recently-used entries cleanly without failing concurrent reads, and changing `sourceEtag` or `ops` MUST produce a distinct cache entry.
5. **FFmpeg worker crash recovery & `ffmpeg -threads` / duration guard:** A job with `locked_at` older than 15 minutes MUST be reclaimable by a restarted worker (`FOR UPDATE SKIP LOCKED`), a video exceeding `max_video_duration_sec` MUST fail cleanly before transcode, and temp files in `/var/lib/zeno-media-tmp/<jobId>` MUST be removed in all exit paths.

---

### Task 1: Rust Crate Skeleton, Config, SigV4 S3 Client & Crypto Verification (`services/media`)

**Files:**
- Create: `services/media/Cargo.toml`
- Create: `services/media/src/main.rs`
- Create: `services/media/src/config.rs`
- Create: `services/media/src/crypto.rs`
- Create: `services/media/src/s3.rs`
- Test: `services/media/tests/crypto_and_s3_tests.rs` (unit/integration tests)

**Interfaces:**
- Produces in `config.rs`: `AppConfig` parsed from env (`MODE=gateway|worker`, `PORT=8080`, `DATABASE_URL`, `REDIS_URL`, `RUSTFS_INTERNAL_ENDPOINT`, `RUSTFS_ACCESS_KEY`, `RUSTFS_SECRET_KEY`, `RUSTFS_REGION`, `MEDIA_DERIVED_BUCKET`, `MEDIA_CDN_HMAC_SECRET`, `MEDIA_INTERNAL_WEBHOOK_SECRET`, `API_INTERNAL_URL`, `MEDIA_CACHE_DIR`, `MEDIA_CACHE_MAX_BYTES`, `MEDIA_TMP_DIR`, `FFMPEG_THREADS`, `MAX_INPUT_BYTES`, `MAX_SOURCE_PIXELS`, `MAX_OUTPUT_DIM`, `MAX_CONCURRENT_TRANSFORMS`).
- Produces in `crypto.rs`: `verify_image_hmac(...)`, `verify_video_hls_hmac(...)`, `parse_preset(name)`, `decode_ops_b64(raw)`.
- Produces in `s3.rs`: `S3Client` (`get_object_head_and_prefix`, `get_object_stream`, `put_object`, `delete_prefix`) using SigV4 against `RUSTFS_INTERNAL_ENDPOINT`.

- [ ] **Step 1: Write failing tests for HMAC verification, preset lookup, ops bounds, and expired token rejection**

Include constant-time signature mismatch, expired `exp`, unknown preset rejection, and valid `thumb`/`sm`/`md`/`lg`/`orig` resolution.

- [ ] **Step 2: Run `cargo test` to verify failure**

Run: `cargo test --manifest-path services/media/Cargo.toml`
Expected: FAIL (project not created yet)

- [ ] **Step 3: Initialize `services/media/Cargo.toml`, `config.rs`, `crypto.rs`, `s3.rs`, and `main.rs` CLI dispatcher**

Keep `Cargo.toml` lean with pinned minor versions; implement constant-time `hmac`/`sha2` checks and SigV4 S3 client using `aws-sigv4` + `reqwest`.

- [ ] **Step 4: Run `cargo test` to verify pass**

Run: `cargo test --manifest-path services/media/Cargo.toml`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add services/media
git commit -m "feat(media): scaffold Rust media crate, config, SigV4 client, and HMAC crypto"
```

---

### Task 2: Magic-Byte Inspection, EXIF-Strip & Safe Image Transform Pipeline + LRU Cache (`services/media`)

**Files:**
- Create: `services/media/src/magic.rs`
- Create: `services/media/src/image_ops.rs`
- Create: `services/media/src/cache.rs`
- Test: `services/media/tests/image_pipeline_tests.rs`

**Interfaces:**
- Produces in `magic.rs`:
  - `enum SafeMediaType { Jpeg, Png, Webp, Avif, Gif, Mp4, Webm, HlsPlaylist, HlsSegment, UnsafeOrUnknown }`
  - `fn detect_magic_bytes(header: &[u8], key_ext: Option<&str>) -> SafeMediaType`
- Produces in `image_ops.rs`:
  - `fn transform_image(bytes: &[u8], ops: &TransformOps, limits: &TransformLimits) -> Result<TransformedImage, MediaError>` (reads image dimensions from header first, rejects `width * height > max_source_pixels`, applies EXIF orientation, strips all metadata, resizes with `fast_image_resize`, encodes `webp`/`avif`/`jpeg`/`png`).
- Produces in `cache.rs`:
  - `struct DiskLruCache` (`get(key)`, `put(key, content_type, data)` with atomic temp-file rename and capacity eviction).

- [ ] **Step 1: Write failing tests for magic-byte XSS spoofing (`<html>` renamed to `.png`), EXIF orientation + metadata removal, decompression bomb guard, and LRU eviction**

Include Review Focus #1 (oversized header dimension check before decode) and #2 (`.svg`/`.html` detection).

- [ ] **Step 2: Run `cargo test` to verify failure**

Run: `cargo test --manifest-path services/media/Cargo.toml --test image_pipeline_tests`
Expected: FAIL

- [ ] **Step 3: Implement `magic.rs`, `image_ops.rs`, and `cache.rs`**

Ensure `image_ops.rs` decodes header metadata via `image::ImageReader::with_guessed_format` -> `into_dimensions()` before `decode()`, and returns freshly encoded bytes with zero EXIF chunks.

- [ ] **Step 4: Run tests to verify pass**

Run: `cargo test --manifest-path services/media/Cargo.toml --test image_pipeline_tests`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add services/media/src services/media/tests
git commit -m "feat(media): implement magic-byte guard, EXIF-stripping image transform, and disk LRU cache"
```

---

### Task 3: `media-gateway` HTTP Server — Metadata Access Check, CORS, Preset/HMAC Image Routes & HLS Token Rewriting

**Files:**
- Create: `services/media/src/metadata.rs`
- Create: `services/media/src/hls.rs`
- Create: `services/media/src/gateway.rs`
- Modify: `services/media/src/main.rs`
- Test: `services/media/tests/gateway_http_tests.rs`

**Interfaces:**
- Produces in `metadata.rs`: `BucketMetaRepo::resolve(&bucket_name) -> Result<BucketAccessMeta, MediaError>` (Redis `media:meta:bucket:<name>` read-through -> Postgres fallback query checking `users.status`, `buckets.deleted_at`, `buckets.is_public_read`, `buckets.cdn_enabled`, `buckets.cdn_cors_origins` — deliberately ignoring `is_over_quota` for reads).
- Produces in `hls.rs`: `rewrite_m3u8_with_token(playlist_text: &str, token: &str, exp: u64) -> String` (rewrites `.m3u8`, `.ts`, `.m4s`, `URI="..."` in `EXT-X-MAP`/`EXT-X-MEDIA` cleanly).
- Produces in `gateway.rs`: `axum::Router` serving `/health`, `/p/{preset}/{bucket}/{*key}`, `/s/{sig}/{exp}/{ops}/{bucket}/{*key}`, `/v/{asset_id}/{*rest}`, `/vs/{sig}/{exp}/{asset_id}/{*rest}` with per-bucket CORS (`OPTIONS`/`GET`/`HEAD`) and `CSP: sandbox` + `X-Content-Type-Options: nosniff`.

- [ ] **Step 1: Write failing HTTP tests using `tower::ServiceExt` / `axum::body`**

Verify Review Focus #2 (XSS headers on `/p/orig/evil.svg`), #3 (private `.m3u8` rewriting + token tampering -> `403`), suspended user -> `403`, and `is_over_quota = true` user -> `200 OK` still served.

- [ ] **Step 2: Run tests to verify failure**

Run: `cargo test --manifest-path services/media/Cargo.toml --test gateway_http_tests`
Expected: FAIL

- [ ] **Step 3: Implement `metadata.rs`, `hls.rs`, and `gateway.rs` and wire `--mode gateway` in `main.rs`**

Use `tokio::sync::Semaphore` around `transform_image` so transform spikes never exhaust memory; stream `/p/orig` and video segments directly with `Cache-Control: public, max-age=31536000, immutable` (public) or `private, no-store` (private).

- [ ] **Step 4: Run tests to verify pass**

Run: `cargo test --manifest-path services/media/Cargo.toml --test gateway_http_tests`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add services/media/src services/media/tests
git commit -m "feat(media): add Axum CDN gateway with per-bucket CORS and HLS token rewriting"
```

---

### Task 4: `media-worker` FFmpeg Adaptive HLS Pipeline & Durable Postgres Queue

**Files:**
- Create: `services/media/src/worker.rs`
- Create: `services/media/src/ffmpeg.rs`
- Modify: `services/media/src/main.rs`
- Test: `services/media/tests/ffmpeg_and_worker_tests.rs`

**Interfaces:**
- Produces in `ffmpeg.rs`:
  - `build_hls_ladder(source_width: u32, source_height: u32) -> Vec<RenditionSpec>` (no upscaling, subset of `360p/720p/1080p`, or native height fallback if `< 360p`)
  - `probe_video(path: &Path) -> Result<VideoMetadata, MediaError>` (`ffprobe` JSON output)
  - `transcode_to_hls(input_path: &Path, output_dir: &Path, ladder: &[RenditionSpec], threads: u32) -> Result<HlsOutputSummary, MediaError>` (`master.m3u8`, `<rendition>/index.m3u8`, segments, `poster.webp`)
- Produces in `worker.rs`:
  - `run_worker_loop(...)` (claims `media_jobs` via `FOR UPDATE SKIP LOCKED` + reclaims stale locks `> 15 min`, wakes on Redis `BRPOP media:jobs:notify 5`, downloads source video from `rustfs:9000`, validates `duration_ms <= plan.max_video_duration_sec * 1000`, encodes HLS + uploads derived files to `MEDIA_DERIVED_BUCKET`, calls `POST {API_INTERNAL_URL}/api/internal/media/jobs/{id}/complete` with `X-Zeno-Internal-Secret`, cleans temp dir via RAII `TempDirGuard`).

- [ ] **Step 1: Write failing tests for adaptive ladder selection, `ffprobe` duration validation, and real `ffmpeg` HLS output (when `ffmpeg` is available) + RAII temp cleanup**

Include ladder assertions: `1920x1080` -> `[360p, 720p, 1080p]`; `1280x720` -> `[360p, 720p]`; `640x360` -> `[360p]`; `320x240` -> `[240p]`.

- [ ] **Step 2: Run tests to verify failure**

Run: `cargo test --manifest-path services/media/Cargo.toml --test ffmpeg_and_worker_tests`
Expected: FAIL

- [ ] **Step 3: Implement `ffmpeg.rs` and `worker.rs`, wire `--mode worker` in `main.rs`**

Ensure explicit `TempJobDir` `Drop` removes scratch files even on error/cancellation, and heartbeat task updates `media_jobs.locked_at` every 30s while FFmpeg runs.

- [ ] **Step 4: Run tests to verify pass**

Run: `cargo test --manifest-path services/media/Cargo.toml`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add services/media/src services/media/tests
git commit -m "feat(media): add durable Postgres/Redis FFmpeg HLS worker"
```

---

### Task 5: Dockerfile, Caddy `{$CDN_DOMAIN}` Routing & Docker Compose Wiring (`infra/`)

**Files:**
- Create: `services/media/Dockerfile`
- Modify: `infra/caddy/Caddyfile`
- Modify: `infra/docker-compose.dev.yml`
- Modify: `infra/docker-compose.prod.yml`
- Modify: `.env.example` / `.env.prod.example` (if present — check exact filenames at execution)

**Interfaces:**
- `infra/caddy/Caddyfile`: Add `{$CDN_DOMAIN}` reverse_proxy to `media-gateway:8080` with `flush_interval -1` (streaming HLS segments & large images without buffering) and `-Server`.
- `infra/docker-compose.prod.yml`:
  - `media-gateway` (`--mode gateway`, `mem_limit: 512m`, `cpus: 1.00`, volume `media_cache:/var/cache/zeno-media`, healthcheck `/health`)
  - `media-worker` (`--mode worker`, `mem_limit: 1536m`, `cpus: 1.50`, volume `media_tmp:/var/lib/zeno-media-tmp`)
  - Wire new env vars into `api` and both `media-*` services.

- [ ] **Step 1: Verify local Caddyfile & Docker Compose syntax before/after edits**

Check `docker compose -f infra/docker-compose.dev.yml config` and `docker compose -f infra/docker-compose.prod.yml config`.

- [ ] **Step 2: Implement `services/media/Dockerfile` (multi-stage Rust builder + slim Debian runtime with `ffmpeg` + non-root user) and update `Caddyfile` & Compose files**

Verify `media-gateway` and `media-worker` use separate volumes (`media_cache` vs `media_tmp`) and run as non-root UID.

- [ ] **Step 3: Validate `docker compose` configs & build `services/media` image**

Run: `docker compose -f infra/docker-compose.dev.yml config && docker compose -f infra/docker-compose.prod.yml config`
Expected: Exit code 0 with no syntax/env errors.

- [ ] **Step 4: Run `cargo test` and smoke-check container build if Docker daemon is running**

Run: `cargo test --manifest-path services/media/Cargo.toml`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add services/media/Dockerfile infra/caddy/Caddyfile infra/docker-compose.dev.yml infra/docker-compose.prod.yml
git commit -m "feat(infra): add services/media Dockerfile, Caddy CDN route, and compose orchestration"
```

---

## Self-Review Summary (Phase 2)
- Covered from Spec: Unified `services/media` crate split into `media-gateway` + `media-worker` containers, CDN-agnostic explicit URLs (`/p`, `/s`, `/v`, `/vs`), Private HLS `.m3u8` token rewriting, magic-byte XSS defense + `CSP: sandbox`, EXIF stripping + decompression bomb caps, Caddy-only bounded LRU disk cache, FFmpeg adaptive ladder (`<= sourceHeight`), durable `FOR UPDATE SKIP LOCKED` + Redis wake-up, Caddy `{$CDN_DOMAIN}` & Compose resource isolation.
