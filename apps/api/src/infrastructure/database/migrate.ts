import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { loadEnv } from '../../config/env';

export async function runMigrations(): Promise<void> {
  const env = loadEnv();
  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 5_000,
  });

  try {
    const db = drizzle(pool);
    const localMigrations = resolve(__dirname, './migrations');
    const fallbackSrcMigrations = resolve(
      __dirname,
      '../../../src/infrastructure/database/migrations',
    );
    const migrationsFolder = existsSync(localMigrations)
      ? localMigrations
      : fallbackSrcMigrations;
    await migrate(db, { migrationsFolder });
  } finally {
    await pool.end();
  }
}

if (typeof require !== 'undefined' && require.main === module) {
  runMigrations()
    .then(() => {
      process.stdout.write('Database migrations applied successfully.\n');
    })
    .catch((err: unknown) => {
      process.stderr.write(`Migration failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
