'use client';

import type { PaginatedResponse, PlanDto, TenantSummaryDto } from '@rustfs-cloud/shared';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  AlertTriangle,
  Ban,
  CheckCircle2,
  Loader2,
  Search,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { QuotaBar } from '@/components/quota-bar';
import { SkeletonRow } from '@/components/skeleton-row';
import { TablePagination } from '@/components/table-pagination';
import { M3Dialog } from '@/features/buckets/m3-dialog';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { formatBytes } from '@/lib/formatters';
import { useGlobalSearch } from '@/lib/ui-context';
import { TenantQuotaModal } from './tenant-quota-modal';

interface TenantStatusModalProps {
  open: boolean;
  tenant: TenantSummaryDto | null;
  onClose: () => void;
}

function TenantStatusModal({ open, tenant, onClose }: TenantStatusModalProps) {
  const queryClient = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open && tenant) {
      setServerError(null);
    }
  }, [open, tenant]);

  const toggleMutation = useMutation({
    mutationFn: async (payload: { userId: string; action: 'suspend' | 'unsuspend' }) => {
      return apiFetch<TenantSummaryDto>(
        `/api/admin/tenants/${payload.userId}/${payload.action}`,
        {
          method: 'POST',
        },
      );
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['/api/admin/tenants'] }),
        queryClient.invalidateQueries({ queryKey: ['/api/admin/system'] }),
        queryClient.invalidateQueries({ queryKey: ['/api/admin/audit-logs'] }),
      ]);
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiClientError) {
        setServerError(err.message);
      } else {
        setServerError('Không thể cập nhật trạng thái tài khoản Tenant lúc này.');
      }
    },
  });

  if (!tenant) {
    return null;
  }

  const isSuspended = tenant.status === 'suspended';
  const nextAction = isSuspended ? 'unsuspend' : 'suspend';

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      busy={toggleMutation.isPending}
      title={isSuspended ? 'Mở khóa tài khoản Tenant?' : 'Khóa tài khoản Tenant ngay lập tức?'}
      subtitle={`${tenant.fullName} (${tenant.email})`}
    >
      {isSuspended ? (
        <div
          className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5"
          style={{ backgroundColor: 'var(--md-surface-low)' }}
        >
          <CheckCircle2
            className="w-4 h-4 mt-0.5 shrink-0"
            style={{ color: 'var(--md-success)' }}
            aria-hidden="true"
          />
          <span>
            Hệ thống sẽ mở lại tài khoản IAM{' '}
            <code className="font-mono-tech font-semibold">{tenant.rustfsIamUser}</code> và khôi
            phục quyền truy cập theo prefix{' '}
            <code className="font-mono-tech">{tenant.bucketPrefix}*</code>. Các bucket từng bật
            Public Read vẫn được giữ ở chế độ <strong>Private</strong> để đảm bảo an toàn.
          </span>
        </div>
      ) : (
        <div
          role="alert"
          className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-warning"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-semibold">Tác động khóa 3 lớp (Full Tenant Suspension)</p>
            <p>
              1) Thu hồi toàn bộ phiên đăng nhập &amp; chặn JWT trong 15 phút; 2) Vô hiệu hóa IAM{' '}
              <code className="font-mono-tech font-semibold">{tenant.rustfsIamUser}</code> cùng toàn
              bộ Access Keys con; 3) Gỡ chính sách Public Read và bật lại Public Access Block trên
              mọi bucket của người dùng này.
            </p>
          </div>
        </div>
      )}

      {serverError && (
        <div role="alert" className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{serverError}</span>
        </div>
      )}

      <div className="pt-1 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          disabled={toggleMutation.isPending}
          className="md-btn-outlined min-h-11 px-4 py-2 text-xs"
        >
          Hủy
        </button>
        <button
          type="button"
          disabled={toggleMutation.isPending}
          onClick={() => {
            setServerError(null);
            toggleMutation.mutate({
              userId: tenant.id,
              action: nextAction,
            });
          }}
          className="md-btn-primary min-h-11 px-4 py-2 text-xs inline-flex items-center justify-center gap-1.5"
          style={
            isSuspended
              ? undefined
              : {
                  backgroundColor: 'var(--md-error)',
                  color: 'var(--md-on-error)',
                }
          }
        >
          {toggleMutation.isPending && (
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          )}
          <span>
            {toggleMutation.isPending
              ? 'Đang xử lý...'
              : isSuspended
                ? 'Xác nhận mở khóa'
                : 'Xác nhận khóa tài khoản'}
          </span>
        </button>
      </div>
    </M3Dialog>
  );
}

export function TenantsScreen() {
  const { user, isAuthenticated, isLoading: authLoading } = useAuth();
  const { searchQuery, setSearchQuery } = useGlobalSearch();
  const isSuperAdmin = isAuthenticated && user?.role === 'super_admin';

  const [quotaTarget, setQuotaTarget] = useState<TenantSummaryDto | null>(null);
  const [statusTarget, setStatusTarget] = useState<TenantSummaryDto | null>(null);
  const [pageSize, setPageSize] = useState(10);
  const [currentPage, setCurrentPage] = useState(1);
  const [isAdvancingPage, setIsAdvancingPage] = useState(false);
  const nextPagePromiseRef = useRef<ReturnType<typeof tenantsQuery.fetchNextPage> | null>(null);

  const trimmedSearch = searchQuery.trim();

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset to page 1 when search or page size changes
  useEffect(() => {
    nextPagePromiseRef.current = null;
    setIsAdvancingPage(false);
    setCurrentPage(1);
  }, [trimmedSearch, pageSize]);

  const plansQuery = useQuery({
    queryKey: ['/api/admin/plans'],
    queryFn: () => apiFetch<PlanDto[]>('/api/admin/plans'),
    enabled: isSuperAdmin,
  });

  const tenantsQuery = useInfiniteQuery({
    queryKey: ['/api/admin/tenants', trimmedSearch, pageSize],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams();
      params.set('limit', String(pageSize));
      if (pageParam) {
        params.set('cursor', pageParam);
      }
      if (trimmedSearch) {
        params.set('search', trimmedSearch.slice(0, 120));
      }
      const qs = params.toString();
      return apiFetch<PaginatedResponse<TenantSummaryDto>>(`/api/admin/tenants?${qs}`);
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: isSuperAdmin,
  });

  const pages = tenantsQuery.data?.pages ?? [];
  const safePage = pages.length > 0 ? Math.min(Math.max(1, currentPage), pages.length) : 1;
  const tenants = pages[safePage - 1]?.data ?? [];
  const totalLoadedTenants = pages.reduce((sum, p) => sum + p.data.length, 0);
  const priorTenantsCount = pages.slice(0, safePage - 1).reduce((sum, p) => sum + p.data.length, 0);
  const plans = plansQuery.data ?? [];

  function ensureNextTenantsPage() {
    if (nextPagePromiseRef.current) {
      return nextPagePromiseRef.current;
    }
    const req = tenantsQuery.fetchNextPage().finally(() => {
      if (nextPagePromiseRef.current === req) {
        nextPagePromiseRef.current = null;
      }
    });
    nextPagePromiseRef.current = req;
    return req;
  }

  return (
    <div className="space-y-5 max-w-6xl mx-auto min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">Quản lý Tenants &amp; Hạn mức</h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--md-on-surface-variant)' }}>
            Điều chỉnh gói lưu trữ, custom_storage_bytes, tự động cân bằng Hard Quota hoặc khóa IAM
            ngay lập tức.
          </p>
        </div>

        <div className="relative w-full sm:w-72">
          <label htmlFor="tenants-search-input" className="sr-only">
            Tìm kiếm Tenant theo email, tên hoặc IAM user
          </label>
          <Search
            className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: 'var(--md-on-surface-variant)' }}
            aria-hidden="true"
          />
          <input
            id="tenants-search-input"
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Tìm email, tên, IAM user..."
            className="md-input w-full min-h-10 pl-10 pr-9 py-2 text-xs rounded-full"
          />
          {searchQuery && (
            <button
              type="button"
              onClick={() => setSearchQuery('')}
              aria-label="Xóa tìm kiếm Tenant"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-full hover:bg-[var(--md-surface-container)]"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      {tenantsQuery.isError && (
        <div role="alert" className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>Không thể tải danh sách Tenants. Vui lòng thử lại.</span>
        </div>
      )}

      <div className="md-card overflow-hidden min-w-0">
        {authLoading || tenantsQuery.isLoading ? (
          <SkeletonRow count={4} columns={5} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-sm">
              <thead>
                <tr
                  className="text-xs"
                  style={{
                    backgroundColor: 'var(--md-surface-low)',
                    color: 'var(--md-on-surface-variant)',
                    borderBottom: '1px solid var(--md-outline-variant)',
                  }}
                >
                  <th className="py-3 px-4 font-medium">Tenant / IAM User</th>
                  <th className="py-3 px-4 font-medium">Gói</th>
                  <th className="py-3 px-4 font-medium">Dung lượng</th>
                  <th className="py-3 px-4 font-medium">Trạng thái</th>
                  <th className="py-3 px-4 font-medium text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {tenants.length > 0 ? (
                  tenants.map((tenant) => {
                    const isSelf = user?.id === tenant.id;
                    const isSuspended = tenant.status === 'suspended';
                    const statusChipClass =
                      tenant.status === 'active'
                        ? 'chip-success'
                        : tenant.status === 'pending'
                          ? 'chip-warning'
                          : 'chip-error';

                    return (
                      <tr key={tenant.id} className="md-row">
                        <td className="py-3.5 px-4 min-w-[220px]">
                          <div className="flex flex-wrap items-center gap-1.5 text-xs font-medium">
                            <span>{tenant.fullName}</span>
                            <span style={{ color: 'var(--md-on-surface-variant)' }}>
                              ({tenant.email})
                            </span>
                            {tenant.role === 'super_admin' && (
                              <span className="text-[10px] px-2 py-0.5 rounded-full chip-primary">
                                Admin
                              </span>
                            )}
                          </div>
                          <div
                            className="font-mono-tech text-[11px] mt-0.5 tabular-nums"
                            style={{ color: 'var(--md-on-surface-variant)' }}
                          >
                            {tenant.rustfsIamUser} • {tenant.activeBucketCount} buckets
                          </div>
                        </td>

                        <td className="py-3.5 px-4 whitespace-nowrap">
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="text-[11px] px-2.5 py-0.5 rounded-full chip-neutral">
                              {tenant.planName}
                            </span>
                            {tenant.customStorageBytes !== null && (
                              <span className="text-[10px] px-2 py-0.5 rounded-full chip-primary">
                                Custom
                              </span>
                            )}
                          </div>
                        </td>

                        <td className="py-3.5 px-4 min-w-[190px]">
                          <div className="flex items-center justify-between gap-2 text-xs font-mono-tech tabular-nums mb-1">
                            <span>
                              {formatBytes(tenant.usedBytes)} /{' '}
                              {formatBytes(tenant.effectiveStorageLimitBytes)}
                            </span>
                            {tenant.isOverQuota && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded-full chip-error font-sans font-medium">
                                Over Quota
                              </span>
                            )}
                          </div>
                          <QuotaBar
                            usedBytes={tenant.usedBytes}
                            limitBytes={tenant.effectiveStorageLimitBytes}
                            showDetails={false}
                          />
                        </td>

                        <td className="py-3.5 px-4 whitespace-nowrap">
                          <span
                            className={`text-[11px] px-2.5 py-0.5 rounded-full font-medium ${statusChipClass}`}
                          >
                            {tenant.status}
                          </span>
                        </td>

                        <td className="py-3.5 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => setQuotaTarget(tenant)}
                              aria-label={`Chỉnh quota ${tenant.email}`}
                              className="md-btn-tonal min-h-9 px-3 py-1.5 text-xs inline-flex items-center gap-1"
                            >
                              <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Chỉnh Quota</span>
                            </button>

                            <button
                              type="button"
                              disabled={!isSuspended && isSelf}
                              onClick={() => setStatusTarget(tenant)}
                              aria-label={
                                isSuspended
                                  ? `Mở khóa tài khoản ${tenant.email}`
                                  : `Khóa tài khoản ${tenant.email}`
                              }
                              title={
                                !isSuspended && isSelf
                                  ? 'Không thể tự khóa tài khoản Super Admin của chính mình'
                                  : undefined
                              }
                              className="md-btn-outlined min-h-9 px-3 py-1.5 text-xs inline-flex items-center gap-1"
                              style={
                                isSuspended
                                  ? { color: 'var(--md-success)' }
                                  : { color: 'var(--md-error)' }
                              }
                            >
                              {isSuspended ? (
                                <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                              ) : (
                                <Ban className="w-3.5 h-3.5" aria-hidden="true" />
                              )}
                              <span>{isSuspended ? 'Mở khóa' : 'Khóa'}</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                ) : (
                  <tr>
                    <td
                      colSpan={5}
                      className="py-10 px-4 text-center text-xs"
                      style={{ color: 'var(--md-on-surface-variant)' }}
                    >
                      {trimmedSearch
                        ? 'Không tìm thấy Tenant phù hợp với từ khóa tìm kiếm.'
                        : 'Chưa có dữ liệu Tenant nào.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {!authLoading && !tenantsQuery.isLoading && totalLoadedTenants > 0 && (
          <TablePagination
            currentPage={safePage}
            totalItems={totalLoadedTenants}
            pageSize={pageSize}
            totalPagesOverride={pages.length}
            rangeStartOverride={tenants.length > 0 ? priorTenantsCount + 1 : 0}
            rangeEndOverride={priorTenantsCount + tenants.length}
            hasMoreServerPages={tenantsQuery.hasNextPage}
            isLoadingNextPage={isAdvancingPage}
            onPageChange={setCurrentPage}
            onPageSizeChange={(nextSize) => {
              setPageSize(nextSize);
              setCurrentPage(1);
            }}
            onLoadNextServerPage={() => {
              if (isAdvancingPage) {
                return;
              }
              setIsAdvancingPage(true);
              void ensureNextTenantsPage()
                .then((res) => {
                  const nextCount = res.data?.pages.length ?? pages.length;
                  setCurrentPage(nextCount);
                })
                .finally(() => {
                  setIsAdvancingPage(false);
                });
            }}
            onPrefetchNextServerPage={() => {
              if (tenantsQuery.hasNextPage && !tenantsQuery.isFetchingNextPage) {
                void ensureNextTenantsPage();
              }
            }}
          />
        )}
      </div>

      <TenantQuotaModal
        open={quotaTarget !== null}
        onClose={() => setQuotaTarget(null)}
        tenant={quotaTarget}
        plans={plans}
      />

      <TenantStatusModal
        open={statusTarget !== null}
        tenant={statusTarget}
        onClose={() => setStatusTarget(null)}
      />
    </div>
  );
}
