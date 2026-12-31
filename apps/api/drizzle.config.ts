import { defineConfig } from 'drizzle-kit';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/infrastructure/database/schema/index.ts',
  out: './src/infrastructure/database/migrations',
  dbCredentials: {
    url:
      process.env.DATABASE_URL ??
      'postgresql://rustfs_cloud:rustfs_cloud_dev@127.0.0.1:5432/rustfs_cloud',
  },
  strict: true,
});
