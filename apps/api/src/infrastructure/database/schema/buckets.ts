import { desc, isNull, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  jsonb,
  pgTable,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { users } from './users';

export const buckets = pgTable(
  'buckets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    displayName: varchar('display_name', { length: 40 }).notNull(),
    rustfsBucketName: varchar('rustfs_bucket_name', { length: 63 }).notNull(),
    quotaBytes: bigint('quota_bytes', { mode: 'number' }).notNull(),
    usedBytesCached: bigint('used_bytes_cached', { mode: 'number' }).notNull().default(0),
    objectCountCached: bigint('object_count_cached', { mode: 'number' }).notNull().default(0),
    usageSyncedAt: timestamp('usage_synced_at', { withTimezone: true }),
    isPublicRead: boolean('is_public_read').notNull().default(false),
    publicAccessBlock: boolean('public_access_block').notNull().default(true),
    autoTranscodeVideo: boolean('auto_transcode_video').notNull().default(false),
    uploadCorsOrigins: jsonb('upload_cors_origins').$type<string[]>().notNull().default([]),
    cdnCorsOrigins: jsonb('cdn_cors_origins').$type<string[]>().notNull().default(['*']),
    cdnEnabled: boolean('cdn_enabled').notNull().default(true),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check('chk_buckets_quota_pos', sql`${t.quotaBytes} > 0`),
    check('chk_buckets_used_non_neg', sql`${t.usedBytesCached} >= 0`),
    check('chk_buckets_count_non_neg', sql`${t.objectCountCached} >= 0`),
    uniqueIndex('uq_buckets_user_display_active')
      .on(t.userId, t.displayName)
      .where(isNull(t.deletedAt)),
    uniqueIndex('uq_buckets_rustfs_name_active')
      .on(t.rustfsBucketName)
      .where(isNull(t.deletedAt)),
    // Append INCLUDE (quota_bytes, used_bytes_cached) in SQL migration for Index-Only Scan
    index('idx_buckets_user_active')
      .on(t.userId, desc(t.createdAt))
      .where(isNull(t.deletedAt)),
  ],
);
