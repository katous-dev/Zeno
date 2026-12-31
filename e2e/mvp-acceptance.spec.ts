import {
	CreateBucketCommand,
	GetObjectCommand,
	ListBucketsCommand,
	ListObjectsV2Command,
	PutObjectCommand,
	S3Client,
} from '@aws-sdk/client-s3';
import { expect, test } from '@playwright/test';

const API_BASE_URL = 'http://localhost:4000';
const S3_BASE_URL = process.env.ZENO_E2E_GO === '1' ? 'http://127.0.0.1:19000' : 'http://localhost:9000';
const MAILPIT_API_URL = process.env.ZENO_E2E_GO === '1' ? 'http://127.0.0.1:18025/api/v1' : 'http://127.0.0.1:8025/api/v1';
const ODD_MULTIPART_FILE_BYTES = 12_897_485; // ~12.3 MiB (8 MiB Part 1 + 4,508,877-byte odd Part 2)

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

async function expectS3AccessDenied(
	operation: () => Promise<unknown>,
): Promise<void> {
	let caught: unknown = null;
	try {
		await operation();
	} catch (err) {
		caught = err;
	}

	expect(caught).not.toBeNull();
	const s3Err = caught as {
		name?: string;
		Code?: string;
		$metadata?: { httpStatusCode?: number };
	};
	const isDenied =
		s3Err.name === 'AccessDenied' ||
		s3Err.Code === 'AccessDenied' ||
		s3Err.$metadata?.httpStatusCode === 403;
	expect(isDenied).toBe(true);
}

test.describe('RustFS Multi-Tenant Cloud Admin — Full-Stack MVP Acceptance (§11.2)', () => {
	test('validates onboarding, odd-part multipart CORS upload + public read, scoped S3 service accounts, and 3-layer suspension', async ({
		page,
		browser,
	}) => {
		const runId = `${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
		const tenantFullName = `E2E Tenant ${runId}`;
		const tenantEmail = `tenant-${runId}@example.com`;
		const tenantPassword = 'TenantStrongPass123!';

		let tenantAccessToken = '';
		let bucketPrefix = '';
		let rustfsBucketName = '';
		let mintedAccessKeyId = '';
		let mintedSecretAccessKey = '';

		const oddPayload = Buffer.allocUnsafe(ODD_MULTIPART_FILE_BYTES);
		for (let i = 0; i < ODD_MULTIPART_FILE_BYTES; i++) {
			oddPayload[i] = (i * 31 + 17) & 0xff;
		}
		const oddObjectKey = 'odd-12-3mib.bin';

		// -------------------------------------------------------------------------
		// 1. Register tenant -> read Mailpit /api/v1/messages -> verify -> login
		// -------------------------------------------------------------------------
		await test.step('1. Register tenant, verify email via Mailpit, and sign in to /overview', async () => {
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
			expect(verifyUrl).toContain('/verify-email?token=');

			await page.goto(verifyUrl);
			await expect(
				page.getByRole('heading', { name: 'Email verified' }),
			).toBeVisible();

			await page.getByRole('link', { name: 'Sign in to your portal' }).click();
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

			expect(tenantAccessToken.split('.')).toHaveLength(3);
			expect(bucketPrefix).toMatch(/^u[0-9a-f]{8}-$/);

			await expect(page).toHaveURL(/\/overview$/);
		});

		// -------------------------------------------------------------------------
		// 2. Create bucket `media`, enable Public Read, Multipart Upload 12.3 MiB,
		//    verify CORS ETag + odd final part (4.3 MiB) + anonymous GET 200 OK
		// -------------------------------------------------------------------------
		await test.step('2. Create bucket media, toggle Public Read, multipart-upload 12.3 MiB, and verify anonymous GET', async () => {
			await page.getByRole('link', { name: /^Buckets/ }).click();
			await expect(page).toHaveURL(/\/buckets$/);

			await page.getByRole('button', { name: 'Tạo Bucket' }).click();
			const createDialog = page.locator('dialog[open]');
			await expect(createDialog).toBeVisible();

			await createDialog.locator('#create-bucket-display-name').fill('media');
			await createDialog.getByRole('button', { name: 'Tạo Bucket' }).click();

			rustfsBucketName = `${bucketPrefix}media`;
			const bucketLink = page.getByRole('link', { name: rustfsBucketName });
			await expect(bucketLink).toBeVisible();

			const accessToggleBtn = page.getByRole('button', {
				name: `Đổi quyền truy cập ${rustfsBucketName}`,
			});
			await expect(accessToggleBtn).toContainText('Private');
			await accessToggleBtn.click();

			const publicModal = page.locator('dialog[open]');
			await publicModal
				.getByRole('button', { name: 'Xác nhận bật Public Read' })
				.click();
			await expect(accessToggleBtn).toContainText('Public Read');

			await bucketLink.click();
			await expect(page).toHaveURL(new RegExp(`/buckets/${rustfsBucketName}$`));

			const fileInput = page.getByTestId('object-upload-file-input');
			await expect(fileInput).toBeEnabled();

			const initPromise = page.waitForResponse(
				(res) =>
					res.url().includes('/objects/multipart/init') &&
					res.request().method() === 'POST',
			);
			const completePromise = page.waitForResponse(
				(res) =>
					res.url().includes('/objects/multipart/complete') &&
					res.request().method() === 'POST',
				{ timeout: 60_000 },
			);

			await fileInput.setInputFiles({
				name: oddObjectKey,
				mimeType: 'application/octet-stream',
				buffer: oddPayload,
			});

			const initRes = await initPromise;
			expect(initRes.ok()).toBe(true);
			const initBody = (await initRes.json()) as {
				uploadId: string;
				partSize: number;
				maxParts: number;
			};
			expect(initBody.maxParts).toBeGreaterThanOrEqual(2);
			const finalPartBytes =
				ODD_MULTIPART_FILE_BYTES - initBody.partSize * (initBody.maxParts - 1);
			expect(finalPartBytes).toBeGreaterThan(0);
			expect(finalPartBytes).toBeLessThan(initBody.partSize);

			const completeRes = await completePromise;
			expect(completeRes.ok()).toBe(true);
			const completeBody = (await completeRes.json()) as {
				ok: boolean;
				key: string;
				etag: string | null;
			};
			expect(completeBody.ok).toBe(true);
			expect(completeBody.key).toBe(oddObjectKey);
			expect(completeBody.etag).toBeTruthy();

			const queueWidget = page.locator(
				'aside[aria-label="Hàng đợi tải tệp lên"]',
			);
			await expect(queueWidget).toContainText('Đã hoàn tất 1/1 tệp', {
				timeout: 30_000,
			});
			await expect(queueWidget).toContainText('Multipart');
			await expect(page.getByText(oddObjectKey).first()).toBeVisible();

			// Anonymous GET directly against live RustFS Data Plane
			const anonRes = await fetch(
				`${S3_BASE_URL}/${rustfsBucketName}/${oddObjectKey}`,
			);
			expect(anonRes.status).toBe(200);
			const downloadedBuffer = Buffer.from(await anonRes.arrayBuffer());
			expect(downloadedBuffer.byteLength).toBe(ODD_MULTIPART_FILE_BYTES);
			expect(downloadedBuffer.equals(oddPayload)).toBe(true);
		});

		// -------------------------------------------------------------------------
		// 3. Mint bucket-scoped read_write Service Account key, verify modal DOM wipe,
		//    Put/Get via @aws-sdk/client-s3, and verify ListBuckets/CreateBucket denied
		// -------------------------------------------------------------------------
		await test.step('3. Mint bucket-scoped read_write key, verify one-time secret DOM wipe, and test S3 SDK isolation', async () => {
			await page.getByRole('link', { name: 'Access Keys' }).click();
			await expect(page).toHaveURL(/\/access-keys$/);

			await page.getByRole('button', { name: 'Tạo Access Key' }).click();
			const createKeyDialog = page.locator('dialog[open]');
			await expect(createKeyDialog).toBeVisible();

			await createKeyDialog.locator('#create-key-name').fill('e2e-media-rw');
			await createKeyDialog.locator('#create-key-scope').click();
			await page.getByRole('option', { name: 'Read & Write' }).click();
			await createKeyDialog.locator('#create-key-bucket').click();
			await page.getByRole('option', { name: rustfsBucketName }).click();
			await createKeyDialog.getByRole('button', { name: 'Tạo khóa' }).click();

			const secretDialog = page.locator('dialog[open]');
			await expect(
				secretDialog.getByRole('heading', {
					name: 'Lưu lại Secret Key ngay bây giờ',
				}),
			).toBeVisible();

			const secretCodes = secretDialog.locator('code');
			await expect(secretCodes).toHaveCount(2);
			mintedAccessKeyId = (await secretCodes.nth(0).innerText()).trim();
			mintedSecretAccessKey = (await secretCodes.nth(1).innerText()).trim();

			expect(mintedAccessKeyId.length).toBeGreaterThanOrEqual(8);
			expect(mintedSecretAccessKey.length).toBeGreaterThanOrEqual(16);

			await secretDialog
				.getByRole('button', { name: 'Tôi đã lưu an toàn' })
				.click();
			await expect(
				page.getByRole('heading', { name: 'Lưu lại Secret Key ngay bây giờ' }),
			).toHaveCount(0);

			// Secret Access Key must be completely wiped from DOM after closing modal
			await expect(
				page.getByText(mintedSecretAccessKey, { exact: false }),
			).toHaveCount(0);
			expect(await page.content()).not.toContain(mintedSecretAccessKey);

			const s3 = new S3Client({
				endpoint: S3_BASE_URL,
				region: 'us-east-1',
				forcePathStyle: true,
				credentials: {
					accessKeyId: mintedAccessKeyId,
					secretAccessKey: mintedSecretAccessKey,
				},
			});

			try {
				const sdkBody = 'hello-from-bucket-scoped-service-account';
				const putOut = await s3.send(
					new PutObjectCommand({
						Bucket: rustfsBucketName,
						Key: 'sdk/probe.txt',
						Body: sdkBody,
						ContentType: 'text/plain',
					}),
				);
				expect(putOut.$metadata.httpStatusCode).toBe(200);

				const getOut = await s3.send(
					new GetObjectCommand({
						Bucket: rustfsBucketName,
						Key: 'sdk/probe.txt',
					}),
				);
				expect(getOut.$metadata.httpStatusCode).toBe(200);
				expect(await getOut.Body?.transformToString()).toBe(sdkBody);

				const listedBuckets = await s3.send(new ListBucketsCommand({}));
				const visibleBucketNames = (listedBuckets.Buckets ?? []).map(
					(b) => b.Name,
				);
				expect(visibleBucketNames).toEqual([rustfsBucketName]);

				await expectS3AccessDenied(() =>
					s3.send(
						new CreateBucketCommand({ Bucket: `${bucketPrefix}unauthorized` }),
					),
				);
				await expectS3AccessDenied(() =>
					s3.send(
						new ListObjectsV2Command({ Bucket: `${bucketPrefix}other-bucket` }),
					),
				);
				await expectS3AccessDenied(() =>
					s3.send(
						new ListObjectsV2Command({ Bucket: 'u00000000-cross-tenant' }),
					),
				);
			} finally {
				s3.destroy();
			}
		});

		// -------------------------------------------------------------------------
		// 4. Login as super_admin, suspend tenant -> verify immediate 3-layer block:
		//    (a) Web API JWT -> 401
		//    (b) Minted S3 Service Account -> AccessDenied
		//    (c) Anonymous GET on formerly public `media` object -> 403
		// -------------------------------------------------------------------------
		await test.step('4. Suspend tenant as super_admin and verify immediate 3-layer enforcement', async () => {
			// Pre-check: tenant's active Web API JWT works right before suspension
			const preSuspendApiRes = await fetch(`${API_BASE_URL}/api/buckets`, {
				headers: { Authorization: `Bearer ${tenantAccessToken}` },
			});
			expect(preSuspendApiRes.status).toBe(200);

			const adminContext = await browser.newContext();
			const s3 = new S3Client({
				endpoint: S3_BASE_URL,
				region: 'us-east-1',
				forcePathStyle: true,
				credentials: {
					accessKeyId: mintedAccessKeyId,
					secretAccessKey: mintedSecretAccessKey,
				},
			});

			try {
				const adminPage = await adminContext.newPage();
				await adminPage.goto('/login');
				await adminPage.locator('#login-email').fill('admin@rustfs.local');
				await adminPage.locator('#login-password').fill(process.env.ZENO_E2E_GO === '1' ? process.env.M1_TEST_ADMIN_PASSWORD! : 'ChangeMe123!');
				await adminPage.getByRole('button', { name: 'Sign in' }).click();
				await expect(adminPage).toHaveURL(/\/overview$/);

				await adminPage.getByRole('link', { name: 'Tenants' }).click();
				await expect(adminPage).toHaveURL(/\/tenants$/);

				await adminPage.locator('#tenants-search-input').fill(tenantEmail);
				const tenantRow = adminPage.locator('tr', { hasText: tenantEmail });
				await expect(tenantRow).toBeVisible();

				await adminPage
					.getByRole('button', { name: `Khóa tài khoản ${tenantEmail}` })
					.click();
				const suspendDialog = adminPage.locator('dialog[open]');
				await expect(suspendDialog).toBeVisible();
				await suspendDialog
					.getByRole('button', { name: 'Xác nhận khóa tài khoản' })
					.click();

				await expect(
					tenantRow.getByText('suspended', { exact: true }),
				).toBeVisible();

				// (a) Layer 1: Tenant Web API access token immediately returns 401 (Redis JWT blacklist)
				const postSuspendBucketsRes = await fetch(
					`${API_BASE_URL}/api/buckets`,
					{
						headers: { Authorization: `Bearer ${tenantAccessToken}` },
					},
				);
				expect(postSuspendBucketsRes.status).toBe(401);

				const postSuspendMeRes = await fetch(`${API_BASE_URL}/api/auth/me`, {
					headers: { Authorization: `Bearer ${tenantAccessToken}` },
				});
				expect(postSuspendMeRes.status).toBe(401);

				// (b) Layer 2: Minted S3 Service Account key immediately fails with AccessDenied
				await expectS3AccessDenied(() => s3.send(new ListBucketsCommand({})));
				await expectS3AccessDenied(() =>
					s3.send(
						new GetObjectCommand({
							Bucket: rustfsBucketName,
							Key: 'sdk/probe.txt',
						}),
					),
				);
				await expectS3AccessDenied(() =>
					s3.send(
						new PutObjectCommand({
							Bucket: rustfsBucketName,
							Key: 'sdk/blocked.txt',
							Body: 'should-not-upload',
						}),
					),
				);

				// (c) Layer 3: Anonymous fetch on formerly public `media` object immediately returns 403
				const postSuspendAnonRes = await fetch(
					`${S3_BASE_URL}/${rustfsBucketName}/${oddObjectKey}`,
				);
				expect(postSuspendAnonRes.status).toBe(403);
			} finally {
				s3.destroy();
				await adminContext.close();
			}
		});
	});
});
