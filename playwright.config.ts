import { defineConfig, devices } from '@playwright/test';

const go = process.env.ZENO_E2E_GO === '1';
const binary = process.platform === 'win32' ? '.exe' : '';
const executable = (file: string) => process.platform === 'win32' ? file.replaceAll('/', '\\') + binary : './' + file + binary;
export default defineConfig({
	testDir: './e2e',
	fullyParallel: false,
	forbidOnly: Boolean(process.env.CI),
	retries: process.env.CI ? 1 : 0,
	workers: 1,
	timeout: 120_000,
	expect: {
		timeout: 15_000,
	},
	reporter: [['list']],
	use: {
		baseURL: 'http://localhost:3000',
		trace: go ? 'off' : 'retain-on-failure',
		screenshot: go ? 'off' : 'only-on-failure',
	},
	projects: [
		{
			name: 'chromium',
			use: { ...devices['Desktop Chrome'] },
		},
	],
	webServer: go ? [
        { command: executable('.agent/memory/work/zeno-api'), url: 'http://127.0.0.1:4000/api/health', reuseExistingServer: false },
        { command: executable('services/media/target/debug/zeno-media') + ' --mode gateway', url: 'http://127.0.0.1:18080/health', reuseExistingServer: false, env: { PORT: '18080' } },
        { command: 'pnpm --filter @rustfs-cloud/web dev', url: 'http://localhost:3000/login', reuseExistingServer: false, timeout: 120_000,
            env: { PORT: '3000', NEXT_PUBLIC_API_URL: 'http://localhost:4000', NEXT_PUBLIC_S3_ENDPOINT: 'http://127.0.0.1:19000', NEXT_PUBLIC_CDN_ENDPOINT:'http://127.0.0.1:18080' } },
    ] : [
		{
			command:
				'pnpm --filter @rustfs-cloud/api build && pnpm --filter @rustfs-cloud/api db:migrate && pnpm --filter @rustfs-cloud/api db:seed && pnpm --filter @rustfs-cloud/api start',
			url: 'http://localhost:4000/api/health',
			reuseExistingServer: !process.env.CI,
			timeout: 120_000,
			env: {
				NODE_ENV: 'development',
				PORT: '4000',
				APP_URL: 'http://localhost:3000',
				DATABASE_URL:
					process.env.DATABASE_URL ??
					'postgresql://rustfs_cloud:rustfs_cloud_dev@127.0.0.1:5432/rustfs_cloud',
				REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
				RUSTFS_INTERNAL_ENDPOINT:
					process.env.RUSTFS_INTERNAL_ENDPOINT ?? 'http://localhost:9000',
				RUSTFS_PUBLIC_ENDPOINT:
					process.env.RUSTFS_PUBLIC_ENDPOINT ?? 'http://localhost:9000',
				RUSTFS_REGION: process.env.RUSTFS_REGION ?? 'us-east-1',
				RUSTFS_ACCESS_KEY: process.env.RUSTFS_ACCESS_KEY ?? 'rustfsadmin',
				RUSTFS_SECRET_KEY: process.env.RUSTFS_SECRET_KEY ?? 'rustfsadmin',
				JWT_ACCESS_SECRET:
					process.env.JWT_ACCESS_SECRET ??
					'dev-only-jwt-access-secret-at-least-32-chars',
				SUPER_ADMIN_EMAIL:
					process.env.SUPER_ADMIN_EMAIL ?? 'admin@rustfs.local',
				SUPER_ADMIN_PASSWORD:
					process.env.SUPER_ADMIN_PASSWORD ?? 'ChangeMe123!',
				SUPER_ADMIN_NAME: process.env.SUPER_ADMIN_NAME ?? 'Super Admin',
				MAIL_PROVIDER: 'smtp',
				MAIL_FROM: 'noreply@rustfs.local',
				SMTP_HOST: '127.0.0.1',
				SMTP_PORT: '1025',
				CDN_PUBLIC_ENDPOINT:
					process.env.CDN_PUBLIC_ENDPOINT ?? 'http://localhost:8080',
				MEDIA_DERIVED_BUCKET:
					process.env.MEDIA_DERIVED_BUCKET ?? 'zeno-media-derived',
				MEDIA_SECRET_ENCRYPTION_KEY:
					process.env.MEDIA_SECRET_ENCRYPTION_KEY ??
					'dev-only-media-secret-encryption-key-32c',
				MEDIA_CDN_HMAC_SECRET:
					process.env.MEDIA_CDN_HMAC_SECRET ??
					'dev-only-media-cdn-hmac-secret-32chars',
				MEDIA_INTERNAL_WEBHOOK_SECRET:
					process.env.MEDIA_INTERNAL_WEBHOOK_SECRET ??
					'dev-only-media-internal-webhook-32c',
			},
		},
		{
			command: 'pnpm --filter @rustfs-cloud/web dev',
			url: 'http://localhost:3000/login',
			reuseExistingServer: !process.env.CI,
			timeout: 120_000,
			env: {
				PORT: '3000',
				NEXT_PUBLIC_API_URL: 'http://localhost:4000',
				NEXT_PUBLIC_S3_ENDPOINT: 'http://localhost:9000',
				NEXT_PUBLIC_CDN_ENDPOINT: 'http://localhost:8080',
			},
		},
	],
});
