import type {
  BucketDto,
  CreateMediaApiKeyResponseDto,
  ImageTransformOps,
  MediaApiKeyDto,
  MediaApiKeyScope,
  MediaAssetDto,
  MediaSignedUrlResponseDto,
  RotateMediaWebhookSecretResponseDto,
  TriggerTranscodeInput,
  UpdateBucketMediaSettingsInput,
} from '@rustfs-cloud/shared';
import { apiFetch } from './api-client';

export interface CompletePutObjectInput {
  key: string;
  transcodeVideo?: boolean;
  webhookUrl?: string | null;
}

export interface CompletePutObjectResponseDto {
  ok: true;
  key: string;
  sizeBytes: number;
  etag: string | null;
  assetId: string | null;
  jobId: string | null;
}

export interface TriggerObjectTranscodeResponseDto {
  ok: true;
  assetId: string;
  jobId: string | null;
}

export interface CreateMediaApiKeyRequest {
  name: string;
  bucketId?: string | null;
  scopes?: MediaApiKeyScope[];
}

export type SignMediaUrlRequest =
  | {
      type?: 'image';
      bucketId: string;
      key: string;
      ops?: ImageTransformOps;
      expiresInSec?: number;
    }
  | {
      type?: 'video_hls';
      assetId: string;
      expiresInSec?: number;
    };

export function updateBucketMediaSettings(
  bucketId: string,
  input: UpdateBucketMediaSettingsInput,
): Promise<BucketDto> {
  return apiFetch<BucketDto>(`/api/buckets/${bucketId}/media-settings`, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function completePutObject(
  bucketId: string,
  input: CompletePutObjectInput,
  options?: { signal?: AbortSignal },
): Promise<CompletePutObjectResponseDto> {
  return apiFetch<CompletePutObjectResponseDto>(`/api/buckets/${bucketId}/objects/complete-put`, {
    method: 'POST',
    body: JSON.stringify(input),
    signal: options?.signal,
  });
}

export function triggerObjectTranscode(
  bucketId: string,
  input: TriggerTranscodeInput,
): Promise<TriggerObjectTranscodeResponseDto> {
  return apiFetch<TriggerObjectTranscodeResponseDto>(`/api/buckets/${bucketId}/objects/transcode`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function listMediaKeys(): Promise<MediaApiKeyDto[]> {
  return apiFetch<MediaApiKeyDto[]>('/api/media/keys');
}

export function createMediaKey(
  input: CreateMediaApiKeyRequest,
): Promise<CreateMediaApiKeyResponseDto> {
  return apiFetch<CreateMediaApiKeyResponseDto>('/api/media/keys', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function rotateMediaWebhookSecret(
  keyId: string,
): Promise<RotateMediaWebhookSecretResponseDto> {
  return apiFetch<RotateMediaWebhookSecretResponseDto>(
    `/api/media/keys/${keyId}/rotate-webhook-secret`,
    {
      method: 'POST',
    },
  );
}

export function revokeMediaKey(keyId: string): Promise<{ ok: true }> {
  return apiFetch<{ ok: true }>(`/api/media/keys/${keyId}`, {
    method: 'DELETE',
  });
}

export function listMediaAssets(bucketId?: string): Promise<MediaAssetDto[]> {
  const normalized = bucketId?.trim();
  const query = normalized ? `?bucketId=${encodeURIComponent(normalized)}` : '';
  return apiFetch<MediaAssetDto[]>(`/api/media/assets${query}`);
}

export function signMediaUrl(input: SignMediaUrlRequest): Promise<MediaSignedUrlResponseDto> {
  return apiFetch<MediaSignedUrlResponseDto>('/api/media/urls/sign', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}
