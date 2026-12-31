import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import {
	GetBucketCorsCommand,
	ListObjectsV2Command,
	S3Client,
} from '@aws-sdk/client-s3';
import type {
	BucketDto,
	MediaAssetDto,
	MediaSignedUrlResponseDto,
	MediaUploadInitResponseDto,
	PaginatedResponse,
	StorageOverviewDto,
} from '@rustfs-cloud/shared';
import { expect, test } from '@playwright/test';

const API_BASE_URL = 'http://localhost:4000';
const S3_BASE_URL = process.env.ZENO_E2E_GO === '1' ? 'http://127.0.0.1:19000' : 'http://localhost:9000';
const CDN_BASE_URL = process.env.ZENO_E2E_GO === '1' ? 'http://127.0.0.1:18080' : 'http://127.0.0.1:8080';
const MAILPIT_API_URL = process.env.ZENO_E2E_GO === '1' ? 'http://127.0.0.1:18025/api/v1' : 'http://127.0.0.1:8025/api/v1';
const DERIVED_BUCKET = 'zeno-media-derived';
const EXIF_SENTINEL = 'ZENO_FAKE_EXIF_GPS_SECRET_COORDS_10_7769_106_7009';

interface MailpitMessageSummary {
	ID: string;
	Subject: string;
	To?: Array<{ Address: string; Name?: string }>;
}

interface MailpitMessagesListResponse {
	messages?: MailpitMessageSummary[];
}

interface MailpitMessageDetailResponse {
	ID: string;
	Text?: string;
	HTML?: string;
}

async function waitForVerificationUrlFromMailpit(
	recipientEmail: string,
	timeoutMs = 20_000,
): Promise<string> {
	const normalizedTarget = recipientEmail.trim().toLowerCase();
	const deadline = Date.now() + timeoutMs;

	while (Date.now() < deadline) {
		const listRes = await fetch(`${MAILPIT_API_URL}/messages`);
		if (listRes.ok) {
			const listJson = (await listRes.json()) as MailpitMessagesListResponse;
			const matching = (listJson.messages ?? []).find((msg) =>
				(msg.To ?? []).some(
					(to) => to.Address.trim().toLowerCase() === normalizedTarget,
				),
			);

			if (matching) {
				const detailRes = await fetch(
					`${MAILPIT_API_URL}/message/${matching.ID}`,
				);
				if (detailRes.ok) {
					const detail =
						(await detailRes.json()) as MailpitMessageDetailResponse;
					const body = `${detail.Text ?? ''}\n${detail.HTML ?? ''}`;
					const urlMatch = body.match(
						/https?:\/\/[^\s"'<>]+\/verify-email\?token=[a-f0-9]+/i,
					);
					if (urlMatch?.[0]) {
						return urlMatch[0];
					}
				}
			}
		}

		await new Promise((resolve) => setTimeout(resolve, 400));
	}

	throw new Error(
		`Timed out waiting for verification email in Mailpit for ${recipientEmail}`,
	);
}

const CRC32_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let k = 0; k < 8; k++) {
			c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[i] = c >>> 0;
	}
	return table;
})();

function crc32(buf: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of buf) {
		crc = (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
	const typeBuf = Buffer.from(type, 'ascii');
	const lenBuf = Buffer.alloc(4);
	lenBuf.writeUInt32BE(data.length, 0);
	const crcInput = Buffer.concat([typeBuf, data]);
	const crcBuf = Buffer.alloc(4);
	crcBuf.writeUInt32BE(crc32(crcInput), 0);
	return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function buildPngWithMetadata(
	width: number,
	height: number,
	metadataMarker: string,
): Buffer {
	const signature = Buffer.from([
		0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
	]);

	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8; // bit depth
	ihdr[9] = 6; // RGBA
	ihdr[10] = 0; // compression
	ihdr[11] = 0; // filter
	ihdr[12] = 0; // interlace

	const textChunkData = Buffer.from(`Comment\0${metadataMarker}`, 'utf8');

	const rowStride = 1 + width * 4;
	const raw = Buffer.alloc(rowStride * height);
	for (let y = 0; y < height; y++) {
		const rowStart = y * rowStride;
		raw[rowStart] = 0; // filter type 0
		for (let x = 0; x < width; x++) {
			const px = rowStart + 1 + x * 4;
			raw[px] = 34;
			raw[px + 1] = 139;
			raw[px + 2] = 230;
			raw[px + 3] = 255;
		}
	}

	const idat = deflateSync(raw);

	return Buffer.concat([
		signature,
		pngChunk('IHDR', ihdr),
		pngChunk('tEXt', textChunkData),
		pngChunk('IDAT', idat),
		pngChunk('IEND', Buffer.alloc(0)),
	]);
}

function generateTestMp4Buffer(): Buffer {
	const tempDir = mkdtempSync(path.join(os.tmpdir(), 'zeno-e2e-mp4-'));
	const outPath = path.join(tempDir, 'sample.mp4');
	try {
		execFileSync(
			'ffmpeg',
			[
				'-y',
				'-hide_banner',
				'-loglevel',
				'error',
				'-f',
				'lavfi',
				'-i',
				'testsrc=duration=2:size=640x360:rate=24',
				'-f',
				'lavfi',
				'-i',
				'sine=frequency=440:duration=2',
				'-c:v',
				'libx264',
				'-preset',
				'ultrafast',
				'-pix_fmt',
				'yuv420p',
				'-c:a',
				'aac',
				'-movflags',
				'+faststart',
				outPath,
			],
			{ stdio: 'pipe' },
		);
		return readFileSync(outPath);
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

function toGatewayUrl(rawUrl: string): string {
	const parsed = new URL(rawUrl);
	const base = new URL(CDN_BASE_URL);
	parsed.protocol = base.protocol;
	parsed.hostname = base.hostname;
	parsed.port = base.port;
	return parsed.toString();
}

function assertWebpMagicBytes(buf: Buffer): void {
	expect(buf.byteLength).toBeGreaterThan(16);
	expect(buf.subarray(0, 4).toString('ascii')).toBe('RIFF');
	expect(buf.subarray(8, 12).toString('ascii')).toBe('WEBP');
}

function assertCdnSecurityHeaders(headers: Headers): void {
	expect(headers.get('content-security-policy')).toBe('sandbox');
	expect(headers.get('x-content-type-options')).toBe('nosniff');
}

async function uploadViaMediaApi(params: {
	mediaApiKey: string;
	bucketId: string;
	key: string;
	contentType: string;
	body: Buffer;
	transcodeVideo?: boolean;
}): Promise<{ asset: MediaAssetDto; jobId: string | null }> {
	const initRes = await fetch(`${API_BASE_URL}/api/v1/media/uploads/init`, {
		method: 'POST',
		headers: {
			Authorization: `Bearer ${params.mediaApiKey}`,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({
			bucketId: params.bucketId,
			key: params.key,
			declaredSize: params.body.byteLength,
			contentType: params.contentType,
			...(params.transcodeVideo !== undefined
				? { transcodeVideo: params.transcodeVideo }
				: {}),
		}),
	});
	expect(initRes.status).toBe(200);
	const initBody = (await initRes.json()) as MediaUploadInitResponseDto;
	expect(initBody.method).toBe('put');
	const uploadUrl = initBody.uploadSession.uploadUrl;
	expect(uploadUrl).toBeTruthy();
	if (!uploadUrl) {
		throw new Error('Missing uploadUrl from init response');
	}

	const putRes = await fetch(uploadUrl, {
		method: 'PUT',
		headers: {
			'Content-Type': params.contentType,
		},
		body: new Uint8Array(params.body),
	});
	expect(putRes.ok).toBe(true);

	const completeRes = await fetch(
		`${API_BASE_URL}/api/v1/media/uploads/${initBody.assetId}/complete`,
		{
			method: 'POST',
			headers: {
				Authorization: `Bearer ${params.mediaApiKey}`,
				'Content-Type': 'application/json',
			},
			body: JSON.stringify({
				key: params.key,
				...(params.transcodeVideo !== undefined
					? { transcodeVideo: params.transcodeVideo }
					: {}),
			}),
		},
	);
	expect(completeRes.status).toBe(200);
	return (await completeRes.json()) as {
		asset: MediaAssetDto;
		jobId: string | null;
	};
}

async function waitForAssetHlsReady(
	fetcher: () => Promise<MediaAssetDto>,
	timeoutMs = 60_000,
): Promise<MediaAssetDto> {
	const deadline = Date.now() + timeoutMs;
	let lastStatus = 'unknown';
	while (Date.now() < deadline) {
		const asset = await fetcher();
		lastStatus = asset.hlsStatus;
		if (asset.hlsStatus === 'ready') {
			return asset;
		}
		if (asset.hlsStatus === 'failed') {
			throw new Error(`HLS transcoding failed for asset ${asset.id}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	throw new Error(
		`Timed out waiting for HLS ready (last status: ${lastStatus})`,
	);
}

test.describe('RustFS Media Engine & CDN Pipeline — Full E2E Lifecycle', () => {
	test('validates Media & CORS UI, Media API keys + rotation, WebP transform + XSS safety, HMAC private media, real FFmpeg HLS transcode, and derived quota cleanup', async ({
		page,
		browser,
	}) => {
		test.setTimeout(180_000);

		const runId = `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
		const tenantFullName = `Media E2E ${runId}`;
		const tenantEmail = `media-e2e-${runId}@example.com`;
		const tenantPassword = 'TenantStrongPass123!';

		let tenantAccessToken = '';
		let bucketPrefix = '';
		let pubBucketName = '';
		let privBucketName = '';
		let pubBucketId = '';
		let privBucketId = '';
		let mediaApiKey = '';
		let initialWebhookSecret = '';
		let rotatedWebhookSecret = '';
		let pubVideoAsset!: MediaAssetDto;
		let privVideoAsset!: MediaAssetDto;

		const heroPng = buildPngWithMetadata(1200, 800, EXIF_SENTINEL);
		const privatePng = buildPngWithMetadata(400, 300, EXIF_SENTINEL);
		const svgXssPayload = Buffer.from(
			'<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120"><script>window.__xss=1;alert("xss")</script><rect width="120" height="120" fill="red"/></svg>',
			'utf8',
		);
		const sampleMp4 = generateTestMp4Buffer();

		const adminS3 = new S3Client({
			endpoint: S3_BASE_URL,
			region: 'us-east-1',
			forcePathStyle: true,
			credentials: {
				accessKeyId: process.env.ZENO_E2E_GO === '1' ? 'zenofixture' : 'rustfsadmin',
				secretAccessKey: process.env.ZENO_E2E_GO === '1' ? process.env.M1_TEST_S3_PASSWORD! : 'rustfsadmin',
			},
		});

		try {
			// -----------------------------------------------------------------------
			// 1. Register tenant, verify via Mailpit, login, and upgrade to Pro plan
			// -----------------------------------------------------------------------
			await test.step('1. Register tenant, verify via Mailpit, login, and upgrade tenant to Pro plan', async () => {
				await page.goto('/register');
				await page.locator('#register-full-name').fill(tenantFullName);
				await page.locator('#register-email').fill(tenantEmail);
				await page.locator('#register-password').fill(tenantPassword);
				await page.getByRole('button', { name: 'Create account' }).click();

				await expect(
					page.getByRole('heading', {
						name: 'Check your email to activate your tenant',
					}),
				).toBeVisible();

				const verifyUrl = await waitForVerificationUrlFromMailpit(tenantEmail);
				await page.goto(verifyUrl);
				await expect(
					page.getByRole('heading', { name: 'Email verified' }),
				).toBeVisible();

				await page
					.getByRole('link', { name: 'Sign in to your portal' })
					.click();
				await expect(page).toHaveURL(/\/login$/);

				const loginResponsePromise = page.waitForResponse(
					(res) =>
						res.url() === `${API_BASE_URL}/api/auth/login` &&
						res.request().method() === 'POST' &&
						res.status() === 200,
				);

				await page.locator('#login-email').fill(tenantEmail);
				await page.locator('#login-password').fill(tenantPassword);
				await page.getByRole('button', { name: 'Sign in' }).click();

				const loginResponse = await loginResponsePromise;
				const loginPayload = (await loginResponse.json()) as {
					accessToken: string;
					user: { bucketPrefix: string };
				};
				tenantAccessToken = loginPayload.accessToken;
				bucketPrefix = loginPayload.user.bucketPrefix;
				expect(bucketPrefix).toMatch(/^u[0-9a-f]{8}-$/);
				await expect(page).toHaveURL(/\/overview$/);

				// Super Admin upgrades tenant to Pro plan (allowVideoHls = true)
				const adminContext = await browser.newContext();
				try {
					const adminPage = await adminContext.newPage();
					await adminPage.goto('/login');
					await adminPage.locator('#login-email').fill('admin@rustfs.local');
					await adminPage.locator('#login-password').fill(process.env.ZENO_E2E_GO === '1' ? process.env.M1_TEST_ADMIN_PASSWORD! : 'ChangeMe123!');
					await adminPage.getByRole('button', { name: 'Sign in' }).click();
					await expect(adminPage).toHaveURL(/\/overview$/);

					await adminPage.getByRole('link', { name: 'Tenants' }).click();
					await expect(adminPage).toHaveURL(/\/tenants$/);

					await adminPage
						.locator('#tenants-search-input')
						.fill(tenantEmail);
					const tenantRow = adminPage.locator('tr', { hasText: tenantEmail });
					await expect(tenantRow).toBeVisible();

					await adminPage
						.getByRole('button', { name: `Chỉnh quota ${tenantEmail}` })
						.click();
					const quotaDialog = adminPage.locator('dialog[open]');
					await expect(quotaDialog).toBeVisible();

					await quotaDialog.locator('#tenant-plan-select').click();
					await adminPage.getByRole('option', { name: /^Pro —/ }).click();
					await quotaDialog
						.getByRole('button', { name: 'Lưu thay đổi' })
						.click();

					await expect(quotaDialog).toHaveCount(0);
					await expect(
						tenantRow.getByText('Pro', { exact: true }),
					).toBeVisible();
				} finally {
					await adminContext.close();
				}
			});

			// -----------------------------------------------------------------------
			// 2. Create Public & Private buckets, configure Media & CORS UI, verify RustFS CORS
			// -----------------------------------------------------------------------
			await test.step('2. Create Public & Private buckets, configure Media & CORS settings UI, and verify RustFS CORS', async () => {
				await page.getByRole('link', { name: /^Buckets/ }).click();
				await expect(page).toHaveURL(/\/buckets$/);

				// Create Public bucket
				await page.getByRole('button', { name: 'Tạo Bucket' }).click();
				const createPubDialog = page.locator('dialog[open]');
				await createPubDialog
					.locator('#create-bucket-display-name')
					.fill('media-pub');
				await createPubDialog
					.getByRole('button', { name: 'Tạo Bucket' })
					.click();
				await expect(createPubDialog).toHaveCount(0);

				pubBucketName = `${bucketPrefix}media-pub`;
				await expect(
					page.getByRole('link', { name: pubBucketName }),
				).toBeVisible();

				// Enable Public Read
				const accessToggleBtn = page.getByRole('button', {
					name: `Đổi quyền truy cập ${pubBucketName}`,
				});
				await accessToggleBtn.click();
				const publicModal = page.locator('dialog[open]');
				await publicModal
					.getByRole('button', { name: 'Xác nhận bật Public Read' })
					.click();
				await expect(accessToggleBtn).toContainText('Public Read');

				// Configure Media & CORS on public bucket
				await page
					.getByRole('button', { name: `Media & CORS ${pubBucketName}` })
					.click();
				const mediaDialog = page.locator('dialog[open]');
				await expect(mediaDialog).toBeVisible();

				const autoTranscodeSwitch = mediaDialog.getByRole('switch', {
					name: 'Auto-transcode Video (HLS)',
				});
				await expect(autoTranscodeSwitch).toHaveAttribute(
					'aria-checked',
					'false',
				);
				await autoTranscodeSwitch.click();
				await expect(autoTranscodeSwitch).toHaveAttribute(
					'aria-checked',
					'true',
				);

				await mediaDialog
					.locator('textarea[name="uploadCorsOrigins"]')
					.fill('https://external-app.example.com');

				await mediaDialog
					.getByRole('button', { name: 'Lưu cài đặt' })
					.click();
				await expect(mediaDialog).toHaveCount(0);

				// Verify RustFS bucket CORS includes both APP_URL and external upload origin
				const corsOut = await adminS3.send(
					new GetBucketCorsCommand({ Bucket: pubBucketName }),
				);
				const allowedOrigins = corsOut.CORSRules?.[0]?.AllowedOrigins ?? [];
				expect(allowedOrigins).toContain('http://localhost:3000');
				expect(allowedOrigins).toContain('https://external-app.example.com');
				expect(corsOut.CORSRules?.[0]?.AllowedMethods).toEqual(
					expect.arrayContaining(['GET', 'PUT', 'HEAD']),
				);
				expect(corsOut.CORSRules?.[0]?.ExposeHeaders).toContain('ETag');

				// Live RustFS OPTIONS preflight check for external upload origin
				const preflightRes = await fetch(
					`${S3_BASE_URL}/${pubBucketName}/cors-probe.png`,
					{
						method: 'OPTIONS',
						headers: {
							Origin: 'https://external-app.example.com',
							'Access-Control-Request-Method': 'PUT',
						},
					},
				);
				expect(preflightRes.ok).toBe(true);
				expect(preflightRes.headers.get('access-control-allow-origin')).toBe(
					'https://external-app.example.com',
				);

				// Create Private bucket
				await page.getByRole('button', { name: 'Tạo Bucket' }).click();
				const createPrivDialog = page.locator('dialog[open]');
				await createPrivDialog
					.locator('#create-bucket-display-name')
					.fill('media-priv');
				await createPrivDialog
					.getByRole('button', { name: 'Tạo Bucket' })
					.click();
				await expect(createPrivDialog).toHaveCount(0);

				privBucketName = `${bucketPrefix}media-priv`;
				await expect(
					page.getByRole('link', { name: privBucketName }),
				).toBeVisible();

				const bucketsRes = await fetch(`${API_BASE_URL}/api/buckets`, {
					headers: { Authorization: `Bearer ${tenantAccessToken}` },
				});
				expect(bucketsRes.status).toBe(200);
				const bucketsJson =
					(await bucketsRes.json()) as PaginatedResponse<BucketDto>;
				const pubBucket = bucketsJson.data.find(
					(b) => b.rustfsBucketName === pubBucketName,
				);
				const privBucket = bucketsJson.data.find(
					(b) => b.rustfsBucketName === privBucketName,
				);
				expect(pubBucket).toBeDefined();
				expect(privBucket).toBeDefined();
				if (!pubBucket || !privBucket) {
					throw new Error('Expected both pubBucket and privBucket to exist');
				}
				pubBucketId = pubBucket.id;
				privBucketId = privBucket.id;
			});

			// -----------------------------------------------------------------------
			// 3. Create Media API Key, verify 1-time secret reveal + DOM wipe + rotation
			// -----------------------------------------------------------------------
			await test.step('3. Create Media API Key, verify 1-time secret reveal, DOM wipe, and webhook secret rotation', async () => {
				await page.getByRole('link', { name: 'Media Keys' }).click();
				await expect(page).toHaveURL(/\/media-keys$/);

				await page
					.getByRole('button', { name: 'Tạo Media API Key' })
					.click();
				const createKeyDialog = page.locator('dialog[open]');
				await createKeyDialog
					.locator('#media-key-name')
					.fill('e2e-external-app');
				await createKeyDialog
					.getByRole('button', { name: 'Tạo Media Key' })
					.click();

				const secretDialog = page.locator('dialog[open]');
				await expect(
					secretDialog.getByRole('heading', {
						name: 'Lưu lại Media API Key & Webhook Secret',
					}),
				).toBeVisible();

				const secretCodes = secretDialog.locator('code');
				await expect(secretCodes).toHaveCount(2);
				mediaApiKey = (await secretCodes.nth(0).innerText()).trim();
				initialWebhookSecret = (await secretCodes.nth(1).innerText()).trim();

				expect(mediaApiKey.startsWith('zeno_mk_')).toBe(true);
				expect(initialWebhookSecret.length).toBeGreaterThanOrEqual(32);

				await secretDialog
					.getByRole('button', { name: 'Tôi đã lưu an toàn' })
					.click();
				await expect(secretDialog).toHaveCount(0);

				const contentAfterCreateClose = await page.content();
				expect(contentAfterCreateClose).not.toContain(mediaApiKey);
				expect(contentAfterCreateClose).not.toContain(initialWebhookSecret);

				// Rotate webhook secret on Dashboard UI
				await page
					.getByRole('button', {
						name: 'Xoay Webhook Secret e2e-external-app',
					})
					.click();

				const rotateDialog = page.locator('dialog[open]');
				await expect(
					rotateDialog.getByRole('heading', {
						name: 'Lưu lại Webhook Secret mới',
					}),
				).toBeVisible();

				const rotateCodes = rotateDialog.locator('code');
				await expect(rotateCodes).toHaveCount(1);
				rotatedWebhookSecret = (await rotateCodes.nth(0).innerText()).trim();
				expect(rotatedWebhookSecret.length).toBeGreaterThanOrEqual(32);
				expect(rotatedWebhookSecret).not.toBe(initialWebhookSecret);

				await rotateDialog
					.getByRole('button', { name: 'Tôi đã lưu an toàn' })
					.click();
				await expect(rotateDialog).toHaveCount(0);

				const contentAfterRotateClose = await page.content();
				expect(contentAfterRotateClose).not.toContain(rotatedWebhookSecret);
			});

			// -----------------------------------------------------------------------
			// 4. External /api/v1/media/* upload, WebP transform, .svg XSS, and /s/... HMAC
			// -----------------------------------------------------------------------
			await test.step('4. Upload images via /api/v1/media/* and verify WebP transform, EXIF stripping, SVG XSS neutralization, and private /s/... HMAC', async () => {
				expect(Buffer.from(heroPng).toString('utf8')).toContain(EXIF_SENTINEL);

				const heroUpload = await uploadViaMediaApi({
					mediaApiKey,
					bucketId: pubBucketId,
					key: 'images/hero.png',
					contentType: 'image/png',
					body: heroPng,
				});
				expect(heroUpload.asset.kind).toBe('image');

				const assetCheckRes = await fetch(
					`${API_BASE_URL}/api/v1/media/assets/${heroUpload.asset.id}`,
					{
						headers: { Authorization: `Bearer ${mediaApiKey}` },
					},
				);
				expect(assetCheckRes.status).toBe(200);

				// Public WebP transform on media-gateway:8080
				const webpRes = await fetch(
					`${CDN_BASE_URL}/p/md/${pubBucketName}/images/hero.png`,
				);
				expect(webpRes.status).toBe(200);
				expect(webpRes.headers.get('content-type')).toBe('image/webp');
				expect(webpRes.headers.get('cache-control')).toBe(
					'public, max-age=31536000, immutable',
				);
				expect(webpRes.headers.get('content-disposition')).toBe('inline');
				assertCdnSecurityHeaders(webpRes.headers);

				const webpBuf = Buffer.from(await webpRes.arrayBuffer());
				assertWebpMagicBytes(webpBuf);
				expect(webpBuf.toString('utf8')).not.toContain(EXIF_SENTINEL);

				// .svg XSS neutralization
				await uploadViaMediaApi({
					mediaApiKey,
					bucketId: pubBucketId,
					key: 'xss/evil.svg',
					contentType: 'image/svg+xml',
					body: svgXssPayload,
				});

				const svgTransformRes = await fetch(
					`${CDN_BASE_URL}/p/md/${pubBucketName}/xss/evil.svg`,
				);
				expect(svgTransformRes.status).toBe(415);
				assertCdnSecurityHeaders(svgTransformRes.headers);

				const svgOrigRes = await fetch(
					`${CDN_BASE_URL}/p/orig/${pubBucketName}/xss/evil.svg`,
				);
				expect(svgOrigRes.status).toBe(200);
				expect(svgOrigRes.headers.get('content-type')).toBe(
					'application/octet-stream',
				);
				expect(svgOrigRes.headers.get('content-disposition')).toContain(
					'attachment',
				);
				assertCdnSecurityHeaders(svgOrigRes.headers);

				// Private bucket image -> unauthenticated /p/md rejected, signed /s/... succeeds
				await uploadViaMediaApi({
					mediaApiKey,
					bucketId: privBucketId,
					key: 'private/secret.png',
					contentType: 'image/png',
					body: privatePng,
				});

				const privUnauthRes = await fetch(
					`${CDN_BASE_URL}/p/md/${privBucketName}/private/secret.png`,
				);
				expect(privUnauthRes.status).toBe(403);

				const signImgRes = await fetch(
					`${API_BASE_URL}/api/v1/media/urls/sign`,
					{
						method: 'POST',
						headers: {
							Authorization: `Bearer ${mediaApiKey}`,
							'Content-Type': 'application/json',
						},
						body: JSON.stringify({
							type: 'image',
							bucketId: privBucketId,
							key: 'private/secret.png',
							ops: { w: 200, h: 200, fit: 'cover', f: 'webp' },
							expiresInSec: 3600,
						}),
					},
				);
				expect(signImgRes.status).toBe(200);
				const signedImg =
					(await signImgRes.json()) as MediaSignedUrlResponseDto;
				expect(signedImg.url).toContain('/s/');

				const privSignedRes = await fetch(toGatewayUrl(signedImg.url));
				expect(privSignedRes.status).toBe(200);
				expect(privSignedRes.headers.get('content-type')).toBe('image/webp');
				expect(privSignedRes.headers.get('cache-control')).toBe(
					'private, no-store',
				);
				assertCdnSecurityHeaders(privSignedRes.headers);
				assertWebpMagicBytes(Buffer.from(await privSignedRes.arrayBuffer()));

				const tamperedUrl = toGatewayUrl(signedImg.url).replace(
					/\/s\/[^/]+\//,
					'/s/tampered-invalid-sig/',
				);
				const tamperedRes = await fetch(tamperedUrl);
				expect(tamperedRes.status).toBe(403);
			});

			// -----------------------------------------------------------------------
			// 5. Real MP4 FFmpeg HLS transcode (Public /v/... & Private /vs/...),
			//    derived quota accounting, and cleanup on delete
			// -----------------------------------------------------------------------
			await test.step('5. Transcode real MP4 to HLS, verify Public /v/... & Private /vs/... token propagation, derived quota accounting, and delete cleanup', async () => {
				// 5a. Upload public video via Dashboard UI (auto_transcode_video = true)
				await page.goto(`/buckets/${pubBucketName}`);
				const fileInput = page.getByTestId('object-upload-file-input');
				await expect(fileInput).toBeEnabled();

				const completePutPromise = page.waitForResponse(
					(res) =>
						res.url().includes('/objects/complete-put') &&
						res.request().method() === 'POST',
					{ timeout: 30_000 },
				);

				await fileInput.setInputFiles({
					name: 'public-clip.mp4',
					mimeType: 'video/mp4',
					buffer: sampleMp4,
				});

				const completePutRes = await completePutPromise;
				expect(completePutRes.status()).toBe(200);
				const completePutBody = (await completePutRes.json()) as {
					ok: boolean;
					assetId: string | null;
					jobId: string | null;
				};
				expect(completePutBody.ok).toBe(true);
				expect(completePutBody.assetId).toBeTruthy();
				expect(completePutBody.jobId).toBeTruthy();

				const pubAssetId = completePutBody.assetId;
				if (!pubAssetId) {
					throw new Error('Missing assetId from complete-put response');
				}
				pubVideoAsset = await waitForAssetHlsReady(async () => {
					const res = await fetch(
						`${API_BASE_URL}/api/v1/media/assets/${pubAssetId}`,
						{
							headers: { Authorization: `Bearer ${mediaApiKey}` },
						},
					);
					expect(res.status).toBe(200);
					return (await res.json()) as MediaAssetDto;
				});

				expect(pubVideoAsset.derivedBytes).toBeGreaterThan(0);
				expect(pubVideoAsset.width).toBe(640);
				expect(pubVideoAsset.height).toBe(360);
				expect(pubVideoAsset.durationMs).toBeGreaterThan(1000);
				expect(pubVideoAsset.hlsRenditions?.length ?? 0).toBeGreaterThanOrEqual(
					1,
				);

				// Wait for UI row to reflect HLS sẵn sàng
				await expect(page.getByText('HLS sẵn sàng').first()).toBeVisible({
					timeout: 20_000,
				});

				// Public poster.webp
				const pubPosterRes = await fetch(
					`${CDN_BASE_URL}/v/${pubVideoAsset.id}/poster.webp`,
				);
				expect(pubPosterRes.status).toBe(200);
				expect(pubPosterRes.headers.get('content-type')).toBe('image/webp');
				expect(pubPosterRes.headers.get('cache-control')).toBe(
					'public, max-age=31536000, immutable',
				);
				assertCdnSecurityHeaders(pubPosterRes.headers);
				assertWebpMagicBytes(Buffer.from(await pubPosterRes.arrayBuffer()));

				// Public master.m3u8 -> child index.m3u8 -> .ts segment
				const pubMasterRes = await fetch(
					`${CDN_BASE_URL}/v/${pubVideoAsset.id}/hls/master.m3u8`,
				);
				expect(pubMasterRes.status).toBe(200);
				expect(pubMasterRes.headers.get('content-type')).toBe(
					'application/vnd.apple.mpegurl',
				);
				expect(pubMasterRes.headers.get('cache-control')).toBe(
					'public, max-age=31536000, immutable',
				);
				assertCdnSecurityHeaders(pubMasterRes.headers);

				const pubMasterText = await pubMasterRes.text();
				expect(pubMasterText).toContain('#EXTM3U');
				const pubVariantLine = pubMasterText
					.split(/\r?\n/)
					.map((l) => l.trim())
					.find((l) => l.length > 0 && !l.startsWith('#'));
				expect(pubVariantLine).toBeTruthy();

				const pubVariantRes = await fetch(
					`${CDN_BASE_URL}/v/${pubVideoAsset.id}/hls/${pubVariantLine}`,
				);
				expect(pubVariantRes.status).toBe(200);
				expect(pubVariantRes.headers.get('content-type')).toBe(
					'application/vnd.apple.mpegurl',
				);
				const pubVariantText = await pubVariantRes.text();
				const pubSegLine = pubVariantText
					.split(/\r?\n/)
					.map((l) => l.trim())
					.find((l) => l.length > 0 && !l.startsWith('#') && l.endsWith('.ts'));
				expect(pubSegLine).toBeTruthy();

				const pubVariantDir = (pubVariantLine ?? '').split('/')[0];
				const pubSegRes = await fetch(
					`${CDN_BASE_URL}/v/${pubVideoAsset.id}/hls/${pubVariantDir}/${pubSegLine}`,
				);
				expect(pubSegRes.status).toBe(200);
				expect(pubSegRes.headers.get('content-type')).toBe('video/mp2t');
				expect(pubSegRes.headers.get('content-disposition')).toBe('inline');
				const pubSegBuf = Buffer.from(await pubSegRes.arrayBuffer());
				expect(pubSegBuf[0]).toBe(0x47); // MPEG-TS sync byte

				// 5b. Upload private video via Media API + transcodeVideo: true -> verify /vs/... token propagation
				const privUpload = await uploadViaMediaApi({
					mediaApiKey,
					bucketId: privBucketId,
					key: 'videos/private-clip.mp4',
					contentType: 'video/mp4',
					body: sampleMp4,
					transcodeVideo: true,
				});
				expect(privUpload.jobId).toBeTruthy();

				privVideoAsset = await waitForAssetHlsReady(async () => {
					const res = await fetch(
						`${API_BASE_URL}/api/v1/media/assets/${privUpload.asset.id}`,
						{
							headers: { Authorization: `Bearer ${mediaApiKey}` },
						},
					);
					expect(res.status).toBe(200);
					return (await res.json()) as MediaAssetDto;
				});
				expect(privVideoAsset.derivedBytes).toBeGreaterThan(0);

				// Public /v/... route must deny private video
				const privPublicDenyRes = await fetch(
					`${CDN_BASE_URL}/v/${privVideoAsset.id}/hls/master.m3u8`,
				);
				expect(privPublicDenyRes.status).toBe(403);

				// Sign /vs/... HLS master URL
				const signHlsRes = await fetch(
					`${API_BASE_URL}/api/v1/media/urls/sign`,
					{
						method: 'POST',
						headers: {
							Authorization: `Bearer ${mediaApiKey}`,
							'Content-Type': 'application/json',
						},
						body: JSON.stringify({
							type: 'video_hls',
							assetId: privVideoAsset.id,
							expiresInSec: 3600,
						}),
					},
				);
				expect(signHlsRes.status).toBe(200);
				const signedHls =
					(await signHlsRes.json()) as MediaSignedUrlResponseDto;
				expect(signedHls.url).toContain('/vs/');

				const privMasterRes = await fetch(toGatewayUrl(signedHls.url));
				expect(privMasterRes.status).toBe(200);
				expect(privMasterRes.headers.get('cache-control')).toBe(
					'private, no-store',
				);
				assertCdnSecurityHeaders(privMasterRes.headers);

				const privMasterText = await privMasterRes.text();
				const privVariantLine = privMasterText
					.split(/\r?\n/)
					.map((l) => l.trim())
					.find((l) => l.length > 0 && !l.startsWith('#'));
				expect(privVariantLine).toContain('?token=');
				expect(privVariantLine).toContain('&exp=');

				const privVariantRes = await fetch(
					`${CDN_BASE_URL}/vs/${privVideoAsset.id}/hls/${privVariantLine}`,
				);
				expect(privVariantRes.status).toBe(200);
				expect(privVariantRes.headers.get('cache-control')).toBe(
					'private, no-store',
				);

				const privVariantText = await privVariantRes.text();
				const privSegLine = privVariantText
					.split(/\r?\n/)
					.map((l) => l.trim())
					.find((l) => l.length > 0 && !l.startsWith('#'));
				expect(privSegLine).toContain('.ts?token=');
				expect(privSegLine).toContain('&exp=');

				const privVariantDir = (privVariantLine ?? '').split('/')[0];
				const privSegRes = await fetch(
					`${CDN_BASE_URL}/vs/${privVideoAsset.id}/hls/${privVariantDir}/${privSegLine}`,
				);
				expect(privSegRes.status).toBe(200);
				expect(privSegRes.headers.get('content-type')).toBe('video/mp2t');
				expect(privSegRes.headers.get('cache-control')).toBe(
					'private, no-store',
				);
				const privSegBuf = Buffer.from(await privSegRes.arrayBuffer());
				expect(privSegBuf[0]).toBe(0x47);

				// Unsigned segment request on /vs/... must fail
				const unsignedSegPath = (privSegLine ?? '').split('?')[0];
				const privUnsignedSegRes = await fetch(
					`${CDN_BASE_URL}/vs/${privVideoAsset.id}/hls/${privVariantDir}/${unsignedSegPath}`,
				);
				expect(privUnsignedSegRes.status).toBe(403);

				// 5c. Derived quota accounting & cleanup on object delete
				const overviewBeforeRes = await fetch(
					`${API_BASE_URL}/api/buckets/overview`,
					{
						headers: { Authorization: `Bearer ${tenantAccessToken}` },
					},
				);
				expect(overviewBeforeRes.status).toBe(200);
				const overviewBefore =
					(await overviewBeforeRes.json()) as StorageOverviewDto;
				expect(overviewBefore.totalDerivedBytes).toBe(
					pubVideoAsset.derivedBytes + privVideoAsset.derivedBytes,
				);

				const pubDerivedPrefix = pubVideoAsset.derivedPrefix;
				expect(pubDerivedPrefix).toBeTruthy();
				if (!pubDerivedPrefix) {
					throw new Error('Missing derivedPrefix on public video asset');
				}

				const derivedBeforeList = await adminS3.send(
					new ListObjectsV2Command({
						Bucket: DERIVED_BUCKET,
						Prefix: pubDerivedPrefix,
					}),
				);
				expect((derivedBeforeList.Contents ?? []).length).toBeGreaterThan(0);

				// Delete public-clip.mp4 via Dashboard Object Inspector
				await page.getByText('public-clip.mp4').first().click();
				const deleteResPromise = page.waitForResponse(
					(res) =>
						res.url().includes('/objects/delete') &&
						res.request().method() === 'POST',
				);
				await page.getByRole('button', { name: 'Xóa file' }).click();
				const deleteRes = await deleteResPromise;
				expect(deleteRes.status()).toBe(200);

				// Derived prefix in zeno-media-derived must be cleaned up
				const derivedAfterList = await adminS3.send(
					new ListObjectsV2Command({
						Bucket: DERIVED_BUCKET,
						Prefix: pubDerivedPrefix,
					}),
				);
				expect(derivedAfterList.Contents ?? []).toHaveLength(0);

				// Overview derived bytes must decrease by pubVideoAsset.derivedBytes
				const overviewAfterRes = await fetch(
					`${API_BASE_URL}/api/buckets/overview`,
					{
						headers: { Authorization: `Bearer ${tenantAccessToken}` },
					},
				);
				expect(overviewAfterRes.status).toBe(200);
				const overviewAfter =
					(await overviewAfterRes.json()) as StorageOverviewDto;
				expect(overviewAfter.totalDerivedBytes).toBe(
					privVideoAsset.derivedBytes,
				);

				// Deleted asset HLS playlist must return 404 on media-gateway
				const deletedMasterRes = await fetch(
					`${CDN_BASE_URL}/v/${pubVideoAsset.id}/hls/master.m3u8`,
				);
				expect(deletedMasterRes.status).toBe(404);
			});
		} finally {
			adminS3.destroy();
		}
	});
});
