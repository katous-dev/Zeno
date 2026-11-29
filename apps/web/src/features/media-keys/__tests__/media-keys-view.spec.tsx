import type {
  BucketDto,
  CreateMediaApiKeyResponseDto,
  MediaApiKeyDto,
  PaginatedResponse,
  RotateMediaWebhookSecretResponseDto,
  StorageOverviewDto,
} from '@rustfs-cloud/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PortalLayout from '@/app/(portal)/layout';
import MediaKeysPage from '@/app/(portal)/media-keys/page';
import { API_BASE_URL, clearAccessToken, setAccessToken } from '@/lib/api-client';
import { AuthProvider } from '@/lib/auth-context';
import { UiProvider, useGlobalSearch } from '@/lib/ui-context';

const replaceMock = vi.fn();
const pushMock = vi.fn();
const prefetchMock = vi.fn();
let mockPathname = '/media-keys';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: pushMock,
    replace: replaceMock,
    prefetch: prefetchMock,
  }),
  usePathname: () => mockPathname,
  useSearchParams: () => new URLSearchParams(),
}));

const GIB = 1024 * 1024 * 1024;

const SAMPLE_BUCKET: BucketDto = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: 'aaaa1111-1111-4111-8111-111111111111',
  displayName: 'media-prod',
  rustfsBucketName: 'u1a2b3c4-media-prod',
  quotaBytes: 10 * GIB,
  usedBytesCached: 2 * GIB,
  objectCountCached: 24,
  usageSyncedAt: '2026-11-29T00:00:00.000Z',
  isPublicRead: true,
  publicAccessBlock: false,
  autoTranscodeVideo: true,
  uploadCorsOrigins: ['https://app.example.com'],
  cdnCorsOrigins: ['*'],
  cdnEnabled: true,
  createdAt: '2026-11-20T08:00:00.000Z',
  updatedAt: '2026-11-29T00:00:00.000Z',
};

const SAMPLE_KEY_ACTIVE: MediaApiKeyDto = {
  id: 'mk-11111111-1111-4111-8111-111111111111',
  userId: 'aaaa1111-1111-4111-8111-111111111111',
  bucketId: SAMPLE_BUCKET.id,
  name: 'Mobile Video Uploader',
  keyPrefix: 'zeno_mk_abc123',
  scopes: ['upload', 'sign_url', 'read_jobs'],
  status: 'active',
  lastUsedAt: '2026-11-29T10:30:00.000Z',
  createdAt: '2026-11-25T08:00:00.000Z',
};

const SAMPLE_KEY_REVOKED: MediaApiKeyDto = {
  id: 'mk-22222222-2222-4222-8222-222222222222',
  userId: 'aaaa1111-1111-4111-8111-111111111111',
  bucketId: null,
  name: 'Old CMS Signing Key',
  keyPrefix: 'zeno_mk_old999',
  scopes: ['sign_url'],
  status: 'revoked',
  lastUsedAt: null,
  createdAt: '2026-11-20T08:00:00.000Z',
};

const SAMPLE_OVERVIEW: StorageOverviewDto = {
  totalUsedBytes: 2 * GIB,
  totalDerivedBytes: 256 * 1024 * 1024,
  totalAllocatedQuotaBytes: 10 * GIB,
  totalObjectCount: 24,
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
  id: 'aaaa1111-1111-4111-8111-111111111111',
  email: 'tenant@example.com',
  fullName: 'Tenant One',
  role: 'user' as const,
  status: 'active' as const,
  bucketPrefix: 'u1a2b3c4-',
  planId: '44444444-4444-4444-8444-444444444444',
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

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  function FullAppWrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <UiProvider>
          <AuthProvider>{children}</AuthProvider>
        </UiProvider>
      </QueryClientProvider>
    );
  }

  return { FullAppWrapper, queryClient };
}

function SearchHarness() {
  const { searchQuery, setSearchQuery } = useGlobalSearch();
  return (
    <input
      aria-label="Test global search"
      value={searchQuery}
      onChange={(e) => setSearchQuery(e.target.value)}
    />
  );
}

describe('Phase 3 Task 2: Media API Keys Management Page & Navigation', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    replaceMock.mockReset();
    pushMock.mockReset();
    prefetchMock.mockReset();
    mockPathname = '/media-keys';
    setAccessToken('valid-test-jwt', false);
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    clearAccessToken(false);
    window.localStorage.clear();
    window.sessionStorage.clear();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('shows "Media Keys" in AppShell navigation rail, lists keys, reveals apiKey & webhookSecret once on create, and wipes secrets on dismiss', async () => {
    let keysList: MediaApiKeyDto[] = [SAMPLE_KEY_ACTIVE, SAMPLE_KEY_REVOKED];
    let createPayload: unknown = null;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: [SAMPLE_BUCKET],
          nextCursor: null,
        } satisfies PaginatedResponse<BucketDto>);
      }
      if (url === `${API_BASE_URL}/api/media/keys` && method === 'GET') {
        return jsonResponse(200, keysList);
      }
      if (url === `${API_BASE_URL}/api/media/keys` && method === 'POST') {
        createPayload = JSON.parse(String(init?.body));
        const createdKey: MediaApiKeyDto = {
          id: 'mk-33333333-3333-4333-8333-333333333333',
          userId: SAMPLE_ME.id,
          bucketId: SAMPLE_BUCKET.id,
          name: 'Next.js Web App',
          keyPrefix: 'zeno_mk_new777',
          scopes: ['upload', 'sign_url'],
          status: 'active',
          lastUsedAt: null,
          createdAt: '2026-11-29T12:00:00.000Z',
        };
        keysList = [createdKey, ...keysList];
        return jsonResponse(201, {
          key: createdKey,
          apiKey: 'zeno_mk_new777_once_secret_api_key',
          webhookSecret: 'whsec_once_secret_webhook_12345',
        } satisfies CreateMediaApiKeyResponseDto);
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createWrapper();
    render(
      <FullAppWrapper>
        <PortalLayout>
          <SearchHarness />
          <MediaKeysPage />
        </PortalLayout>
      </FullAppWrapper>,
    );

    // Navigation rail contains "Media Keys" pointing to /media-keys
    const mediaKeysNavLink = await screen.findByRole('link', { name: /Media Keys/i });
    expect(mediaKeysNavLink.getAttribute('href')).toBe('/media-keys');
    expect(mediaKeysNavLink.getAttribute('aria-current')).toBe('page');

    // Table renders keyPrefix, bucket scope, scopes, status
    expect(await screen.findByText('Mobile Video Uploader')).toBeDefined();
    expect(screen.getByText('zeno_mk_abc123')).toBeDefined();
    expect(screen.getByText('u1a2b3c4-media-prod')).toBeDefined();
    expect(screen.getByText('Old CMS Signing Key')).toBeDefined();
    expect(screen.getByText('Tất cả bucket của tôi')).toBeDefined();

    // Global search filters list
    const searchInput = screen.getByLabelText('Test global search');
    fireEvent.change(searchInput, { target: { value: 'Old CMS' } });
    expect(screen.queryByText('Mobile Video Uploader')).toBeNull();
    expect(screen.getByText('Old CMS Signing Key')).toBeDefined();
    fireEvent.change(searchInput, { target: { value: '' } });

    // Create Media API Key
    fireEvent.click(screen.getByRole('button', { name: /Tạo Media API Key/i }));

    fireEvent.change(screen.getByLabelText(/Tên gợi nhớ/i), {
      target: { value: 'Next.js Web App' },
    });

    // Select specific bucket via M3Select
    const bucketSelect = screen.getByLabelText(/Phạm vi Bucket/i);
    fireEvent.click(bucketSelect);
    fireEvent.click(screen.getByRole('option', { name: /u1a2b3c4-media-prod/i }));

    // Uncheck read_jobs scope
    const readJobsCheckbox = screen.getByLabelText(/read_jobs/i) as HTMLInputElement;
    expect(readJobsCheckbox.checked).toBe(true);
    fireEvent.click(readJobsCheckbox);
    expect(readJobsCheckbox.checked).toBe(false);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^Tạo Media Key$/i }));
    });

    expect(createPayload).toEqual({
      name: 'Next.js Web App',
      bucketId: SAMPLE_BUCKET.id,
      scopes: ['upload', 'sign_url'],
    });

    // One-time reveal dialog displays BOTH apiKey and webhookSecret
    expect(await screen.findByText('zeno_mk_new777_once_secret_api_key')).toBeDefined();
    expect(screen.getByText('whsec_once_secret_webhook_12345')).toBeDefined();

    // Secrets must NOT be persisted in storage
    expect(JSON.stringify(window.localStorage)).not.toContain('zeno_mk_new777_once_secret_api_key');
    expect(JSON.stringify(window.localStorage)).not.toContain('whsec_once_secret_webhook_12345');
    expect(JSON.stringify(window.sessionStorage)).not.toContain('zeno_mk_new777_once_secret_api_key');
    expect(JSON.stringify(window.sessionStorage)).not.toContain('whsec_once_secret_webhook_12345');

    // Dismiss wipes both secrets from DOM
    fireEvent.click(screen.getByRole('button', { name: /Tôi đã lưu an toàn/i }));
    expect(screen.queryByText('zeno_mk_new777_once_secret_api_key')).toBeNull();
    expect(screen.queryByText('whsec_once_secret_webhook_12345')).toBeNull();

    // Newly created key is shown in table via keyPrefix only
    expect(await screen.findByText('Next.js Web App')).toBeDefined();
    expect(screen.getByText('zeno_mk_new777')).toBeDefined();
  });

  it('rotates webhookSecret with 1-time reveal only and revokes Media API Key with confirmation', async () => {
    let keysList: MediaApiKeyDto[] = [SAMPLE_KEY_ACTIVE];
    let rotatedKeyId: string | null = null;
    let revokedKeyId: string | null = null;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: [SAMPLE_BUCKET],
          nextCursor: null,
        });
      }
      if (url === `${API_BASE_URL}/api/media/keys` && method === 'GET') {
        return jsonResponse(200, keysList);
      }
      if (
        url === `${API_BASE_URL}/api/media/keys/${SAMPLE_KEY_ACTIVE.id}/rotate-webhook-secret` &&
        method === 'POST'
      ) {
        rotatedKeyId = SAMPLE_KEY_ACTIVE.id;
        return jsonResponse(200, {
          keyId: SAMPLE_KEY_ACTIVE.id,
          webhookSecret: 'whsec_rotated_once_only_998877',
        } satisfies RotateMediaWebhookSecretResponseDto);
      }
      if (url === `${API_BASE_URL}/api/media/keys/${SAMPLE_KEY_ACTIVE.id}` && method === 'DELETE') {
        revokedKeyId = SAMPLE_KEY_ACTIVE.id;
        keysList = [{ ...SAMPLE_KEY_ACTIVE, status: 'revoked' }];
        return jsonResponse(200, { ok: true });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createWrapper();
    render(
      <FullAppWrapper>
        <MediaKeysPage />
      </FullAppWrapper>,
    );

    expect(await screen.findByText('Mobile Video Uploader')).toBeDefined();

    // Rotate Webhook Secret -> 1-time modal reveals only rotated webhookSecret
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', {
          name: `Xoay Webhook Secret ${SAMPLE_KEY_ACTIVE.name}`,
        }),
      );
    });

    await waitFor(() => {
      expect(rotatedKeyId).toBe(SAMPLE_KEY_ACTIVE.id);
    });
    expect(await screen.findByText('whsec_rotated_once_only_998877')).toBeDefined();

    // Dismiss wipes rotated webhookSecret from DOM
    fireEvent.click(screen.getByRole('button', { name: /Tôi đã lưu an toàn/i }));
    expect(screen.queryByText('whsec_rotated_once_only_998877')).toBeNull();

    // Revoke key -> confirmation modal -> DELETE /api/media/keys/:keyId
    fireEvent.click(
      screen.getByRole('button', {
        name: `Thu hồi Media API Key ${SAMPLE_KEY_ACTIVE.name}`,
      }),
    );

    const confirmDialog = await screen.findByRole('dialog');
    expect(confirmDialog.textContent).toContain('Mobile Video Uploader');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Xác nhận thu hồi/i }));
    });

    await waitFor(() => {
      expect(revokedKeyId).toBe(SAMPLE_KEY_ACTIVE.id);
    });
    expect(await screen.findByText('revoked')).toBeDefined();
  });
});
