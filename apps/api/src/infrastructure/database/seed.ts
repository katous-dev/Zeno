import { randomBytes } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import { loadEnv } from '../../config/env';
import * as schema from './schema';
import { plans, users } from './schema';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export async function runSeed(): Promise<void> {
  const env = loadEnv();
  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: 2,
    connectionTimeoutMillis: 5_000,
  });

  try {
    const db = drizzle(pool, { schema });

    await db
      .insert(plans)
      .values({
        code: 'free',
        name: 'Free',
        maxStorageBytes: 5 * GIB,
        maxBuckets: 3,
        maxAccessKeys: 2,
        maxFileSizeBytes: 100 * MIB,
        allowVideoHls: false,
        maxVideoTranscodeBytes: null,
        maxVideoDurationSec: null,
        isActive: true,
      })
      .onConflictDoUpdate({
        target: plans.code,
        set: {
          name: 'Free',
          maxStorageBytes: 5 * GIB,
          maxBuckets: 3,
          maxAccessKeys: 2,
          maxFileSizeBytes: 100 * MIB,
          allowVideoHls: false,
          maxVideoTranscodeBytes: null,
          maxVideoDurationSec: null,
          isActive: true,
          updatedAt: new Date(),
        },
      });

    const [proPlan] = await db
      .insert(plans)
      .values({
        code: 'pro',
        name: 'Pro',
        maxStorageBytes: 100 * GIB,
        maxBuckets: 20,
        maxAccessKeys: 10,
        maxFileSizeBytes: 5 * GIB,
        allowVideoHls: true,
        maxVideoTranscodeBytes: GIB,
        maxVideoDurationSec: 1800,
        isActive: true,
      })
      .onConflictDoUpdate({
        target: plans.code,
        set: {
          name: 'Pro',
          maxStorageBytes: 100 * GIB,
          maxBuckets: 20,
          maxAccessKeys: 10,
          maxFileSizeBytes: 5 * GIB,
          allowVideoHls: true,
          maxVideoTranscodeBytes: GIB,
          maxVideoDurationSec: 1800,
          isActive: true,
          updatedAt: new Date(),
        },
      })
      .returning();

    if (!proPlan) {
      throw new Error('Failed to upsert pro plan');
    }

    const passwordHash = await hash(env.SUPER_ADMIN_PASSWORD);
    const hexId = randomBytes(4).toString('hex');

    await db
      .insert(users)
      .values({
        email: env.SUPER_ADMIN_EMAIL.trim().toLowerCase(),
        passwordHash,
        fullName: env.SUPER_ADMIN_NAME,
        role: 'super_admin',
        status: 'active',
        planId: proPlan.id,
        rustfsIamUser: `u_${hexId}`,
        bucketPrefix: `u${hexId}-`,
      })
      .onConflictDoUpdate({
        target: users.email,
        set: {
          passwordHash,
          fullName: env.SUPER_ADMIN_NAME,
          role: 'super_admin',
          status: 'active',
          planId: proPlan.id,
          updatedAt: new Date(),
        },
      });
  } finally {
    await pool.end();
  }
}

if (typeof require !== 'undefined' && require.main === module) {
  runSeed()
    .then(() => {
      process.stdout.write('Seed completed: plans (free, pro) and super_admin upserted.\n');
    })
    .catch((err: unknown) => {
      process.stderr.write(`Seed failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}
