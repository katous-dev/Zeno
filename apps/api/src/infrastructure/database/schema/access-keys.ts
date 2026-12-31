import { desc, sql } from 'drizzle-orm';
import { index, pgTable, timestamp, uuid, varchar } from 'drizzle-orm/pg-core';
import { buckets } from './buckets';
import { accessKeyScopeEnum, accessKeyStatusEnum } from './enums';
import { users } from './users';

export const accessKeys = pgTable(
  'access_keys',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    bucketId: uuid('bucket_id').references(() => buckets.id, { onDelete: 'set null' }),
    name: varchar('name', { length: 100 }).notNull(),
    accessKeyId: varchar('access_key_id', { length: 64 }).notNull().unique(),
    scope: accessKeyScopeEnum('scope').notNull().default('read_write'),
    status: accessKeyStatusEnum('status').notNull().default('active'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('idx_access_keys_user_created').on(t.userId, desc(t.createdAt)),
    index('idx_access_keys_expiring')
      .on(t.expiresAt)
      .where(sql`${t.status} = 'active' AND ${t.expiresAt} IS NOT NULL`),
  ],
);
