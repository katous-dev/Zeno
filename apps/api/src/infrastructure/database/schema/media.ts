import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { buckets } from './buckets';
import {
  mediaAssetKindEnum,
  mediaHlsStatusEnum,
  mediaJobStatusEnum,
  mediaJobTypeEnum,
  mediaKeyStatusEnum,
} from './enums';
import { users } from './users';

export const mediaApiKeys = pgTable('media_api_keys', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  bucketId: uuid('bucket_id').references(() => buckets.id, { onDelete: 'set null' }),
  name: varchar('name', { length: 100 }).notNull(),
  keyPrefix: varchar('key_prefix', { length: 24 }).notNull(),
  keyHash: varchar('key_hash', { length: 64 }).notNull().unique(),
  webhookSecretEncrypted: text('webhook_secret_encrypted').notNull(),
  scopes: jsonb('scopes').$type<string[]>().notNull(),
  status: mediaKeyStatusEnum('status').notNull().default('active'),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

export const mediaAssets = pgTable(
  'media_assets',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    bucketId: uuid('bucket_id')
      .notNull()
      .references(() => buckets.id, { onDelete: 'cascade' }),
    objectKey: varchar('object_key', { length: 1024 }).notNull(),
    kind: mediaAssetKindEnum('kind').notNull(),
    sourceSizeBytes: bigint('source_size_bytes', { mode: 'number' }).notNull(),
    sourceEtag: varchar('source_etag', { length: 128 }),
    mimeDetected: varchar('mime_detected', { length: 128 }),
    width: integer('width'),
    height: integer('height'),
    durationMs: integer('duration_ms'),
    derivedBucket: varchar('derived_bucket', { length: 63 }).notNull(),
    derivedPrefix: varchar('derived_prefix', { length: 512 }).notNull(),
    derivedBytes: bigint('derived_bytes', { mode: 'number' }).notNull().default(0),
    hlsStatus: mediaHlsStatusEnum('hls_status').notNull().default('none'),
    hlsRenditions: jsonb('hls_renditions').$type<string[]>().notNull().default([]),
    webhookUrl: text('webhook_url'),
    supersededAt: timestamp('superseded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
  },
  (t) => [
    check('chk_media_assets_source_size_pos', sql`${t.sourceSizeBytes} > 0`),
    check('chk_media_assets_derived_bytes_non_neg', sql`${t.derivedBytes} >= 0`),
    index('idx_media_assets_bucket_key_deleted').on(t.bucketId, t.objectKey, t.deletedAt),
    index('idx_media_assets_user_deleted').on(t.userId, t.deletedAt),
  ],
);

export const mediaJobs = pgTable(
  'media_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    assetId: uuid('asset_id')
      .notNull()
      .references(() => mediaAssets.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    bucketId: uuid('bucket_id')
      .notNull()
      .references(() => buckets.id, { onDelete: 'cascade' }),
    jobType: mediaJobTypeEnum('job_type').notNull().default('video_hls'),
    status: mediaJobStatusEnum('status').notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(3),
    lastError: text('last_error'),
    lockedBy: varchar('locked_by', { length: 128 }),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('idx_media_jobs_status_locked').on(t.status, t.lockedAt)],
);
