import { pgEnum } from 'drizzle-orm/pg-core';

export const userRoleEnum = pgEnum('user_role', ['user', 'super_admin']);
export const userStatusEnum = pgEnum('user_status', ['pending', 'active', 'suspended']);
export const accessKeyScopeEnum = pgEnum('access_key_scope', [
  'read_only',
  'write_only',
  'read_write',
]);
export const accessKeyStatusEnum = pgEnum('access_key_status', [
  'active',
  'revoked',
  'expired',
]);
export const authTokenTypeEnum = pgEnum('auth_token_type', [
  'verify_email',
  'reset_password',
]);
