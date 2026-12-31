import type {
  BucketDto,
  CreateMediaApiKeyResponseDto,
  MediaApiKeyDto,
  MediaAssetDto,
  MediaSignedUrlResponseDto,
  PaginatedResponse,
  RotateMediaWebhookSecretResponseDto,
  StorageOverviewDto,
} from '@rustfs-cloud/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE_URL, clearAccessToken, setAccessToken } from '@/lib/api-client';
import { AuthProvider } from '@/lib/auth-context';
import {
  completePutObject,
  createMediaKey,
  listMediaAssets,
  listMediaKeys,
  revokeMediaKey,
  rotateMediaWebhookSecret,
  signMediaUrl,
  triggerObjectTranscode,
  updateBucketMediaSettings,
} from '@/lib/media-api';
import { UiProvider } from '@/lib/ui-context';
import { BucketMediaSettingsDialog } from '../bucket-media-settings-dialog';
import { BucketsScreen } from '../buckets-screen';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
  }),
  usePathname: () => '/buckets',
  useSearchParams: () => new URLSearchParams(),
}));

const GIB = 1024 * 1024 * 1024;

const SAMPLE_BUCKET: BucketDto = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: 'user-1',
  displayName: 'media-bucket',
  rustfsBucketName: 'u1a2b3c4-media-bucket',
  quotaBytes: 10 * GIB,
  usedBytesCached: 1 * GIB,
  objectCountCached: 12,
  usageSyncedAt: '2026-11-29T00:00:00.000Z',
  isPublicRead: false,
  publicAccessBlock: true,
  autoTranscodeVideo: false,
  uploadCorsOrigins: [],
  cdnCorsOrigins: ['*'],
  cdnEnabled: true,
  createdAt: '2026-11-20T08:00:00.000Z',
  updatedAt: '2026-11-29T00:00:00.000Z',
};

const SAMPLE_OVERVIEW: StorageOverviewDto = {
  totalUsedBytes: 1 * GIB,
  totalAllocatedQuotaBytes: 10 * GIB,
  totalObjectCount: 12,
  effectiveStorageLimitBytes: 25 * GIB,
  maxBuckets: 20,
  activeBucketCount: 1,
  maxAccessKeys: 10,
  activeAccessKeyCount: 1,
  maxFileSizeBytes: 5 * GIB,
  planCode: 'pro',
  planName: 'Pro',
  isOverQuota: false,
  s3Endpoint: 'https://s3.rustfs.example.com',
  s3Region: 'us-east-1',
  cdnEndpoint: 'https://cdn.rustfs.example.com',
  bucketPrefix: 'u1a2b3c4-',
  lastSyncedAt: '2026-11-29T00:00:00.000Z',
};

const SAMPLE_ME = {
  id: 'user-1',
  email: 'tenant@example.com',
  fullName: 'Tenant One',
  role: 'user',
  status: 'active',
  bucketPrefix: 'u1a2b3c4-',
  planId: 'plan-pro',
  customStorageBytes: null,
  isOverQuota: false,
  createdAt: '2026-11-01T00:00:00.000Z',
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createQueryWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  function QueryOnlyWrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  function FullAppWrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <UiProvider>
          <AuthProvider>{children}</AuthProvider>
        </UiProvider>
      </QueryClientProvider>
    );
  }

  return { QueryOnlyWrapper, FullAppWrapper, queryClient };
}

describe('Phase 3 Task 1: BucketMediaSettingsDialog & Media API Client', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    setAccessToken('valid-test-jwt', false);
  });

  afterEach(() => {
    cleanup();
    clearAccessToken(false);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('shows inline validation error when * or malformed URL is entered in uploadCorsOrigins and blocks submission', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, SAMPLE_BUCKET));
    globalThis.fetch = fetchSpy as typeof fetch;

    const { QueryOnlyWrapper } = createQueryWrapper();

    render(
      <QueryOnlyWrapper>
        <BucketMediaSettingsDialog open={true} onClose={vi.fn()} bucket={SAMPLE_BUCKET} />
      </QueryOnlyWrapper>,
    );

    const uploadCorsInput = screen.getByLabelText(/Upload CORS Origins/i) as HTMLTextAreaElement;
    const saveButton = screen.getByRole('button', { name: /Lưu cài đặt/i }) as HTMLButtonElement;

    expect(saveButton.disabled).toBe(false);

    // Wildcard '*' must be rejected inline for Upload CORS
    fireEvent.change(uploadCorsInput, { target: { value: '*' } });
    expect(uploadCorsInput.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toMatch(/không cho phép wildcard "\*"/i);
    expect(saveButton.disabled).toBe(true);

    // Malformed origin (path or non-http URL) must also be rejected
    fireEvent.change(uploadCorsInput, { target: { value: 'https://app.example.com/upload' } });
    expect(uploadCorsInput.getAttribute('aria-invalid')).toBe('true');
    expect(saveButton.disabled).toBe(true);

    // Submitting form directly while invalid does not call fetch
    fireEvent.submit(uploadCorsInput.closest('form') as HTMLFormElement);
    expect(fetchSpy).not.toHaveBeenCalled();

    // CDN CORS allows '*' but rejects malformed URLs
    fireEvent.change(uploadCorsInput, { target: { value: 'https://app.example.com' } });
    const cdnCorsInput = screen.getByLabelText(/CDN CORS Origins/i) as HTMLTextAreaElement;
    fireEvent.change(cdnCorsInput, { target: { value: 'not-a-valid-origin' } });
    expect(cdnCorsInput.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toMatch(/not-a-valid-origin/i);
    expect(saveButton.disabled).toBe(true);
  });

  it('submits valid settings via PATCH /api/buckets/:id/media-settings and invalidates bucket queries', async () => {
    let patchedUrl = '';
    let patchedMethod = '';
    let patchedBody: unknown = null;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      patchedUrl = String(input);
      patchedMethod = init?.method ?? 'GET';
      patchedBody = init?.body ? JSON.parse(String(init.body)) : null;
      return jsonResponse(200, {
        ...SAMPLE_BUCKET,
        autoTranscodeVideo: true,
        uploadCorsOrigins: ['https://app.example.com'],
        cdnCorsOrigins: ['*'],
        cdnEnabled: true,
      });
    }) as typeof fetch;

    const onClose = vi.fn();
    const { QueryOnlyWrapper, queryClient } = createQueryWrapper();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    render(
      <QueryOnlyWrapper>
        <BucketMediaSettingsDialog open={true} onClose={onClose} bucket={SAMPLE_BUCKET} />
      </QueryOnlyWrapper>,
    );

    const autoTranscodeSwitch = screen.getByRole('switch', {
      name: /Auto-transcode Video/i,
    });
    expect(autoTranscodeSwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(autoTranscodeSwitch);
    expect(autoTranscodeSwitch.getAttribute('aria-checked')).toBe('true');

    const uploadCorsInput = screen.getByLabelText(/Upload CORS Origins/i);
    fireEvent.change(uploadCorsInput, { target: { value: 'https://app.example.com' } });

    const cdnCorsInput = screen.getByLabelText(/CDN CORS Origins/i);
    fireEvent.change(cdnCorsInput, { target: { value: '*' } });

    const saveButton = screen.getByRole('button', { name: /Lưu cài đặt/i }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(saveButton);
    });

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    expect(patchedUrl).toBe(`${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET.id}/media-settings`);
    expect(patchedMethod).toBe('PATCH');
    expect(patchedBody).toEqual({
      autoTranscodeVideo: true,
      cdnEnabled: true,
      uploadCorsOrigins: ['https://app.example.com'],
      cdnCorsOrigins: ['*'],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['/api/buckets'] });
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['/api/buckets/overview'] });
  });

  it('opens BucketMediaSettingsDialog from the "Media & CORS" button in BucketsScreen', async () => {
    let patchedBody: unknown = null;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets` && (!init?.method || init.method === 'GET')) {
        return jsonResponse(200, {
          data: [SAMPLE_BUCKET],
          nextCursor: null,
        } satisfies PaginatedResponse<BucketDto>);
      }
      if (
        url === `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET.id}/media-settings` &&
        init?.method === 'PATCH'
      ) {
        patchedBody = JSON.parse(String(init.body));
        return jsonResponse(200, {
          ...SAMPLE_BUCKET,
          autoTranscodeVideo: true,
          uploadCorsOrigins: ['https://studio.example.com'],
        });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createQueryWrapper();
    render(
      <FullAppWrapper>
        <BucketsScreen />
      </FullAppWrapper>,
    );

    const mediaCorsButton = await screen.findByRole('button', {
      name: new RegExp(`Media & CORS.*${SAMPLE_BUCKET.rustfsBucketName}`, 'i'),
    });
    fireEvent.click(mediaCorsButton);

    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(SAMPLE_BUCKET.rustfsBucketName);

    const autoTranscodeSwitch = screen.getByRole('switch', { name: /Auto-transcode Video/i });
    fireEvent.click(autoTranscodeSwitch);

    const uploadCorsInput = screen.getByLabelText(/Upload CORS Origins/i);
    fireEvent.change(uploadCorsInput, {
      target: { value: 'https://studio.example.com\nhttps://studio.example.com' },
    });

    const saveButton = screen.getByRole('button', { name: /Lưu cài đặt/i });
    await act(async () => {
      fireEvent.click(saveButton);
    });

    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(patchedBody).toEqual({
      autoTranscodeVideo: true,
      cdnEnabled: true,
      uploadCorsOrigins: ['https://studio.example.com'],
      cdnCorsOrigins: ['*'],
    });
  });

  it('exposes typed media API client helpers matching all backend media endpoints', async () => {
    const calls: Array<{ url: string; method: string; body: unknown }> = [];

    const mockKey: MediaApiKeyDto = {
      id: 'key-1',
      userId: 'user-1',
      bucketId: SAMPLE_BUCKET.id,
      name: 'Production SDK',
      keyPrefix: 'mk_live_1234',
      scopes: ['upload', 'sign_url', 'read_jobs'],
      status: 'active',
      lastUsedAt: null,
      createdAt: '2026-11-29T00:00:00.000Z',
    };

    const mockAsset: MediaAssetDto = {
      id: 'asset-1',
      userId: 'user-1',
      bucketId: SAMPLE_BUCKET.id,
      objectKey: 'videos/demo.mp4',
      kind: 'video',
      sourceSizeBytes: 1024,
      sourceEtag: '"etag"',
      mimeDetected: 'video/mp4',
      width: 1920,
      height: 1080,
      durationMs: 5000,
      derivedBucket: 'derived',
      derivedPrefix: 'u1/bucket/asset-1',
      derivedBytes: 512,
      hlsStatus: 'ready',
      hlsRenditions: [{ height: 720, width: 1280, bitrateKbps: 2500, playlistKey: '720p.m3u8' }],
      webhookUrl: null,
      supersededAt: null,
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:00:00.000Z',
      deletedAt: null,
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, method, body });

      if (url.endsWith('/media-settings')) {
        return jsonResponse(200, SAMPLE_BUCKET);
      }
      if (url.endsWith('/complete-put')) {
        return jsonResponse(200, {
          ok: true,
          key: 'videos/demo.mp4',
          sizeBytes: 1024,
          etag: '"etag"',
          assetId: 'asset-1',
          jobId: 'job-1',
        });
      }
      if (url.endsWith('/transcode')) {
        return jsonResponse(200, { ok: true, assetId: 'asset-1', jobId: 'job-1' });
      }
      if (url === `${API_BASE_URL}/api/media/keys` && method === 'GET') {
        return jsonResponse(200, [mockKey]);
      }
      if (url === `${API_BASE_URL}/api/media/keys` && method === 'POST') {
        return jsonResponse(201, {
          key: mockKey,
          apiKey: 'mk_live_secret',
          webhookSecret: 'whsec_secret',
        } satisfies CreateMediaApiKeyResponseDto);
      }
      if (url === `${API_BASE_URL}/api/media/keys/key-1/rotate-webhook-secret`) {
        return jsonResponse(200, {
          keyId: 'key-1',
          webhookSecret: 'whsec_rotated',
        } satisfies RotateMediaWebhookSecretResponseDto);
      }
      if (url === `${API_BASE_URL}/api/media/keys/key-1` && method === 'DELETE') {
        return jsonResponse(200, { ok: true });
      }
      if (url.startsWith(`${API_BASE_URL}/api/media/assets`)) {
        return jsonResponse(200, [mockAsset]);
      }
      if (url === `${API_BASE_URL}/api/media/urls/sign`) {
        return jsonResponse(200, {
          url: 'https://cdn.rustfs.example.com/s/sig/exp/ops/b/k',
          expiresAt: '2026-11-29T01:00:00.000Z',
          expiresInSec: 3600,
        } satisfies MediaSignedUrlResponseDto);
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    await updateBucketMediaSettings(SAMPLE_BUCKET.id, { autoTranscodeVideo: true });
    await completePutObject(SAMPLE_BUCKET.id, { key: 'videos/demo.mp4' });
    await triggerObjectTranscode(SAMPLE_BUCKET.id, { key: 'videos/demo.mp4' });
    await listMediaKeys();
    await createMediaKey({ name: 'Production SDK', bucketId: SAMPLE_BUCKET.id });
    await rotateMediaWebhookSecret('key-1');
    await revokeMediaKey('key-1');
    await listMediaAssets(SAMPLE_BUCKET.id);
    await signMediaUrl({
      type: 'image',
      bucketId: SAMPLE_BUCKET.id,
      key: 'images/hero.png',
      ops: { w: 400, f: 'webp' },
    });

    expect(calls).toEqual([
      {
        url: `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET.id}/media-settings`,
        method: 'PATCH',
        body: { autoTranscodeVideo: true },
      },
      {
        url: `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET.id}/objects/complete-put`,
        method: 'POST',
        body: { key: 'videos/demo.mp4' },
      },
      {
        url: `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET.id}/objects/transcode`,
        method: 'POST',
        body: { key: 'videos/demo.mp4' },
      },
      {
        url: `${API_BASE_URL}/api/media/keys`,
        method: 'GET',
        body: null,
      },
      {
        url: `${API_BASE_URL}/api/media/keys`,
        method: 'POST',
        body: { name: 'Production SDK', bucketId: SAMPLE_BUCKET.id },
      },
      {
        url: `${API_BASE_URL}/api/media/keys/key-1/rotate-webhook-secret`,
        method: 'POST',
        body: null,
      },
      {
        url: `${API_BASE_URL}/api/media/keys/key-1`,
        method: 'DELETE',
        body: null,
      },
      {
        url: `${API_BASE_URL}/api/media/assets?bucketId=${encodeURIComponent(SAMPLE_BUCKET.id)}`,
        method: 'GET',
        body: null,
      },
      {
        url: `${API_BASE_URL}/api/media/urls/sign`,
        method: 'POST',
        body: {
          type: 'image',
          bucketId: SAMPLE_BUCKET.id,
          key: 'images/hero.png',
          ops: { w: 400, f: 'webp' },
        },
      },
    ]);
  });
});
