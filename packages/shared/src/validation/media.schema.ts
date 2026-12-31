import { z } from 'zod';
import { S3_MAX_PARTS, objectKeySchema } from './object.schema';

export const MEDIA_PRESETS = ['thumb', 'sm', 'md', 'lg', 'orig'] as const;
export type MediaPreset = (typeof MEDIA_PRESETS)[number];
export const mediaPresetSchema = z.enum(MEDIA_PRESETS);

export const HLS_RESOLUTION_LADDER = [360, 720, 1080] as const;
export type HlsResolution = (typeof HLS_RESOLUTION_LADDER)[number];

export const MEDIA_API_KEY_SCOPES = [
	'upload',
	'sign_url',
	'read_jobs',
] as const;
export type MediaApiKeyScope = (typeof MEDIA_API_KEY_SCOPES)[number];
export const mediaApiKeyScopeSchema = z.enum(MEDIA_API_KEY_SCOPES);

export const MEDIA_API_KEY_STATUSES = ['active', 'revoked'] as const;
export type MediaApiKeyStatus = (typeof MEDIA_API_KEY_STATUSES)[number];
export const mediaApiKeyStatusSchema = z.enum(MEDIA_API_KEY_STATUSES);

export const MEDIA_ASSET_KINDS = ['image', 'video'] as const;
export type MediaAssetKind = (typeof MEDIA_ASSET_KINDS)[number];
export const mediaAssetKindSchema = z.enum(MEDIA_ASSET_KINDS);

export const MEDIA_HLS_STATUSES = [
	'none',
	'pending',
	'processing',
	'ready',
	'failed',
] as const;
export type MediaHlsStatus = (typeof MEDIA_HLS_STATUSES)[number];
export const mediaHlsStatusSchema = z.enum(MEDIA_HLS_STATUSES);

export const MEDIA_JOB_TYPES = ['video_hls'] as const;
export type MediaJobType = (typeof MEDIA_JOB_TYPES)[number];
export const mediaJobTypeSchema = z.enum(MEDIA_JOB_TYPES);

export const MEDIA_JOB_STATUSES = [
	'pending',
	'processing',
	'completed',
	'failed',
	'cancelled',
] as const;
export type MediaJobStatus = (typeof MEDIA_JOB_STATUSES)[number];
export const mediaJobStatusSchema = z.enum(MEDIA_JOB_STATUSES);

export const IMAGE_FIT_MODES = ['cover', 'contain', 'inside'] as const;
export type ImageFitMode = (typeof IMAGE_FIT_MODES)[number];

export const IMAGE_OUTPUT_FORMATS = [
	'webp',
	'avif',
	'jpeg',
	'png',
	'orig',
] as const;
export type ImageOutputFormat = (typeof IMAGE_OUTPUT_FORMATS)[number];

function parseStrictHttpOrigin(raw: string): string | null {
	const value = raw.trim();
	if (
		value.length === 0 ||
		value.includes('*') ||
		value.endsWith('/') ||
		value.includes('?') ||
		value.includes('#')
	) {
		return null;
	}

	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return null;
	}

	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
		return null;
	}

	if (parsed.username !== '' || parsed.password !== '') {
		return null;
	}

	if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
		return null;
	}

	if (parsed.hostname.length === 0 || parsed.origin === 'null') {
		return null;
	}

	return parsed.origin;
}

export const uploadCorsOriginSchema: z.ZodEffects<z.ZodString, string, string> =
	z.string().transform((raw, ctx) => {
		const origin = parseStrictHttpOrigin(raw);
		if (!origin) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message:
					'Upload CORS origin must be an exact http/https origin without wildcards, paths, query, hash, or trailing slash',
			});
			return z.NEVER;
		}
		return origin;
	});

export const cdnCorsOriginSchema: z.ZodEffects<z.ZodString, string, string> = z
	.string()
	.transform((raw, ctx) => {
		const trimmed = raw.trim();
		if (trimmed === '*') {
			return '*';
		}
		const origin = parseStrictHttpOrigin(trimmed);
		if (!origin) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				message:
					'CDN CORS origin must be "*" or a valid http/https origin without paths, query, hash, or trailing slash',
			});
			return z.NEVER;
		}
		return origin;
	});

export const updateBucketMediaSettingsSchema = z
	.object({
		autoTranscodeVideo: z.boolean().optional(),
		uploadCorsOrigins: z.array(uploadCorsOriginSchema).max(50).optional(),
		cdnCorsOrigins: z.array(cdnCorsOriginSchema).max(50).optional(),
		cdnEnabled: z.boolean().optional(),
	})
	.refine(
		(value) =>
			value.autoTranscodeVideo !== undefined ||
			value.uploadCorsOrigins !== undefined ||
			value.cdnCorsOrigins !== undefined ||
			value.cdnEnabled !== undefined,
		{
			message: 'At least one bucket media setting must be provided',
		},
	);

export type UpdateBucketMediaSettingsInput = z.infer<
	typeof updateBucketMediaSettingsSchema
>;

export const createMediaApiKeySchema = z.object({
	name: z.string().trim().min(1, 'Key name is required').max(100),
	bucketId: z.string().uuid().nullish(),
	scopes: z
		.array(mediaApiKeyScopeSchema)
		.min(1, 'At least one scope is required')
		.max(MEDIA_API_KEY_SCOPES.length)
		.refine((scopes) => new Set(scopes).size === scopes.length, {
			message: 'Duplicate scopes are not allowed',
		})
		.default(['upload', 'sign_url', 'read_jobs']),
});

export type CreateMediaApiKeyInput = z.infer<typeof createMediaApiKeySchema>;

export const webhookUrlSchema = z
	.string()
	.trim()
	.max(2048)
	.refine((value) => {
		try {
			const parsed = new URL(value);
			return (
				(parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
				parsed.username === '' &&
				parsed.password === '' &&
				parsed.hostname.length > 0
			);
		} catch {
			return false;
		}
	}, 'Webhook URL must be a valid http/https URL without credentials');

export const initMediaUploadSchema = z.object({
	bucketId: z.string().uuid(),
	key: objectKeySchema,
	declaredSize: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	contentType: z.string().trim().min(1).max(255),
	transcodeVideo: z.boolean().optional(),
	webhookUrl: webhookUrlSchema.nullish(),
});

export type InitMediaUploadInput = z.infer<typeof initMediaUploadSchema>;

export const completeMediaUploadPartSchema = z.object({
	partNumber: z.number().int().min(1).max(S3_MAX_PARTS),
	etag: z.string().trim().min(1),
});

export const completeMediaUploadSchema = z
	.object({
		key: objectKeySchema.optional(),
		uploadId: z.string().trim().min(1).optional(),
		parts: z
			.array(completeMediaUploadPartSchema)
			.min(1)
			.max(S3_MAX_PARTS)
			.optional(),
		transcodeVideo: z.boolean().optional(),
		webhookUrl: webhookUrlSchema.nullish(),
	})
	.refine(
		(value) => (value.uploadId === undefined) === (value.parts === undefined),
		{
			message:
				'Provide both uploadId and parts for multipart completion, or neither for single PUT',
		},
	);

export type CompleteMediaUploadInput = z.infer<
	typeof completeMediaUploadSchema
>;

export const triggerTranscodeSchema = z.object({
	key: objectKeySchema,
	webhookUrl: webhookUrlSchema.nullish(),
});

export type TriggerTranscodeInput = z.infer<typeof triggerTranscodeSchema>;

export const imageTransformOpsSchema = z.object({
	w: z.number().int().min(1).max(4096).optional(),
	h: z.number().int().min(1).max(4096).optional(),
	fit: z.enum(IMAGE_FIT_MODES).optional(),
	q: z.number().int().min(1).max(95).optional(),
	f: z.enum(IMAGE_OUTPUT_FORMATS).optional(),
});

export type ImageTransformOps = z.infer<typeof imageTransformOpsSchema>;

const signImageMediaUrlSchema = z
	.object({
		type: z.literal('image').optional(),
		bucketId: z.string().uuid(),
		key: objectKeySchema,
		ops: imageTransformOpsSchema.optional(),
		expiresInSec: z.number().int().min(60).max(604_800).default(3600),
	})
	.strict();

const signVideoHlsMediaUrlSchema = z
	.object({
		type: z.literal('video_hls').optional(),
		assetId: z.string().uuid(),
		expiresInSec: z.number().int().min(60).max(604_800).default(3600),
	})
	.strict();

export const signMediaUrlSchema = z.union([
	signImageMediaUrlSchema,
	signVideoHlsMediaUrlSchema,
]);

export type SignMediaUrlInput = z.infer<typeof signMediaUrlSchema>;

/**
 * Builds the canonical HMAC signing message for image/object CDN URLs:
 * `/s/<hmacSig>/<exp>/<opsB64>/<bucketName>/<key>`
 */
export function buildImageSignMessage(
	exp: number,
	opsB64: string,
	bucketName: string,
	key: string,
): string {
	return `s:${exp}:${opsB64}:${bucketName}:${key}`;
}

/**
 * Builds the canonical HMAC signing message for private video HLS CDN URLs:
 * `/vs/<hmacSig>/<exp>/<assetId>/hls/...`
 */
export function buildVideoHlsSignMessage(exp: number, assetId: string): string {
	return `vs:${exp}:${assetId}`;
}
