import type {
  AccessKeyDto,
  AdminSystemStatsDto,
  AuditLogDto,
  BucketDto,
  CreateAccessKeyResponseDto,
  PaginatedResponse,
  PlanDto,
  StorageOverviewDto,
  TenantSummaryDto,
} from '@rustfs-cloud/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AuditLogsPage from '@/app/(portal)/audit-logs/page';
import PortalLayout from '@/app/(portal)/layout';
import SystemPage from '@/app/(portal)/system/page';
import TenantsPage from '@/app/(portal)/tenants/page';
import AccessKeysPage from '@/app/(portal)/access-keys/page';
import { API_BASE_URL, clearAccessToken, setAccessToken } from '@/lib/api-client';
import { AuthProvider } from '@/lib/auth-context';
import { UiProvider, useGlobalSearch } from '@/lib/ui-context';
import { CreateKeyModal } from '../create-key-modal';
import { OneTimeSecretModal } from '../one-time-secret-modal';

const replaceMock = vi.fn();
const pushMock = vi.fn();
const prefetchMock = vi.fn();
let mockPathname = '/access-keys';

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
  objectCountCached: 45,
  usageSyncedAt: '2026-11-22T06:00:00.000Z',
  isPublicRead: false,
  publicAccessBlock: true,
  createdAt: '2026-11-20T08:00:00.000Z',
  updatedAt: '2026-11-22T06:00:00.000Z',
};

const SAMPLE_KEY_ACTIVE: AccessKeyDto = {
  id: '22222222-2222-4222-8222-222222222222',
  userId: 'aaaa1111-1111-4111-8111-111111111111',
  bucketId: SAMPLE_BUCKET.id,
  name: 'CI Upload Worker',
  accessKeyId: 'RFSK_ABCDEF0123456789',
  scope: 'read_write',
  status: 'active',
  expiresAt: '2027-02-22T00:00:00.000Z',
  lastUsedAt: null,
  revokedAt: null,
  createdAt: '2026-11-21T08:00:00.000Z',
};

const SAMPLE_KEY_REVOKED: AccessKeyDto = {
  id: '33333333-3333-4333-8333-333333333333',
  userId: 'aaaa1111-1111-4111-8111-111111111111',
  bucketId: null,
  name: 'Legacy Backup Reader',
  accessKeyId: 'RFSK_9999888877776666',
  scope: 'read_only',
  status: 'revoked',
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: '2026-11-22T01:00:00.000Z',
  createdAt: '2026-11-18T08:00:00.000Z',
};

const SAMPLE_OVERVIEW: StorageOverviewDto = {
  totalUsedBytes: 2 * GIB,
  totalAllocatedQuotaBytes: 10 * GIB,
  totalObjectCount: 45,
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
  bucketPrefix: 'u1a2b3c4-',
  lastSyncedAt: '2026-11-22T06:00:00.000Z',
};

const SAMPLE_USER_ME = {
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

const SAMPLE_ADMIN_ME = {
  id: '99999999-9999-4999-8999-999999999999',
  email: 'admin@example.com',
  fullName: 'Super Admin',
  role: 'super_admin' as const,
  status: 'active' as const,
  bucketPrefix: 'u0000001-',
  planId: '55555555-5555-4555-8555-555555555555',
  customStorageBytes: null,
  isOverQuota: false,
  createdAt: '2026-10-01T00:00:00.000Z',
};

const SAMPLE_PLANS: PlanDto[] = [
  {
    id: '44444444-4444-4444-8444-444444444444',
    code: 'starter',
    name: 'Starter',
    maxStorageBytes: 10 * GIB,
    maxBuckets: 5,
    maxAccessKeys: 5,
    maxFileSizeBytes: 1 * GIB,
    isActive: true,
  },
  {
    id: '55555555-5555-4555-8555-555555555555',
    code: 'pro',
    name: 'Pro',
    maxStorageBytes: 50 * GIB,
    maxBuckets: 20,
    maxAccessKeys: 20,
    maxFileSizeBytes: 5 * GIB,
    isActive: true,
  },
];

const SAMPLE_SYSTEM_STATS: AdminSystemStatsDto = {
  clusterHealthy: true,
  rustfsHealthy: true,
  redisHealthy: true,
  totalUsedBytes: 18 * GIB,
  totalAllocatedQuotaBytes: 40 * GIB,
  totalEffectiveLimitBytes: 100 * GIB,
  totalBuckets: 7,
  publicBuckets: 2,
  totalTenants: 4,
  activeTenants: 3,
  suspendedTenants: 1,
  pendingTenants: 0,
  overQuotaTenants: 0,
};

const SAMPLE_TENANT_ADMIN_SELF: TenantSummaryDto = {
  id: SAMPLE_ADMIN_ME.id,
  email: SAMPLE_ADMIN_ME.email,
  fullName: SAMPLE_ADMIN_ME.fullName,
  role: 'super_admin',
  status: 'active',
  planId: '55555555-5555-4555-8555-555555555555',
  planCode: 'pro',
  planName: 'Pro',
  customStorageBytes: null,
  effectiveStorageLimitBytes: 50 * GIB,
  usedBytes: 1 * GIB,
  allocatedQuotaBytes: 5 * GIB,
  activeBucketCount: 1,
  isOverQuota: false,
  rustfsIamUser: 'u0000001',
  bucketPrefix: 'u0000001-',
  iamProvisionedAt: '2026-10-01T00:05:00.000Z',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-11-22T00:00:00.000Z',
};

const SAMPLE_TENANT_TARGET: TenantSummaryDto = {
  id: SAMPLE_USER_ME.id,
  email: SAMPLE_USER_ME.email,
  fullName: SAMPLE_USER_ME.fullName,
  role: 'user',
  status: 'active',
  planId: '44444444-4444-4444-8444-444444444444',
  planCode: 'starter',
  planName: 'Starter',
  customStorageBytes: null,
  effectiveStorageLimitBytes: 10 * GIB,
  usedBytes: 4 * GIB,
  allocatedQuotaBytes: 10 * GIB,
  activeBucketCount: 2,
  isOverQuota: false,
  rustfsIamUser: 'u1a2b3c4',
  bucketPrefix: 'u1a2b3c4-',
  iamProvisionedAt: '2026-11-01T00:05:00.000Z',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-22T00:00:00.000Z',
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

describe('Task 13: Access Keys UI & Super Admin Portal Screens', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    replaceMock.mockReset();
    pushMock.mockReset();
    prefetchMock.mockReset();
    mockPathname = '/access-keys';
    setAccessToken('valid-test-jwt', false);
  });

  afterEach(() => {
    cleanup();
    clearAccessToken(false);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('CreateKeyModal sends identical Idempotency-Key on rapid double-submit and rotates key only when inputs change after error', async () => {
    const seenIdempotencyKeys: string[] = [];
    let callIndex = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/access-keys` && init?.method === 'POST') {
        const headers = new Headers(init.headers);
        seenIdempotencyKeys.push(headers.get('Idempotency-Key') ?? '');
        callIndex += 1;

        // Simulate rapid double-submit both failing transiently, then retry succeeding after input edit
        if (callIndex <= 2) {
          return jsonResponse(502, {
            error: { code: 'STORAGE_UNAVAILABLE', message: 'RustFS temporary timeout' },
          });
        }

        const created: CreateAccessKeyResponseDto = {
          key: SAMPLE_KEY_ACTIVE,
          secretAccessKey: 'rfs_secret_once_9876543210abcdef',
        };
        return jsonResponse(201, created);
      }
      return jsonResponse(200, { data: [], nextCursor: null });
    }) as typeof fetch;

    const onClose = vi.fn();
    const onCreated = vi.fn();
    const { QueryOnlyWrapper } = createQueryWrapper();

    render(
      <QueryOnlyWrapper>
        <CreateKeyModal
          open={true}
          onClose={onClose}
          buckets={[SAMPLE_BUCKET]}
          onCreated={onCreated}
        />
      </QueryOnlyWrapper>,
    );

    const nameInput = screen.getByLabelText(/Tên gợi nhớ/i);
    fireEvent.change(nameInput, { target: { value: 'CI Upload Worker' } });

    const dialog = screen.getByRole('dialog');
    const form = dialog.querySelector('form');
    expect(form).not.toBeNull();

    // Rapid synchronous double-submit before pending state disables button
    await act(async () => {
      if (form) {
        fireEvent.submit(form);
        fireEvent.submit(form);
      }
    });

    expect(seenIdempotencyKeys.length).toBeGreaterThanOrEqual(1);
    const firstKey = seenIdempotencyKeys[0];
    expect(firstKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    for (const key of seenIdempotencyKeys) {
      expect(key).toBe(firstKey);
    }

    expect(await screen.findByText(/RustFS temporary timeout/i)).toBeDefined();

    // Change input after error -> rotates Idempotency-Key
    fireEvent.change(nameInput, { target: { value: 'CI Upload Worker v2' } });
    const submitBtn = screen.getByRole('button', { name: /Tạo khóa/i });
    await act(async () => {
      fireEvent.click(submitBtn);
    });

    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    const rotatedKey = seenIdempotencyKeys[seenIdempotencyKeys.length - 1];
    expect(rotatedKey).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(rotatedKey).not.toBe(firstKey);
  });

  it('OneTimeSecretModal and AccessKeysPage wipe secretAccessKey from DOM immediately on close and support search + key revocation', async () => {
    const standaloneClose = vi.fn();
    render(
      <OneTimeSecretModal
        open={true}
        accessKeyId="RFSK_STANDALONE123"
        secretAccessKey="super-sensitive-secret-value-xyz"
        onClose={standaloneClose}
      />,
    );

    expect(screen.getByText('super-sensitive-secret-value-xyz')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /Tôi đã lưu an toàn/i }));
    expect(standaloneClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('super-sensitive-secret-value-xyz')).toBeNull();

    cleanup();

    // Integrated AccessKeysPage flow: create -> display one-time secret -> dismiss wipes secret -> search + revoke
    let revokedKeyId: string | null = null;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_USER_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, { data: [SAMPLE_BUCKET], nextCursor: null });
      }
      if (url === `${API_BASE_URL}/api/access-keys` && (!init?.method || init.method === 'GET')) {
        return jsonResponse(200, {
          data: [SAMPLE_KEY_ACTIVE, SAMPLE_KEY_REVOKED],
          nextCursor: null,
        });
      }
      if (url === `${API_BASE_URL}/api/access-keys` && init?.method === 'POST') {
        return jsonResponse(201, {
          key: {
            ...SAMPLE_KEY_ACTIVE,
            id: '77777777-7777-4777-8777-777777777777',
            name: 'CLI Deploy Key',
            accessKeyId: 'RFSK_NEWKEY9999',
          },
          secretAccessKey: 'integrated-one-time-secret-999',
        } satisfies CreateAccessKeyResponseDto);
      }
      if (
        url === `${API_BASE_URL}/api/access-keys/${SAMPLE_KEY_ACTIVE.id}` &&
        init?.method === 'DELETE'
      ) {
        revokedKeyId = SAMPLE_KEY_ACTIVE.id;
        return jsonResponse(200, { ok: true });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createQueryWrapper();
    render(
      <FullAppWrapper>
        <SearchHarness />
        <AccessKeysPage />
      </FullAppWrapper>,
    );

    expect(await screen.findByText('CI Upload Worker')).toBeDefined();
    expect(screen.getByText('Legacy Backup Reader')).toBeDefined();
    expect(screen.getByText('u1a2b3c4-media-prod')).toBeDefined();
    expect(screen.getByText('Tất cả bucket của tôi')).toBeDefined();

    // Global search live filtering
    const searchInput = screen.getByLabelText('Test global search');
    fireEvent.change(searchInput, { target: { value: 'Legacy' } });
    expect(screen.queryByText('CI Upload Worker')).toBeNull();
    expect(screen.getByText('Legacy Backup Reader')).toBeDefined();
    fireEvent.change(searchInput, { target: { value: '' } });

    // Create key -> OneTimeSecretModal opens -> dismiss wipes secretAccessKey
    fireEvent.click(screen.getByRole('button', { name: /Tạo Access Key/i }));
    fireEvent.change(screen.getByLabelText(/Tên gợi nhớ/i), {
      target: { value: 'CLI Deploy Key' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Tạo khóa/i }));
    });

    expect(await screen.findByText('integrated-one-time-secret-999')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: /Tôi đã lưu an toàn/i }));
    expect(screen.queryByText('integrated-one-time-secret-999')).toBeNull();

    // Revoke active key
    fireEvent.click(
      screen.getByRole('button', { name: `Thu hồi khóa ${SAMPLE_KEY_ACTIVE.accessKeyId}` }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Xác nhận thu hồi/i }));
    });
    await waitFor(() => {
      expect(revokedKeyId).toBe(SAMPLE_KEY_ACTIVE.id);
    });
  });

  it('PortalLayout enforces requireAdmin on /system (redirects unauthenticated to /login, non-super_admin to /overview, and renders SystemPage for super_admin)', async () => {
    mockPathname = '/system';
    // 1) Non-admin user -> redirected to /overview, admin content never mounted
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_USER_ME);
      }
      return jsonResponse(403, {});
    }) as typeof fetch;

    const { FullAppWrapper: UserWrapper } = createQueryWrapper();
    render(
      <UserWrapper>
        <PortalLayout>
          <div>Secret Admin Area</div>
        </PortalLayout>
      </UserWrapper>,
    );

    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/overview');
    });
    expect(screen.queryByText('Secret Admin Area')).toBeNull();

    cleanup();
    replaceMock.mockReset();

    // 2) Unauthenticated user -> redirected to /login
    clearAccessToken(false);
    globalThis.fetch = vi.fn(async () => jsonResponse(401, {})) as typeof fetch;
    const { FullAppWrapper: UnauthWrapper } = createQueryWrapper();
    render(
      <UnauthWrapper>
        <PortalLayout>
          <div>Secret Admin Area</div>
        </PortalLayout>
      </UnauthWrapper>,
    );

    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/login');
    });

    cleanup();
    setAccessToken('admin-jwt', false);

    // 3) super_admin -> renders SystemPage stats
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ADMIN_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/admin/system`) {
        return jsonResponse(200, SAMPLE_SYSTEM_STATS);
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper: AdminWrapper } = createQueryWrapper();
    render(
      <AdminWrapper>
        <PortalLayout>
          <SystemPage />
        </PortalLayout>
      </AdminWrapper>,
    );

    expect(await screen.findByText(/Tổng quan cụm hệ thống/i)).toBeDefined();
    expect((await screen.findAllByText('Healthy')).length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(/18\.0 GB/i)).toBeDefined();
    expect(screen.getByText(/2 Public Read/i)).toBeDefined();
  });

  it('TenantsPage disables self-suspend, updates tenant quota with customStorageBytes + autoRebalance, suspends target tenant, and supports AuditLogsPage cursor pagination + action filter', async () => {
    let patchedQuotaBody: unknown = null;
    let suspendedUserId: string | null = null;
    const seenAuditUrls: string[] = [];

    const auditPage1: PaginatedResponse<AuditLogDto> = {
      data: [
        {
          id: '102',
          actorUserId: SAMPLE_ADMIN_ME.id,
          targetUserId: SAMPLE_USER_ME.id,
          action: 'admin.tenant_quota_update',
          resourceType: 'user',
          resourceId: SAMPLE_USER_ME.id,
          metadata: {},
          ipAddress: '10.0.0.1',
          userAgent: 'Vitest',
          createdAt: '2026-11-22T07:00:00.000Z',
        },
      ],
      nextCursor: '102',
    };

    const auditPage2: PaginatedResponse<AuditLogDto> = {
      data: [
        {
          id: '98',
          actorUserId: SAMPLE_USER_ME.id,
          targetUserId: SAMPLE_USER_ME.id,
          action: 'key.create',
          resourceType: 'access_key',
          resourceId: SAMPLE_KEY_ACTIVE.id,
          metadata: { accessKeyId: SAMPLE_KEY_ACTIVE.accessKeyId },
          ipAddress: '10.0.0.2',
          userAgent: 'Vitest',
          createdAt: '2026-11-22T06:00:00.000Z',
        },
      ],
      nextCursor: null,
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ADMIN_ME);
      }
      if (url === `${API_BASE_URL}/api/admin/plans`) {
        return jsonResponse(200, SAMPLE_PLANS);
      }
      if (url.startsWith(`${API_BASE_URL}/api/admin/tenants`) && (!init?.method || init.method === 'GET')) {
        return jsonResponse(200, {
          data: [SAMPLE_TENANT_ADMIN_SELF, SAMPLE_TENANT_TARGET],
          nextCursor: null,
        });
      }
      if (
        url === `${API_BASE_URL}/api/admin/tenants/${SAMPLE_TENANT_TARGET.id}/quota` &&
        init?.method === 'PATCH'
      ) {
        patchedQuotaBody = JSON.parse(String(init.body));
        return jsonResponse(200, {
          ...SAMPLE_TENANT_TARGET,
          planId: SAMPLE_PLANS[1]?.id ?? SAMPLE_TENANT_TARGET.planId,
          customStorageBytes: 25 * GIB,
          effectiveStorageLimitBytes: 25 * GIB,
        });
      }
      if (
        url === `${API_BASE_URL}/api/admin/tenants/${SAMPLE_TENANT_TARGET.id}/suspend` &&
        init?.method === 'POST'
      ) {
        suspendedUserId = SAMPLE_TENANT_TARGET.id;
        return jsonResponse(200, { ...SAMPLE_TENANT_TARGET, status: 'suspended' });
      }
      if (url.startsWith(`${API_BASE_URL}/api/admin/audit-logs`)) {
        seenAuditUrls.push(url);
        const parsed = new URL(url);
        if (parsed.searchParams.get('action') === 'key.create') {
          return jsonResponse(200, auditPage2);
        }
        if (parsed.searchParams.get('cursor') === '102') {
          return jsonResponse(200, auditPage2);
        }
        return jsonResponse(200, auditPage1);
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createQueryWrapper();
    render(
      <FullAppWrapper>
        <TenantsPage />
      </FullAppWrapper>,
    );

    expect(await screen.findByText('Tenant One')).toBeDefined();
    expect(screen.getByText('Super Admin')).toBeDefined();

    // Self-suspend button must be disabled for current super_admin
    const selfSuspendBtn = screen.getByRole('button', {
      name: `Khóa tài khoản ${SAMPLE_TENANT_ADMIN_SELF.email}`,
    }) as HTMLButtonElement;
    expect(selfSuspendBtn.disabled).toBe(true);

    // Edit target tenant quota with Pro plan + customStorageBytes (25 GB) + autoRebalance
    fireEvent.click(
      screen.getByRole('button', { name: `Chỉnh quota ${SAMPLE_TENANT_TARGET.email}` }),
    );

    const planSelect = await screen.findByLabelText(/Gói dịch vụ/i);
    expect(planSelect.getAttribute('aria-haspopup')).toBe('listbox');
    fireEvent.click(planSelect);
    fireEvent.click(screen.getByRole('option', { name: /Pro —/i }));

    const customQuotaToggle = screen.getByLabelText(/Ghi đè dung lượng tùy chỉnh/i);
    fireEvent.click(customQuotaToggle);

    const customAmountInput = screen.getByLabelText(/Dung lượng tùy chỉnh mới/i);
    fireEvent.change(customAmountInput, { target: { value: '25' } });

    const autoRebalanceCheckbox = screen.getByLabelText(/Tự động cân bằng lại/i);
    fireEvent.click(autoRebalanceCheckbox);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Lưu thay đổi/i }));
    });

    await waitFor(() => {
      expect(patchedQuotaBody).toEqual({
        planId: '55555555-5555-4555-8555-555555555555',
        customStorageBytes: 25 * GIB,
        autoRebalance: true,
      });
    });

    // Suspend target tenant via confirmation dialog
    fireEvent.click(
      screen.getByRole('button', { name: `Khóa tài khoản ${SAMPLE_TENANT_TARGET.email}` }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Xác nhận khóa tài khoản/i }));
    });
    await waitFor(() => {
      expect(suspendedUserId).toBe(SAMPLE_TENANT_TARGET.id);
    });

    cleanup();

    // AuditLogsPage cursor pagination + action filter
    const { FullAppWrapper: AuditWrapper } = createQueryWrapper();
    render(
      <AuditWrapper>
        <AuditLogsPage />
      </AuditWrapper>,
    );

    expect(await screen.findByText('#102')).toBeDefined();
    expect(screen.queryByText('#98')).toBeNull();

    // Advance to Page 2 via cursor=102 (replaces Page 1 rows instead of infinite append)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Trang sau' }));
    });
    expect(await screen.findByText('#98')).toBeDefined();
    expect(screen.queryByText('#102')).toBeNull();
    expect(seenAuditUrls.some((u) => u.includes('cursor=102'))).toBe(true);

    // Filter by action=key.create via searchable M3Select
    const actionSelect = screen.getByLabelText(/Lọc theo hành động/i);
    await act(async () => {
      fireEvent.click(actionSelect);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: 'key.create' }));
    });
    await waitFor(() => {
      expect(seenAuditUrls.some((u) => u.includes('action=key.create'))).toBe(true);
    });
  });

  it('preserves 201 secretAccessKey if duplicate submit returns 409 CONFLICT, clears customStorageBytes to null, unsuspends tenant, and paginates tenants by cursor', async () => {
    let callNumber = 0;
    const onCreated = vi.fn();
    const onClose = vi.fn();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/access-keys` && init?.method === 'POST') {
        callNumber += 1;
        if (callNumber === 1) {
          return jsonResponse(201, {
            key: SAMPLE_KEY_ACTIVE,
            secretAccessKey: 'preserved-secret-from-first-post',
          } satisfies CreateAccessKeyResponseDto);
        }
        return jsonResponse(409, {
          error: { code: 'CONFLICT', message: 'Duplicate access key creation request' },
        });
      }
      return jsonResponse(200, {});
    }) as typeof fetch;

    const { QueryOnlyWrapper } = createQueryWrapper();
    render(
      <QueryOnlyWrapper>
        <CreateKeyModal
          open={true}
          onClose={onClose}
          buckets={[SAMPLE_BUCKET]}
          onCreated={onCreated}
        />
      </QueryOnlyWrapper>,
    );

    fireEvent.change(screen.getByLabelText(/Tên gợi nhớ/i), {
      target: { value: 'Idempotent Key' },
    });
    const form = screen.getByRole('dialog').querySelector('form');
    await act(async () => {
      if (form) {
        fireEvent.submit(form);
        fireEvent.submit(form);
      }
    });

    await waitFor(() => {
      expect(onCreated).toHaveBeenCalledWith(
        expect.objectContaining({ secretAccessKey: 'preserved-secret-from-first-post' }),
      );
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    cleanup();

    // Tenants cursor pagination + clear customStorageBytes -> null + unsuspend
    const seenTenantUrls: string[] = [];
    let clearedQuotaBody: unknown = null;
    let unsuspendedId: string | null = null;

    const suspendedCustomTenant: TenantSummaryDto = {
      ...SAMPLE_TENANT_TARGET,
      status: 'suspended',
      customStorageBytes: 30 * GIB,
      effectiveStorageLimitBytes: 30 * GIB,
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ADMIN_ME);
      }
      if (url === `${API_BASE_URL}/api/admin/plans`) {
        return jsonResponse(200, SAMPLE_PLANS);
      }
      if (
        url.startsWith(`${API_BASE_URL}/api/admin/tenants`) &&
        (!init?.method || init.method === 'GET')
      ) {
        seenTenantUrls.push(url);
        const parsed = new URL(url);
        if (parsed.searchParams.get('cursor') === 'tenant-cursor-1') {
          return jsonResponse(200, {
            data: [suspendedCustomTenant],
            nextCursor: null,
          });
        }
        return jsonResponse(200, {
          data: [SAMPLE_TENANT_ADMIN_SELF],
          nextCursor: 'tenant-cursor-1',
        });
      }
      if (
        url === `${API_BASE_URL}/api/admin/tenants/${suspendedCustomTenant.id}/quota` &&
        init?.method === 'PATCH'
      ) {
        clearedQuotaBody = JSON.parse(String(init.body));
        return jsonResponse(200, {
          ...suspendedCustomTenant,
          customStorageBytes: null,
          effectiveStorageLimitBytes: 10 * GIB,
        });
      }
      if (
        url === `${API_BASE_URL}/api/admin/tenants/${suspendedCustomTenant.id}/unsuspend` &&
        init?.method === 'POST'
      ) {
        unsuspendedId = suspendedCustomTenant.id;
        return jsonResponse(200, { ...suspendedCustomTenant, status: 'active' });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createQueryWrapper();
    render(
      <FullAppWrapper>
        <TenantsPage />
      </FullAppWrapper>,
    );

    expect(await screen.findByText('Super Admin')).toBeDefined();
    expect(screen.queryByText('Tenant One')).toBeNull();

    // Advance to Page 2 of tenants via real mouseEnter (prefetch) -> click while cursor request is still in-flight!
    let resolvePage2!: (res: Response) => void;
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('cursor=tenant-cursor-1')) {
        seenTenantUrls.push(url);
        return new Promise<Response>((resolve) => {
          resolvePage2 = resolve;
        });
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const nextPageBtn = screen.getByRole('button', { name: 'Trang sau' }) as HTMLButtonElement;
    // 1) Hover triggers silent prefetch — button must NOT become disabled even after TanStack Query flips isFetchingNextPage!
    await act(async () => {
      fireEvent.mouseEnter(nextPageBtn);
      await new Promise((r) => setTimeout(r, 15));
    });
    expect(nextPageBtn.disabled).toBe(false);

    // 2) User clicks while the prefetched cursor request is still in-flight
    await act(async () => {
      fireEvent.click(nextPageBtn);
    });
    expect(seenTenantUrls.filter((u) => u.includes('cursor=tenant-cursor-1'))).toHaveLength(1);

    // 3) Once in-flight prefetch resolves, screen automatically advances to Page 2
    await act(async () => {
      resolvePage2(
        jsonResponse(200, {
          data: [suspendedCustomTenant],
          nextCursor: null,
        }),
      );
    });
    globalThis.fetch = origFetch;

    expect(await screen.findByText('Tenant One')).toBeDefined();
    expect(screen.queryByText('Super Admin')).toBeNull();
    expect(seenTenantUrls.some((u) => u.includes('cursor=tenant-cursor-1'))).toBe(true);

    // Clear customStorageBytes override back to null
    fireEvent.click(
      screen.getByRole('button', { name: `Chỉnh quota ${suspendedCustomTenant.email}` }),
    );
    const customToggle = await screen.findByLabelText(/Ghi đè dung lượng tùy chỉnh/i);
    fireEvent.click(customToggle);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Lưu thay đổi/i }));
    });
    await waitFor(() => {
      expect(clearedQuotaBody).toEqual({
        planId: suspendedCustomTenant.planId,
        customStorageBytes: null,
        autoRebalance: false,
      });
    });

    // Unsuspend suspended tenant
    fireEvent.click(
      screen.getByRole('button', { name: `Mở khóa tài khoản ${suspendedCustomTenant.email}` }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Xác nhận mở khóa/i }));
    });
    await waitFor(() => {
      expect(unsuspendedId).toBe(suspendedCustomTenant.id);
    });
  });
});
