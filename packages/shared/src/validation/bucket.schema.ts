import { z } from 'zod';

const BUCKET_DISPLAY_NAME_REGEX = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const IPV4_REGEX = /^\d+(\.\d+){3}$/;

export const bucketDisplayNameSchema: z.ZodEffects<z.ZodString> = z
  .string()
  .min(3, 'Bucket name must be at least 3 characters')
  .max(40, 'Bucket name must be at most 40 characters')
  .superRefine((value, ctx) => {
    if (IPV4_REGEX.test(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Bucket name must not be formatted as an IPv4 address',
      });
      return;
    }

    if (!BUCKET_DISPLAY_NAME_REGEX.test(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'Bucket name must use lowercase letters, digits, and hyphens, and start and end with an alphanumeric character',
      });
      return;
    }

    if (value.includes('--')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Bucket name must not contain consecutive hyphens (--)',
      });
    }
  });

export const createBucketSchema = z.object({
  displayName: bucketDisplayNameSchema,
  quotaBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

export type CreateBucketInput = z.infer<typeof createBucketSchema>;

export const updateBucketQuotaSchema = z.object({
  quotaBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

export type UpdateBucketQuotaInput = z.infer<typeof updateBucketQuotaSchema>;

export const updateBucketPublicAccessSchema = z.object({
  isPublicRead: z.boolean(),
});

export type UpdateBucketPublicAccessInput = z.infer<typeof updateBucketPublicAccessSchema>;

export const emptyBucketSchema = z.object({
  confirmName: z.string().trim().min(1, 'Bucket confirmation name is required'),
});

export type EmptyBucketInput = z.infer<typeof emptyBucketSchema>;
