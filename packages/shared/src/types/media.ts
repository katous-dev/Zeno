import type {
	MediaApiKeyScope,
	MediaApiKeyStatus,
	MediaAssetKind,
	MediaHlsStatus,
	MediaJobStatus,
	MediaJobType,
} from '../validation/media.schema';

export interface MediaApiKeyDto {
	id: string;
	userId: string;
	bucketId: string | null;
	name: string;
	keyPrefix: string;
	scopes: MediaApiKeyScope[];
	status: MediaApiKeyStatus;
	lastUsedAt: string | null;
	createdAt: string;
}

export interface CreateMediaApiKeyResponseDto {
	key: MediaApiKeyDto;
	apiKey: string;
	webhookSecret: string;
}

export interface RotateMediaWebhookSecretResponseDto {
	keyId: string;
	webhookSecret: string;
}

export interface MediaHlsRenditionDto {
	height: number;
	width?: number;
	bitrateKbps?: number;
	playlistKey?: string;
}

export interface MediaAssetDto {
	id: string;
	userId: string;
	bucketId: string;
	objectKey: string;
	kind: MediaAssetKind;
	sourceSizeBytes: number;
	sourceEtag: string | null;
	mimeDetected: string | null;
	width: number | null;
	height: number | null;
	durationMs: number | null;
	derivedBucket: string | null;
	derivedPrefix: string | null;
	derivedBytes: number;
	hlsStatus: MediaHlsStatus;
	hlsRenditions: MediaHlsRenditionDto[] | null;
	webhookUrl: string | null;
	supersededAt: string | null;
	createdAt: string;
	updatedAt: string;
	deletedAt: string | null;
}

export interface MediaJobDto {
	id: string;
	assetId: string;
	userId: string;
	bucketId: string;
	jobType: MediaJobType;
	status: MediaJobStatus;
	attempts: number;
	maxAttempts: number;
	lastError: string | null;
	startedAt: string | null;
	finishedAt: string | null;
	createdAt: string;
}

export interface MediaUploadPartUrlDto {
	partNumber: number;
	url: string;
	expectedContentLength: number;
}

export interface MediaUploadSessionDto {
	uploadUrl?: string;
	uploadId?: string;
	partSize?: number;
	maxParts?: number;
	parts?: MediaUploadPartUrlDto[];
	expiresInSec: number;
}

export interface MediaUploadInitResponseDto {
	assetId: string;
	method: 'put' | 'multipart';
	uploadSession: MediaUploadSessionDto;
}

export interface MediaSignedUrlResponseDto {
	url: string;
	expiresAt: string;
	expiresInSec?: number;
}
