import { z } from 'zod';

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
