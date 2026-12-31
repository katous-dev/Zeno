import { desc, sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { userRoleEnum, userStatusEnum } from './enums';
import { plans } from './plans';

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    email: varchar('email', { length: 255 }).notNull().unique(),
    passwordHash: text('password_hash').notNull(),
    fullName: varchar('full_name', { length: 120 }).notNull(),
    role: userRoleEnum('role').notNull().default('user'),
    status: userStatusEnum('status').notNull().default('pending'),
    planId: uuid('plan_id')
      .notNull()
      .references(() => plans.id, { onDelete: 'restrict' }),
    customStorageBytes: bigint('custom_storage_bytes', { mode: 'number' }),
    isOverQuota: boolean('is_over_quota').notNull().default(false),
    rustfsIamUser: varchar('rustfs_iam_user', { length: 64 }).notNull().unique(),
    bucketPrefix: varchar('bucket_prefix', { length: 10 }).notNull().unique(),
    iamProvisionedAt: timestamp('iam_provisioned_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (t) => [
    check('chk_users_email_lower', sql`${t.email} = lower(${t.email})`),
    check(
      'chk_users_custom_storage_pos',
      sql`${t.customStorageBytes} IS NULL OR ${t.customStorageBytes} > 0`,
    ),
    index('idx_users_status_created').on(t.status, desc(t.createdAt)),
    index('idx_users_plan_id').on(t.planId),
  ],
);
