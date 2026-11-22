import type { BucketDto, PaginatedResponse, StorageOverviewDto } from '@rustfs-cloud/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BucketsPage from '@/app/(portal)/buckets/page';
import GuidePage from '@/app/(portal)/guide/page';
import PortalLayout from '@/app/(portal)/layout';
import { API_BASE_URL, clearAccessToken, setAccessToken } from '@/lib/api-client';
import { AuthProvider } from '@/lib/auth-context';
import { UiProvider } from '@/lib/ui-context';
import { TablePagination } from '../table-pagination';

let currentMockPathname = '/guide';
const pushMock = vi.fn();
const replaceMock = vi.fn();
const prefetchMock = vi.fn();

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: pushMock,
    replace: replaceMock,
    prefetch: prefetchMock,
  }),
  usePathname: () => currentMockPathname,
  useSearchParams: () => new URLSearchParams(),
}));

const GIB = 1024 * 1024 * 1024;

function makeBucket(index: number): BucketDto {
  const padded = String(index).padStart(2, '0');
  return {
    id: `00000000-0000-4000-8000-0000000000${padded}`,
    userId: 'aaaa1111-1111-4111-8111-111111111111',
    displayName: `project-${padded}`,
    rustfsBucketName: `u1a2b3c4-project-${padded}`,
    quotaBytes: 2 * GIB,
    usedBytesCached: 128 * 1024 * 1024,
    objectCountCached: index * 3,
    usageSyncedAt: '2026-11-22T06:00:00.000Z',
    isPublicRead: index % 2 === 0,
    publicAccessBlock: index % 2 !== 0,
    createdAt: '2026-11-20T08:00:00.000Z',
    updatedAt: '2026-11-22T06:00:00.000Z',
  };
}

const TWELVE_BUCKETS: BucketDto[] = Array.from({ length: 12 }, (_, idx) => makeBucket(idx + 1));

const SAMPLE_OVERVIEW: StorageOverviewDto = {
  totalUsedBytes: 2 * GIB,
  totalAllocatedQuotaBytes: 24 * GIB,
  totalObjectCount: 234,
  effectiveStorageLimitBytes: 100 * GIB,
  maxBuckets: 20,
  activeBucketCount: 12,
  maxAccessKeys: 10,
  activeAccessKeyCount: 2,
  maxFileSizeBytes: 5 * GIB,
  planCode: 'pro',
  planName: 'Pro',
  isOverQuota: false,
  s3Endpoint: 'https://s3.zeno.example.com',
  s3Region: 'us-east-1',
  bucketPrefix: 'u1a2b3c4-',
  lastSyncedAt: '2026-11-22T06:00:00.000Z',
};

const SAMPLE_USER_ME = {
  id: 'aaaa1111-1111-4111-8111-111111111111',
  email: 'dev@zeno.example.com',
  fullName: 'Zeno Developer',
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

function createFullWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <UiProvider>
          <AuthProvider>{children}</AuthProvider>
        </UiProvider>
      </QueryClientProvider>
    );
  };
}

describe('TablePagination & Integration Guide Screen', () => {
  beforeEach(() => {
    setAccessToken('valid-test-jwt');
    currentMockPathname = '/guide';
    pushMock.mockReset();
    replaceMock.mockReset();
    prefetchMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    clearAccessToken();
    vi.restoreAllMocks();
  });

  it('TablePagination renders current range, page buttons, and page-size selector accurately', () => {
    const onPageChange = vi.fn();
    const onPageSizeChange = vi.fn();

    render(
      <TablePagination
        currentPage={1}
        totalItems={25}
        pageSize={10}
        onPageChange={onPageChange}
        onPageSizeChange={onPageSizeChange}
      />,
    );

    expect(screen.getByText(/1–10 \/ 25/)).toBeDefined();
    const prevBtn = screen.getByRole('button', { name: 'Trang trước' }) as HTMLButtonElement;
    const nextBtn = screen.getByRole('button', { name: 'Trang sau' }) as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
    expect(nextBtn.disabled).toBe(false);

    fireEvent.click(nextBtn);
    expect(onPageChange).toHaveBeenCalledWith(2);

    fireEvent.click(screen.getByRole('button', { name: 'Trang 3' }));
    expect(onPageChange).toHaveBeenCalledWith(3);

    const sizeSelect = screen.getByLabelText('Số dòng mỗi trang');
    expect(sizeSelect.getAttribute('aria-haspopup')).toBe('listbox');
    fireEvent.click(sizeSelect);
    fireEvent.click(screen.getByRole('option', { name: '20' }));
    expect(onPageSizeChange).toHaveBeenCalledWith(20);
  });

  it('BucketsPage paginates >10 buckets into pages instead of rendering all rows at once', async () => {
    currentMockPathname = '/buckets';
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_USER_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: TWELVE_BUCKETS,
          nextCursor: null,
        } satisfies PaginatedResponse<BucketDto>);
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const Wrapper = createFullWrapper();
    render(
      <Wrapper>
        <BucketsPage />
      </Wrapper>,
    );

    // Page 1 shows buckets 01..10 and hides 11..12
    expect(await screen.findByText('u1a2b3c4-project-01')).toBeDefined();
    expect(screen.getByText('u1a2b3c4-project-10')).toBeDefined();
    expect(screen.queryByText('u1a2b3c4-project-11')).toBeNull();

    // Navigate to Page 2 -> shows 11..12 and replaces Page 1 rows
    fireEvent.click(screen.getByRole('button', { name: 'Trang sau' }));
    expect(await screen.findByText('u1a2b3c4-project-11')).toBeDefined();
    expect(screen.getByText('u1a2b3c4-project-12')).toBeDefined();
    expect(screen.queryByText('u1a2b3c4-project-01')).toBeNull();
  });

  it('exposes "Hướng dẫn kết nối" in sidebar and renders live S3 endpoint + copyable SDK tabs on /guide', async () => {
    currentMockPathname = '/guide';
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_USER_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: TWELVE_BUCKETS.slice(0, 2),
          nextCursor: null,
        } satisfies PaginatedResponse<BucketDto>);
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const Wrapper = createFullWrapper();
    render(
      <Wrapper>
        <PortalLayout>
          <GuidePage />
        </PortalLayout>
      </Wrapper>,
    );

    // Sidebar navigation item exists, marks active page, and AppShell locks sidebar/topbar to h-dvh viewport
    const navLink = await screen.findByRole('link', { name: /Hướng dẫn kết nối/i });
    expect(navLink.getAttribute('href')).toBe('/guide');
    expect(navLink.getAttribute('aria-current')).toBe('page');

    const primarySidebar = screen.getByLabelText('Primary navigation');
    expect(primarySidebar.className).toContain('h-dvh');
    const mainContent = document.getElementById('main-content');
    expect(mainContent?.className).toContain('overflow-y-auto');
    expect(mainContent?.className).toContain('min-h-0');

    // Live endpoint & bucket name pre-filled in snippets
    await waitFor(() => {
      expect(screen.getAllByText(/u1a2b3c4-project-01/).length).toBeGreaterThan(0);
    });

    // Switch SDK tab to Python (boto3) and copy snippet
    fireEvent.click(screen.getByRole('tab', { name: /Python/i }));
    expect(screen.getByText(/boto3\.client/)).toBeDefined();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Sao chép mã nguồn SDK/i }));
    });
    expect(writeTextSpy).toHaveBeenCalledWith(expect.stringContaining('boto3.client'));
  });

  it('guards /tenants under unified PortalLayout for non-admin users, prefetches queries on sidebar hover, and prefetches next cursor page on Trang sau hover', async () => {
    // (a) Non-admin user visiting /tenants under PortalLayout redirects to /overview without mounting children
    currentMockPathname = '/tenants';
    const seenUrls: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_USER_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, { data: TWELVE_BUCKETS.slice(0, 2), nextCursor: null });
      }
      if (url === `${API_BASE_URL}/api/admin/system`) {
        return jsonResponse(200, { clusterHealthy: true });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const Wrapper = createFullWrapper();
    render(
      <Wrapper>
        <PortalLayout>
          <div>Admin Only Tenants Content</div>
        </PortalLayout>
      </Wrapper>,
    );

    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/overview');
    });
    expect(screen.queryByText('Admin Only Tenants Content')).toBeNull();

    cleanup();

    // (b) Hovering sidebar links in AppShell prefetches route + API query into TanStack Query cache
    currentMockPathname = '/guide';
    seenUrls.length = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      seenUrls.push(url);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, { ...SAMPLE_USER_ME, role: 'super_admin' });
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, { data: TWELVE_BUCKETS.slice(0, 2), nextCursor: null });
      }
      if (url === `${API_BASE_URL}/api/access-keys`) {
        return jsonResponse(200, { data: [], nextCursor: null });
      }
      if (url === `${API_BASE_URL}/api/admin/system`) {
        return jsonResponse(200, { clusterHealthy: true });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const AdminWrapper = createFullWrapper();
    render(
      <AdminWrapper>
        <PortalLayout>
          <div>Guide View</div>
        </PortalLayout>
      </AdminWrapper>,
    );

    const keysLink = await screen.findByRole('link', { name: 'Access Keys' });
    const systemLink = screen.getByRole('link', { name: 'Cluster Overview' });

    fireEvent.mouseEnter(keysLink);
    fireEvent.mouseEnter(systemLink);

    await waitFor(() => {
      expect(prefetchMock).toHaveBeenCalledWith('/access-keys');
      expect(prefetchMock).toHaveBeenCalledWith('/system');
      expect(seenUrls).toContain(`${API_BASE_URL}/api/access-keys`);
      expect(seenUrls).toContain(`${API_BASE_URL}/api/admin/system`);
    });

    cleanup();

    // (c) Hovering "Trang sau" on TablePagination triggers onPrefetchNextServerPage when hasMoreServerPages=true
    const onPrefetchNext = vi.fn();
    render(
      <TablePagination
        currentPage={1}
        totalItems={10}
        pageSize={10}
        hasMoreServerPages={true}
        isLoadingNextPage={false}
        onPageChange={vi.fn()}
        onLoadNextServerPage={vi.fn()}
        onPrefetchNextServerPage={onPrefetchNext}
      />,
    );

    fireEvent.mouseEnter(screen.getByRole('button', { name: 'Trang sau' }));
    expect(onPrefetchNext).toHaveBeenCalledTimes(1);
  });
});
