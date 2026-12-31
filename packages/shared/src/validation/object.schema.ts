import { z } from 'zod';

export const S3_MIN_PART_SIZE_BYTES = 5 * 1024 * 1024; // 5,242,880 bytes (5 MiB)
export const S3_MAX_PARTS = 10_000;
export const S3_MAX_KEY_BYTES = 1024;

function utf8ByteLength(value: string): number {
	let bytes = 0;
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x7f) {
			bytes += 1;
		} else if (code <= 0x7ff) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
			const next = value.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				i += 1;
			} else {
				bytes += 3;
			}
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

function hasControlCharacters(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if ((code >= 0x00 && code <= 0x1f) || code === 0x7f) {
			return true;
		}
	}
	return false;
}

function validateSafeS3Path(
	value: string,
	ctx: z.RefinementCtx,
	label: string,
): boolean {
	const byteLength = utf8ByteLength(value);
	if (byteLength < 1 || byteLength > S3_MAX_KEY_BYTES) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: `${label} must be between 1 and ${S3_MAX_KEY_BYTES} UTF-8 bytes`,
		});
		return false;
	}

	if (value.startsWith('/')) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: `${label} must not start with "/"`,
		});
		return false;
	}

	if (value.includes('//')) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: `${label} must not contain consecutive slashes ("//")`,
		});
		return false;
	}

	if (value === '..' || value.includes('../') || value.endsWith('/..')) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: `${label} must not contain path traversal segments ("..")`,
		});
		return false;
	}

	if (hasControlCharacters(value)) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			message: `${label} must not contain ASCII control characters`,
		});
		return false;
	}

	return true;
}

export const objectKeySchema: z.ZodEffects<z.ZodString> = z
	.string()
	.superRefine((value, ctx) => {
		validateSafeS3Path(value, ctx, 'Object key');
	});

export const folderPrefixSchema: z.ZodEffects<z.ZodString> = z
	.string()
	.transform((raw, ctx) => {
		const trimmed = raw.trim();
		if (trimmed.length === 0) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'Folder prefix must not be empty',
			});
			return z.NEVER;
		}

		if (trimmed.startsWith('/')) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message: 'Folder prefix must not start with "/"',
			});
			return z.NEVER;
		}

		const normalized = trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
		if (!validateSafeS3Path(normalized, ctx, 'Folder prefix')) {
			return z.NEVER;
		}

		return normalized;
	});

export const initMultipartSchema = z.object({
	key: objectKeySchema,
	contentType: z.string().trim().min(1).max(255),
	declaredSize: z
		.number()
		.int()
		.min(
			S3_MIN_PART_SIZE_BYTES,
			`Multipart upload requires at least 5 MiB (${S3_MIN_PART_SIZE_BYTES} bytes)`,
		),
});

export type InitMultipartInput = z.infer<typeof initMultipartSchema>;

export const signPartSchema = z.object({
	uploadId: z.string().trim().min(1),
	partNumber: z.number().int().min(1).max(S3_MAX_PARTS),
});

export type SignPartInput = z.infer<typeof signPartSchema>;

export const completeMultipartSchema = z.object({
	uploadId: z.string().trim().min(1),
	parts: z
		.array(
			z.object({
				partNumber: z.number().int().min(1).max(S3_MAX_PARTS),
				etag: z.string().trim().min(1),
			}),
		)
		.min(1)
		.max(S3_MAX_PARTS),
});

export type CompleteMultipartInput = z.infer<typeof completeMultipartSchema>;

export const abortMultipartSchema = z.object({
	uploadId: z.string().trim().min(1),
});

export type AbortMultipartInput = z.infer<typeof abortMultipartSchema>;

export const presignPutSchema = z.object({
	key: objectKeySchema,
	contentType: z.string().trim().min(1).max(255),
	sizeBytes: z.number().int().positive(),
});

export type PresignPutInput = z.infer<typeof presignPutSchema>;

export const presignGetSchema = z.object({
	key: objectKeySchema,
	download: z.boolean().optional(),
	expiresInSec: z.number().int().min(60).max(604_800).optional(),
});

export type PresignGetInput = z.infer<typeof presignGetSchema>;

export const createFolderSchema = z.object({
	prefix: folderPrefixSchema,
});

export type CreateFolderInput = z.infer<typeof createFolderSchema>;

export const deleteObjectsSchema = z
	.object({
		keys: z.array(objectKeySchema).min(1).max(1000).optional(),
		folderPrefix: folderPrefixSchema.optional(),
	})
	.refine(
		(value) => Boolean(value.keys?.length) !== Boolean(value.folderPrefix),
		{
			message: 'Provide either keys or folderPrefix, not both',
		},
	);

export type DeleteObjectsInput = z.infer<typeof deleteObjectsSchema>;

export const listObjectsQuerySchema = z.object({
	prefix: z
		.string()
		.optional()
		.transform((val) => (val === undefined || val === '' ? undefined : val))
		.pipe(objectKeySchema.optional()),
	cursor: z
		.string()
		.optional()
		.transform((val) => (val === undefined || val === '' ? undefined : val))
		.pipe(z.string().min(1).optional()),
	limit: z
		.union([
			z.number(),
			z.literal('').transform(() => undefined),
			z.string().regex(/^\d+$/, 'Limit must be an integer'),
		])
		.optional()
		.transform((val) => (val === undefined ? 100 : Number(val)))
		.pipe(z.number().int().min(1).max(1000)),
});

export type ListObjectsQuery = z.infer<typeof listObjectsQuerySchema>;
export type ListObjectsQueryInput = z.input<typeof listObjectsQuerySchema>;
