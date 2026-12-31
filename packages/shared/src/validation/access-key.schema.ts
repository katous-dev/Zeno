import { z } from 'zod';

export const ACCESS_KEY_SCOPES = ['read_only', 'write_only', 'read_write'] as const;
export type AccessKeyScope = (typeof ACCESS_KEY_SCOPES)[number];
export const accessKeyScopeSchema = z.enum(ACCESS_KEY_SCOPES);

export const ACCESS_KEY_STATUSES = ['active', 'revoked', 'expired'] as const;
export type AccessKeyStatus = (typeof ACCESS_KEY_STATUSES)[number];
export const accessKeyStatusSchema = z.enum(ACCESS_KEY_STATUSES);

export const createAccessKeySchema = z.object({
  name: z.string().trim().min(1).max(100),
  scope: accessKeyScopeSchema.default('read_write'),
  bucketId: z.string().uuid().nullish(),
  expiresAt: z.string().datetime({ offset: true }).nullish(),
});

export type CreateAccessKeyInput = z.infer<typeof createAccessKeySchema>;
