import { z } from 'zod';

const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;

export const updateTenantQuotaSchema = z
  .object({
    planId: z.string().uuid().optional(),
    customStorageBytes: z.number().int().positive().nullable().optional(),
    autoRebalance: z.boolean().optional(),
  })
  .refine((value) => value.planId !== undefined || value.customStorageBytes !== undefined, {
    message: 'At least one of planId or customStorageBytes must be provided',
  });

export type UpdateTenantQuotaInput = z.infer<typeof updateTenantQuotaSchema>;

export const auditCursorSchema = z
  .string()
  .regex(/^[1-9]\d*$/, 'Cursor must be a positive decimal integer')
  .refine((value) => {
    try {
      const parsed = BigInt(value);
      return parsed >= 1n && parsed <= MAX_PG_BIGINT;
    } catch {
      return false;
    }
  }, 'Cursor exceeds maximum 64-bit integer');

export const listAuditLogsQuerySchema = z.object({
  cursor: auditCursorSchema.optional(),
  limit: z
    .union([z.number(), z.string().regex(/^\d+$/, 'Limit must be an integer')])
    .pipe(z.coerce.number().int().min(1).max(100))
    .default(50),
  action: z.string().trim().min(1).max(64).optional(),
  targetUserId: z.string().uuid().optional(),
});

export type ListAuditLogsQuery = z.infer<typeof listAuditLogsQuerySchema>;
export type ListAuditLogsQueryInput = z.input<typeof listAuditLogsQuerySchema>;

export const listTenantsQuerySchema = z.object({
  cursor: z
    .string()
    .trim()
    .max(256)
    .optional()
    .transform((val) => (val && val.length > 0 ? val : undefined)),
  limit: z
    .union([z.number(), z.string().regex(/^\d+$/, 'Limit must be an integer')])
    .pipe(z.coerce.number().int().min(1).max(100))
    .default(50),
  search: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((val) => (val && val.length > 0 ? val : undefined)),
});

export type ListTenantsQuery = z.infer<typeof listTenantsQuerySchema>;
export type ListTenantsQueryInput = z.input<typeof listTenantsQuerySchema>;
