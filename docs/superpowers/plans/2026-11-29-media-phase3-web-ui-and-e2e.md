# Media Engine Phase 3: Zeno Dashboard UI, Docs & E2E Verification Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose the Media Engine features in the Next.js Material Design 3 dashboard (`apps/web`), update `AGENT.md` invariants for `upload_cors_origins` & `services/media`, and verify the full end-to-end flow (Dashboard + Media API + RustFS + `media-gateway` + `media-worker`) via Vitest and Playwright.

**Architecture:** Extend `apps/web` API clients and React components inside the existing M3 navigation & drawer patterns (`BucketMediaSettingsDialog`, `MediaKeysPage`, `ObjectInspector` / `ObjectTable`), wiring single-PUT `/complete-put` and manual `"Chuyển HLS"` actions into `upload-queue-store.ts` and `ObjectBrowser`. Verify all user flows with unit/component tests and an end-to-end Playwright spec.

**Tech Stack:** Next.js 15, React 19, TypeScript Strict, Tailwind CSS (Material Design 3 tonal surfaces), Vitest + React Testing Library, Playwright, Biome.

**Spec:** `docs/superpowers/specs/2026-11-29-rust-media-engine-design.md`

**Plan Series:** Phase 3 of 3 (requires Phase 1 API/DTOs and Phase 2 `services/media` + Caddy routes).

## Global Constraints

- Follow React 19 patterns already enforced in the repo (no render-phase `ref` mutations; use `<M3Select />` / `<M3Dialog />` correctly inside `<dialog>.showModal()` top-layer).
- Never display plaintext `media_api_keys` or `webhook_secret` after the initial one-time creation/rotation modal closes (copy-once UX matching Access Keys).
- Keep Dashboard upload queue resilient (`upload-queue-store.ts`): calling `/complete-put` after a single PUT must handle transient errors gracefully without losing the already-uploaded S3 object.
- Preserve all existing passing tests (`pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm test:e2e`).

## Review Focus

1. **One-time secret reveal on Media API Key creation & webhook rotation:** Creating or rotating reveals `apiKey` / `webhookSecret` once inside a copyable modal; refreshing or reopening the list never exposes the secret again.
2. **Invalid `upload_cors_origins` feedback in Bucket Settings:** Entering `*` or malformed origin `http://` shows clear inline validation without closing the modal or corrupting `APP_URL` CORS on RustFS.
3. **Dashboard single-PUT upload with `auto_transcode_video = true`:** Uploading a `.mp4` `< 10 MiB` via `upload-queue-store.ts` automatically triggers `/complete-put` and surfaces the `pending` / `processing` / `ready` HLS badge in the object table/inspector.
4. **CDN Preset & HLS URL generation for Public vs Private buckets:** Public buckets show copyable `/p/<preset>/...` and `/v/<assetId>/hls/master.m3u8` URLs cleanly; Private buckets disable unsigned `/p/...` copy and provide a "Generate Signed URL" action calling `/api/media/urls/sign` (or signed preview).
5. **End-to-End media flow with live services:** Full flow from bucket `upload_cors_origins` + `auto_transcode_video` toggle -> upload image & sample video -> image WebP resize via `cdn.` (`CSP: sandbox`, EXIF stripped) + HLS playlist `master.m3u8` playback passes Playwright E2E.

---

### Task 1: `apps/web` API Client, Upload Queue Hook (`complete-put`) & Bucket Media/CORS Settings UI

**Files:**
- Modify: `apps/web/src/lib/api-client.ts` (or equivalent API client module — verify exact filename at implementation)
- Modify: `apps/web/src/features/objects/upload-queue-store.ts`
- Create: `apps/web/src/features/buckets/bucket-media-settings-dialog.tsx`
- Modify: `apps/web/src/features/buckets/buckets-view.tsx` (attach "Media & CORS" action to bucket actions)
- Test: `apps/web/src/features/buckets/__tests__/bucket-media-settings.spec.tsx`

**Interfaces:**
- Consumes from Phase 1 (`@rustfs-cloud/shared` & `apps/api`): `PATCH /api/buckets/:bucketId/media-settings`, `POST /api/buckets/:bucketId/objects/complete-put`.
- Produces: `BucketMediaSettingsDialog` allowing toggle of `autoTranscodeVideo`, `cdnEnabled`, editing `uploadCorsOrigins` (validating against `*`) and `cdnCorsOrigins`.

- [ ] **Step 1: Write failing RTL/Vitest tests for `BucketMediaSettingsDialog` validation and `upload-queue-store` calling `completePut` after single PUT**

Assert `*` in `uploadCorsOrigins` shows inline error before submit, valid origins submit to `PATCH /media-settings`, and single-PUT video upload invokes `/complete-put`.

- [ ] **Step 2: Run web tests to verify failure**

Run: `pnpm --filter @rustfs-cloud/web test -- bucket-media-settings.spec.tsx`
Expected: FAIL

- [ ] **Step 3: Implement API client methods, `complete-put` hook in `upload-queue-store.ts`, and `BucketMediaSettingsDialog`**

Follow M3 flat tonal surface styling and `<M3Dialog>` conventions cleanly.

- [ ] **Step 4: Run web tests to verify pass**

Run: `pnpm --filter @rustfs-cloud/web test -- bucket-media-settings.spec.tsx`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src
git commit -m "feat(web): add bucket media/CORS settings dialog and single-PUT completion hook"
```

---

### Task 2: Media API Keys Management Page & Object Browser HLS / CDN Integration (`apps/web`)

**Files:**
- Create: `apps/web/src/features/media-keys/media-keys-view.tsx`
- Create: `apps/web/src/app/(dashboard)/media-keys/page.tsx` (verify existing route layout in `apps/web/src/app/`)
- Modify: `apps/web/src/features/objects/object-inspector.tsx`
- Modify: `apps/web/src/features/objects/object-table.tsx`
- Test: `apps/web/src/features/media-keys/__tests__/media-keys-view.spec.tsx`
- Test: `apps/web/src/features/objects/__tests__/object-browser.spec.tsx`

**Interfaces:**
- Consumes from Phase 1: `GET/POST/DELETE /api/media/keys`, `POST /api/media/keys/:id/rotate-webhook-secret`, `GET /api/media/assets`, `POST /api/buckets/:bucketId/objects/transcode`, `POST /api/v1/media/urls/sign` (or JWT equivalent for dashboard preview).
- Produces: Media Keys management UI (with 1-time secret modal + webhook secret rotation) and Object Inspector CDN URL presets (`/p/thumb`, `/p/md`, etc.) + HLS status badge + `"Chuyển HLS"` button for videos.

- [ ] **Step 1: Write failing RTL tests for Media Keys one-time secret reveal, webhook secret rotation, and Object Inspector `"Chuyển HLS"` + Preset/Signed CDN URL rendering**

Include Review Focus #1 and #4 assertions (public vs private bucket CDN URL behavior).

- [ ] **Step 2: Run web tests to verify failure**

Run: `pnpm --filter @rustfs-cloud/web test -- media-keys-view.spec.tsx object-browser.spec.tsx`
Expected: FAIL

- [ ] **Step 3: Implement `MediaKeysView`, navigation rail link, and `ObjectInspector` / `ObjectTable` media enhancements**

Keep React 19 clean (no render-phase `ref` mutation) and maintain `48px` table skeleton CLS=0 invariants.

- [ ] **Step 4: Run all web unit/component tests, typecheck, and lint**

Run: `pnpm --filter @rustfs-cloud/web typecheck && pnpm --filter @rustfs-cloud/web lint && pnpm --filter @rustfs-cloud/web test`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src
git commit -m "feat(web): add Media API Keys UI, HLS status/trigger, and CDN URL inspector"
```

---

### Task 3: Documentation (`AGENT.md`) & End-to-End Integration Verification (`apps/web/e2e`)

**Files:**
- Modify: `AGENT.md`
- Create: `apps/web/e2e/media-engine.spec.ts`

**Interfaces:**
- Updates `AGENT.md` with `services/media` invariants (dual container `--mode gateway|worker`, `MEDIA_DERIVED_BUCKET`, `upload_cors_origins` merged with `APP_URL`, `media_jobs` Postgres durability).
- `apps/web/e2e/media-engine.spec.ts` tests real upload -> Rust image transform (`?f=webp`) -> SVG/HTML `CSP: sandbox` XSS check -> FFmpeg HLS video transcode -> `master.m3u8` / segment fetch -> quota accounting + cleanup on delete.

- [ ] **Step 1: Write `apps/web/e2e/media-engine.spec.ts` covering the full media lifecycle**

Include Review Focus #5 and verify both Public preset/HLS and Private HMAC HLS token propagation against running `api`, `web`, `rustfs`, and `services/media`.

- [ ] **Step 2: Update `AGENT.md` architectural invariants cleanly**

Document the new derived bucket, CORS separation, and two-container Rust `services/media` boundary without removing existing invariants.

- [ ] **Step 3: Run full monorepo verification suite + Rust tests + E2E**

Run:
```bash
cargo test --manifest-path services/media/Cargo.toml
pnpm typecheck && pnpm lint && pnpm test
pnpm test:e2e
```
Expected: All suites PASS with 0 failures or skipped assertions.

- [ ] **Step 4: Commit**

```bash
git add AGENT.md apps/web/e2e
git commit -m "test(e2e): add media engine lifecycle E2E tests and update AGENT.md invariants"
```

---

## Self-Review Summary (Phase 3)
- Covered from Spec: Bucket settings (`auto_transcode_video`, `upload_cors_origins`, `cdn_cors_origins`, `cdn_enabled`), `complete-put` Dashboard single upload hook, manual `"Chuyển HLS"` action, Media API Keys & webhook secret rotation UI, CDN Preset/Signed/HLS URL UI, `AGENT.md` update, and full E2E verification.
- Verified cross-plan consistency: Route paths (`/api/buckets/:bucketId/media-settings`, `/api/buckets/:bucketId/objects/complete-put`, `/api/buckets/:bucketId/objects/transcode`, `/api/media/keys`, `/api/v1/media/uploads/*`), canonical HMAC formats, and table/column names match Phase 1 and Phase 2 verbatim.
