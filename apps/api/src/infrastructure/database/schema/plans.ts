import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  integer,
  pgTable,
  smallint,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';

export const plans = pgTable(
  'plans',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    code: varchar('code', { length: 32 }).notNull().unique(),
    name: varchar('name', { length: 64 }).notNull(),
    maxStorageBytes: bigint('max_storage_bytes', { mode: 'number' }).notNull(),
    maxBuckets: smallint('max_buckets').notNull(),
    maxAccessKeys: smallint('max_access_keys').notNull(),
    maxFileSizeBytes: bigint('max_file_size_bytes', { mode: 'number' }).notNull(),
    allowVideoHls: boolean('allow_video_hls').notNull().default(false),
    maxVideoTranscodeBytes: bigint('max_video_transcode_bytes', { mode: 'number' }),
    maxVideoDurationSec: integer('max_video_duration_sec'),
    isActive: boolean('is_active').notNull().default(true),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check('chk_plans_max_storage_pos', sql`${t.maxStorageBytes} > 0`),
    check('chk_plans_max_buckets_pos', sql`${t.maxBuckets} > 0`),
    check('chk_plans_max_keys_pos', sql`${t.maxAccessKeys} > 0`),
    check('chk_plans_max_file_pos', sql`${t.maxFileSizeBytes} > 0`),
    check(
      'chk_plans_max_video_transcode_pos',
      sql`${t.maxVideoTranscodeBytes} IS NULL OR ${t.maxVideoTranscodeBytes} > 0`,
    ),
    check(
      'chk_plans_max_video_duration_pos',
      sql`${t.maxVideoDurationSec} IS NULL OR ${t.maxVideoDurationSec} > 0`,
    ),
  ],
);
