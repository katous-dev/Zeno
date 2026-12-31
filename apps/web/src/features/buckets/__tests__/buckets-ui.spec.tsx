import type { BucketDto, PaginatedResponse, StorageOverviewDto } from '@rustfs-cloud/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BucketsPage from '@/app/(portal)/buckets/page';
import PortalLayout from '@/app/(portal)/layout';
import OverviewPage from '@/app/(portal)/overview/page';
import { API_BASE_URL, clearAccessToken, setAccessToken } from '@/lib/api-client';
import { AuthProvider } from '@/lib/auth-context';
import { UiProvider, useGlobalSearch } from '@/lib/ui-context';
import { BucketQuotaModal } from '../bucket-quota-modal';
import { CreateBucketModal } from '../create-bucket-modal';
import { EmptyBucketModal } from '../empty-bucket-modal';

const replaceMock = vi.fn();
const pushMock = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: pushMock,
    replace: replaceMock,
  }),
  usePathname: () => '/buckets',
  useSearchParams: () => new URLSearchParams(),
}));

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

const SAMPLE_BUCKET_A: BucketDto = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: 'user-1',
  displayName: 'static-assets',
  rustfsBucketName: 'u1a2b3c4-static-assets',
  quotaBytes: 10 * GIB,
  usedBytesCached: 2 * GIB,
  objectCountCached: 142,
  usageSyncedAt: '2026-11-22T06:00:00.000Z',
  isPublicRead: false,
  publicAccessBlock: true,
  createdAt: '2026-11-20T08:00:00.000Z',
  updatedAt: '2026-11-22T06:00:00.000Z',
};

const SAMPLE_BUCKET_B: BucketDto = {
  id: '22222222-2222-4222-8222-222222222222',
  userId: 'user-1',
  displayName: 'public-media',
  rustfsBucketName: 'u1a2b3c4-public-media',
  quotaBytes: 5 * GIB,
  usedBytesCached: 512 * MIB,
  objectCountCached: 18,
  usageSyncedAt: '2026-11-22T06:00:00.000Z',
  isPublicRead: true,
  publicAccessBlock: false,
  createdAt: '2026-11-21T08:00:00.000Z',
  updatedAt: '2026-11-22T06:00:00.000Z',
};

const SAMPLE_OVERVIEW: StorageOverviewDto = {
  totalUsedBytes: 2.5 * GIB,
  totalAllocatedQuotaBytes: 15 * GIB,
  totalObjectCount: 160,
  effectiveStorageLimitBytes: 25 * GIB,
  maxBuckets: 20,
  activeBucketCount: 2,
  maxAccessKeys: 10,
  activeAccessKeyCount: 3,
  maxFileSizeBytes: 5 * GIB,
  planCode: 'pro',
  planName: 'Pro',
  isOverQuota: false,
  s3Endpoint: 'https://s3.rustfs.example.com',
  s3Region: 'us-east-1',
  bucketPrefix: 'u1a2b3c4-',
  lastSyncedAt: '2026-11-22T06:00:00.000Z',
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

describe('Task 11: Overview Dashboard & Buckets Management UI', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    replaceMock.mockReset();
    pushMock.mockReset();
    setAccessToken('valid-test-jwt', false);
  });

  afterEach(() => {
    cleanup();
    clearAccessToken(false);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('CreateBucketModal previews ${bucketPrefix}${displayName}, rejects invalid names (db, a--b, uppercase, IPv4), and sends stable Idempotency-Key without optimistic update', async () => {
    const idempotencyKeys: string[] = [];
    let failFirstAttempt = true;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/buckets` && init?.method === 'POST') {
        const headers = new Headers(init.headers);
        idempotencyKeys.push(headers.get('Idempotency-Key') ?? '');
        if (failFirstAttempt) {
          failFirstAttempt = false;
          return jsonResponse(502, {
            error: { code: 'STORAGE_UNAVAILABLE', message: 'Temporary network failure' },
          });
        }
        return jsonResponse(201, {
          ...SAMPLE_BUCKET_A,
          id: '33333333-3333-4333-8333-333333333333',
          displayName: 'app-backups',
          rustfsBucketName: 'u1a2b3c4-app-backups',
          quotaBytes: 2 * GIB,
        });
      }
      return jsonResponse(200, { data: [], nextCursor: null });
    }) as typeof fetch;

    const onClose = vi.fn();
    const { QueryOnlyWrapper, queryClient } = createQueryWrapper();
    queryClient.setQueryData<PaginatedResponse<BucketDto>>(['/api/buckets'], {
      data: [SAMPLE_BUCKET_A],
      nextCursor: null,
    });

    render(
      <QueryOnlyWrapper>
        <CreateBucketModal
          open={true}
          onClose={onClose}
          bucketPrefix="u1a2b3c4-"
          remainingQuotaBytes={10 * GIB}
        />
      </QueryOnlyWrapper>,
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');

    const nameInput = screen.getByLabelText(/Tên hiển thị/i);
    const submitButton = screen.getByRole('button', { name: /Tạo Bucket/i }) as HTMLButtonElement;

    expect(submitButton.disabled).toBe(true);

    // Too short: 'db'
    fireEvent.change(nameInput, { target: { value: 'db' } });
    expect(screen.getByText('u1a2b3c4-db')).toBeDefined();
    expect(submitButton.disabled).toBe(true);

    // Consecutive hyphens: 'a--b'
    fireEvent.change(nameInput, { target: { value: 'a--b' } });
    expect(screen.getByText('u1a2b3c4-a--b')).toBeDefined();
    expect(submitButton.disabled).toBe(true);

    // Uppercase: 'MyBucket'
    fireEvent.change(nameInput, { target: { value: 'MyBucket' } });
    expect(submitButton.disabled).toBe(true);

    // IPv4 format: '192.168.1.1'
    fireEvent.change(nameInput, { target: { value: '192.168.1.1' } });
    expect(submitButton.disabled).toBe(true);

    // Valid name: 'app-backups' + M3Select unit dropdown check
    const unitSelectBtn = screen.getByLabelText('Đơn vị dung lượng');
    expect(unitSelectBtn.getAttribute('aria-haspopup')).toBe('listbox');
    fireEvent.change(nameInput, { target: { value: 'app-backups' } });
    expect(screen.getByText('u1a2b3c4-app-backups')).toBeDefined();
    expect(submitButton.disabled).toBe(false);

    // First submit fails -> no optimistic bucket added, modal stays open with error
    await act(async () => {
      fireEvent.click(submitButton);
    });

    expect(await screen.findByText(/Temporary network failure/i)).toBeDefined();
    expect(
      queryClient.getQueryData<PaginatedResponse<BucketDto>>(['/api/buckets'])?.data,
    ).toHaveLength(1);
    expect(onClose).not.toHaveBeenCalled();

    // Retry within the same modal open session -> reuses exact same Idempotency-Key
    await act(async () => {
      fireEvent.click(submitButton);
    });

    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(idempotencyKeys).toHaveLength(2);
    expect(idempotencyKeys[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(idempotencyKeys[1]).toBe(idempotencyKeys[0]);
  });

  it('EmptyBucketModal keeps confirm button disabled until input matches rustfsBucketName verbatim and closes on Escape', async () => {
    let emptyCalledWith: unknown = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        url === `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}/empty` &&
        init?.method === 'POST'
      ) {
        emptyCalledWith = JSON.parse(String(init.body));
        return jsonResponse(200, { ok: true });
      }
      return jsonResponse(200, {});
    }) as typeof fetch;

    const onClose = vi.fn();
    const { QueryOnlyWrapper, queryClient } = createQueryWrapper();
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    render(
      <QueryOnlyWrapper>
        <EmptyBucketModal open={true} onClose={onClose} bucket={SAMPLE_BUCKET_A} />
      </QueryOnlyWrapper>,
    );

    const confirmInput = screen.getByLabelText(/Nhập tên bucket để xác nhận/i);
    const confirmButton = screen.getByRole('button', {
      name: /Làm rỗng Bucket/i,
    }) as HTMLButtonElement;

    expect(confirmButton.style.color).toBe('var(--md-on-error)');
    expect(confirmButton.disabled).toBe(true);

    // Partial / displayName only -> still disabled
    fireEvent.change(confirmInput, { target: { value: 'static-assets' } });
    expect(confirmButton.disabled).toBe(true);

    // Wrong case -> still disabled
    fireEvent.change(confirmInput, { target: { value: 'U1A2B3C4-STATIC-ASSETS' } });
    expect(confirmButton.disabled).toBe(true);

    // Verbatim match -> enabled
    fireEvent.change(confirmInput, { target: { value: 'u1a2b3c4-static-assets' } });
    expect(confirmButton.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(confirmButton);
    });

    await waitFor(() => {
      expect(emptyCalledWith).toEqual({ confirmName: 'u1a2b3c4-static-assets' });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ['/api/buckets', SAMPLE_BUCKET_A.id, 'objects'],
    });

    const onEscapeClose = vi.fn();
    render(
      <QueryOnlyWrapper>
        <EmptyBucketModal open={true} onClose={onEscapeClose} bucket={SAMPLE_BUCKET_A} />
      </QueryOnlyWrapper>,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onEscapeClose).toHaveBeenCalledTimes(1);
  });

  it('BucketQuotaModal allows shrinking quota during Soft Downgrade while blocking shrinking below usedBytesCached', async () => {
    let patchedBody: unknown = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (
        url === `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}/quota` &&
        init?.method === 'PATCH'
      ) {
        patchedBody = JSON.parse(String(init.body));
        return jsonResponse(200, { ...SAMPLE_BUCKET_A, quotaBytes: 5 * GIB });
      }
      return jsonResponse(200, {});
    }) as typeof fetch;

    const onClose = vi.fn();
    const { QueryOnlyWrapper } = createQueryWrapper();

    render(
      <QueryOnlyWrapper>
        <BucketQuotaModal
          open={true}
          onClose={onClose}
          bucket={SAMPLE_BUCKET_A}
          effectiveStorageLimitBytes={8 * GIB}
          totalAllocatedQuotaBytes={20 * GIB}
        />
      </QueryOnlyWrapper>,
    );

    const quotaInput = screen.getByLabelText(/Hard Bucket Quota mới/i);
    const saveButton = screen.getByRole('button', { name: /Lưu hạn mức/i }) as HTMLButtonElement;

    // Below usedBytesCached (2 GB) -> disabled
    fireEvent.change(quotaInput, { target: { value: '1' } });
    expect(saveButton.disabled).toBe(true);

    // Growing above current 10 GB when over plan limit -> disabled
    fireEvent.change(quotaInput, { target: { value: '12' } });
    expect(saveButton.disabled).toBe(true);

    // Shrinking from 10 GB to 5 GB during Soft Downgrade -> enabled
    fireEvent.change(quotaInput, { target: { value: '5' } });
    expect(saveButton.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(saveButton);
    });

    await waitFor(() => {
      expect(patchedBody).toEqual({ quotaBytes: 5 * GIB });
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('OverviewPage shows isOverQuota banner, 4 KPI cards, S3 CopyFields, bucket links, and surfaces 429 RATE_LIMITED on manual sync', async () => {
    const overQuotaOverview: StorageOverviewDto = {
      ...SAMPLE_OVERVIEW,
      totalUsedBytes: 26 * GIB,
      isOverQuota: true,
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, { ...SAMPLE_ME, isOverQuota: true });
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, overQuotaOverview);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: [SAMPLE_BUCKET_A, SAMPLE_BUCKET_B],
          nextCursor: null,
        });
      }
      if (url === `${API_BASE_URL}/api/buckets/sync-usage` && init?.method === 'POST') {
        return jsonResponse(429, {
          error: {
            code: 'RATE_LIMITED',
            message: 'Storage usage sync is rate-limited to once every 60 seconds',
          },
        });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createQueryWrapper();
    render(
      <FullAppWrapper>
        <OverviewPage />
      </FullAppWrapper>,
    );

    expect(await screen.findByText('Dung lượng thực dùng')).toBeDefined();
    expect(screen.getByText('Hạn mức đã phân bổ')).toBeDefined();
    expect(screen.getByText('Buckets đang hoạt động')).toBeDefined();
    expect(screen.getByText('Service Account Keys')).toBeDefined();

    expect(screen.getByText(/1 Public Read/i)).toBeDefined();
    expect(screen.getByText(/1 Private/i)).toBeDefined();
    expect(screen.getByText(/vượt hạn mức gói lưu trữ/i)).toBeDefined();

    expect(screen.getByText('https://s3.rustfs.example.com')).toBeDefined();
    expect(screen.getByText('us-east-1')).toBeDefined();
    expect(screen.getByText('u1a2b3c4-')).toBeDefined();

    const bucketLink = screen.getByRole('link', { name: /u1a2b3c4-static-assets/i });
    expect(bucketLink.getAttribute('href')).toBe('/buckets/u1a2b3c4-static-assets');

    const syncButton = screen.getByRole('button', { name: /Đồng bộ dung lượng/i });
    await act(async () => {
      fireEvent.click(syncButton);
    });

    expect(
      await screen.findByText(/Storage usage sync is rate-limited to once every 60 seconds/i),
    ).toBeDefined();
  });

  it('BucketsPage filters buckets via useGlobalSearch, warns before enabling Public Read, and hands off 409 BUCKET_NOT_EMPTY delete error to EmptyBucketModal', async () => {
    let publicAccessBody: unknown = null;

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
          data: [SAMPLE_BUCKET_A, SAMPLE_BUCKET_B],
          nextCursor: null,
        });
      }
      if (
        url === `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}/public-access` &&
        init?.method === 'PATCH'
      ) {
        publicAccessBody = JSON.parse(String(init.body));
        return jsonResponse(200, {
          ...SAMPLE_BUCKET_A,
          isPublicRead: true,
          publicAccessBlock: false,
        });
      }
      if (
        url === `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}` &&
        init?.method === 'DELETE'
      ) {
        return jsonResponse(409, {
          error: {
            code: 'BUCKET_NOT_EMPTY',
            message: 'Bucket must be empty before deletion',
          },
        });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createQueryWrapper();
    render(
      <FullAppWrapper>
        <SearchHarness />
        <BucketsPage />
      </FullAppWrapper>,
    );

    expect(await screen.findByText('u1a2b3c4-static-assets')).toBeDefined();
    expect(screen.getByText('u1a2b3c4-public-media')).toBeDefined();

    // Global search live filter
    const searchInput = screen.getByLabelText('Test global search');
    fireEvent.change(searchInput, { target: { value: 'public-media' } });
    expect(screen.queryByText('u1a2b3c4-static-assets')).toBeNull();
    expect(screen.getByText('u1a2b3c4-public-media')).toBeDefined();

    fireEvent.change(searchInput, { target: { value: '' } });
    expect(screen.getByText('u1a2b3c4-static-assets')).toBeDefined();

    // Public Read confirmation warning before enabling anonymous access
    const togglePublicBtn = screen.getByRole('button', {
      name: 'Đổi quyền truy cập u1a2b3c4-static-assets',
    });
    fireEvent.click(togglePublicBtn);
    expect(
      screen.getByText(/Cảnh báo mở quyền đọc ẩn danh \(Anonymous Public Read\)/i),
    ).toBeDefined();

    const confirmPublicBtn = screen.getByRole('button', {
      name: /Xác nhận bật Public Read/i,
    });
    await act(async () => {
      fireEvent.click(confirmPublicBtn);
    });
    await waitFor(() => {
      expect(publicAccessBody).toEqual({ isPublicRead: true });
    });

    // Attempt to delete non-empty bucket -> 409 BUCKET_NOT_EMPTY -> click handoff to EmptyBucketModal
    const deleteBtn = screen.getByRole('button', {
      name: 'Xóa bucket u1a2b3c4-static-assets',
    });
    fireEvent.click(deleteBtn);

    const confirmDeleteBtn = screen.getByRole('button', {
      name: 'Xác nhận xóa Bucket',
    }) as HTMLButtonElement;
    expect(confirmDeleteBtn.style.color).toBe('var(--md-on-error)');
    await act(async () => {
      fireEvent.click(confirmDeleteBtn);
    });

    expect(await screen.findByText(/Bucket must be empty before deletion/i)).toBeDefined();

    const openEmptyModalBtn = screen.getByRole('button', {
      name: /Mở hộp thoại Làm rỗng Bucket/i,
    });
    fireEvent.click(openEmptyModalBtn);

    expect(await screen.findByLabelText(/Nhập tên bucket để xác nhận/i)).toBeDefined();
  });

  it('PortalLayout feeds live bucket count and plan quota into AppShell and redirects unauthenticated users to /login', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createQueryWrapper();
    render(
      <FullAppWrapper>
        <PortalLayout>
          <div>Portal Content</div>
        </PortalLayout>
      </FullAppWrapper>,
    );

    expect(await screen.findByText('Pro Plan')).toBeDefined();
    expect(screen.getByText('Portal Content')).toBeDefined();

    cleanup();
    clearAccessToken(false);
    globalThis.fetch = vi.fn(async () => jsonResponse(401, {})) as typeof fetch;

    const { FullAppWrapper: UnauthWrapper } = createQueryWrapper();
    render(
      <UnauthWrapper>
        <PortalLayout>
          <div>Protected Content</div>
        </PortalLayout>
      </UnauthWrapper>,
    );

    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/login');
    });
  });
});
