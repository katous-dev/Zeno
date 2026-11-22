'use client';

import type { AuditLogDto, PaginatedResponse } from '@rustfs-cloud/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { AlertCircle, Filter, RefreshCw } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { M3Select } from '@/components/m3-select';
import { SkeletonRow } from '@/components/skeleton-row';
import { TablePagination } from '@/components/table-pagination';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { formatDateTime } from '@/lib/formatters';
import { useGlobalSearch } from '@/lib/ui-context';

const AUDIT_ACTION_OPTIONS = [
  { value: '', label: 'Tất cả hành động' },
  { value: 'key.create', label: 'key.create' },
  { value: 'key.revoke', label: 'key.revoke' },
  { value: 'bucket.create', label: 'bucket.create' },
  { value: 'bucket.update_quota', label: 'bucket.update_quota' },
  { value: 'bucket.update_public_access', label: 'bucket.update_public_access' },
  { value: 'bucket.empty', label: 'bucket.empty' },
  { value: 'bucket.delete', label: 'bucket.delete' },
  { value: 'object.presign_put', label: 'object.presign_put' },
  { value: 'object.multipart_complete', label: 'object.multipart_complete' },
  { value: 'object.folder_create', label: 'object.folder_create' },
  { value: 'object.delete', label: 'object.delete' },
  { value: 'admin.tenant_quota_update', label: 'admin.tenant_quota_update' },
  { value: 'admin.tenant_suspend', label: 'admin.tenant_suspend' },
  { value: 'admin.tenant_unsuspend', label: 'admin.tenant_unsuspend' },
  { value: 'auth.token_reuse_detected', label: 'auth.token_reuse_detected' },
  { value: '__custom__', label: 'Tùy chỉnh mã hành động...' },
] as const;

function formatResourceSummary(entry: AuditLogDto): string {
  const meta = entry.metadata ?? {};
  if (typeof meta.accessKeyId === 'string') {
    return meta.accessKeyId;
  }
  if (typeof meta.rustfsBucketName === 'string') {
    return meta.rustfsBucketName;
  }
  if (typeof meta.rustfsIamUser === 'string') {
    return meta.rustfsIamUser;
  }
  if (typeof meta.key === 'string') {
    return meta.key;
  }
  if (entry.resourceId) {
    return `${entry.resourceType}:${entry.resourceId}`;
  }
  return entry.resourceType;
}

export function AuditLogsScreen() {
  const { user, isAuthenticated, isLoading: authLoading } = useAuth();
  const { searchQuery } = useGlobalSearch();
  const isSuperAdmin = isAuthenticated && user?.role === 'super_admin';

  const [selectedAction, setSelectedAction] = useState('');
  const [customAction, setCustomAction] = useState('');
  const [pageSize, setPageSize] = useState(10);
  const [currentPage, setCurrentPage] = useState(1);
  const [isAdvancingPage, setIsAdvancingPage] = useState(false);
  const nextPagePromiseRef = useRef<ReturnType<typeof auditQuery.fetchNextPage> | null>(null);

  const effectiveAction =
    selectedAction === '__custom__' ? customAction.trim().slice(0, 64) : selectedAction;
  const trimmedSearch = searchQuery.trim().toLowerCase();

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset to page 1 when filter, search, or page size changes
  useEffect(() => {
    nextPagePromiseRef.current = null;
    setIsAdvancingPage(false);
    setCurrentPage(1);
  }, [effectiveAction, trimmedSearch, pageSize]);

  const auditQuery = useInfiniteQuery({
    queryKey: ['/api/admin/audit-logs', effectiveAction, pageSize],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams();
      params.set('limit', String(pageSize));
      if (pageParam) {
        params.set('cursor', pageParam);
      }
      if (effectiveAction) {
        params.set('action', effectiveAction);
      }
      const qs = params.toString();
      return apiFetch<PaginatedResponse<AuditLogDto>>(`/api/admin/audit-logs?${qs}`);
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: isSuperAdmin,
  });

  const pages = auditQuery.data?.pages ?? [];
  const allEntries = pages.flatMap((page) => page.data);

  const filteredEntries = useMemo(() => {
    if (!trimmedSearch) {
      return allEntries;
    }
    return allEntries.filter((entry) => {
      const summary = formatResourceSummary(entry).toLowerCase();
      return (
        entry.id.toLowerCase().includes(trimmedSearch) ||
        entry.action.toLowerCase().includes(trimmedSearch) ||
        (entry.actorUserId ?? '').toLowerCase().includes(trimmedSearch) ||
        (entry.targetUserId ?? '').toLowerCase().includes(trimmedSearch) ||
        entry.resourceType.toLowerCase().includes(trimmedSearch) ||
        (entry.resourceId ?? '').toLowerCase().includes(trimmedSearch) ||
        (entry.ipAddress ?? '').toLowerCase().includes(trimmedSearch) ||
        summary.includes(trimmedSearch)
      );
    });
  }, [allEntries, trimmedSearch]);

  const isClientFiltered = trimmedSearch.length > 0;
  const totalPages = isClientFiltered
    ? Math.max(1, Math.ceil(filteredEntries.length / pageSize))
    : Math.max(1, pages.length);
  const safePage = Math.min(Math.max(1, currentPage), totalPages);
  const displayedEntries = isClientFiltered
    ? filteredEntries.slice((safePage - 1) * pageSize, safePage * pageSize)
    : (pages[safePage - 1]?.data ?? []);
  const priorServerCount = isClientFiltered
    ? (safePage - 1) * pageSize
    : pages.slice(0, safePage - 1).reduce((sum, p) => sum + p.data.length, 0);

  function ensureNextAuditPage() {
    if (nextPagePromiseRef.current) {
      return nextPagePromiseRef.current;
    }
    const req = auditQuery.fetchNextPage().finally(() => {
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
          <h1 className="text-xl font-semibold tracking-tight">Nhật ký thao tác (Audit Logs)</h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--md-on-surface-variant)' }}>
            Truy vết mọi thao tác bảo mật, IAM Service Account, Bucket Policy và hạn mức trên toàn
            hệ thống.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5">
            <Filter
              className="w-3.5 h-3.5 shrink-0"
              style={{ color: 'var(--md-on-surface-variant)' }}
              aria-hidden="true"
            />
            <label htmlFor="audit-action-filter" className="sr-only">
              Lọc theo hành động
            </label>
            <M3Select
              id="audit-action-filter"
              ariaLabel="Lọc theo hành động"
              value={selectedAction}
              options={AUDIT_ACTION_OPTIONS}
              onValueChange={setSelectedAction}
              searchable={true}
              searchPlaceholder="Tìm mã hành động..."
              mono={true}
              className="min-w-[230px]"
            />
          </div>

          {selectedAction === '__custom__' && (
            <div>
              <label htmlFor="audit-custom-action" className="sr-only">
                Nhập mã hành động tùy chỉnh
              </label>
              <input
                id="audit-custom-action"
                type="text"
                maxLength={64}
                value={customAction}
                onChange={(e) => setCustomAction(e.target.value)}
                placeholder="vd: key.create"
                className="md-input min-h-10 px-3 py-2 text-xs font-mono-tech"
              />
            </div>
          )}

          <button
            type="button"
            disabled={auditQuery.isFetching}
            onClick={() => void auditQuery.refetch()}
            aria-label="Làm mới nhật ký thao tác"
            className="md-btn-outlined min-h-10 px-3.5 py-2 text-xs inline-flex items-center gap-1.5"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${auditQuery.isFetching && !auditQuery.isFetchingNextPage ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>Làm mới</span>
          </button>
        </div>
      </div>

      {auditQuery.isError && (
        <div role="alert" className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>Không thể tải nhật ký thao tác. Vui lòng thử lại.</span>
        </div>
      )}

      <div className="md-card overflow-hidden min-w-0">
        {authLoading || auditQuery.isLoading ? (
          <SkeletonRow count={5} columns={5} />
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
                  <th className="py-3 px-4 font-medium">ID</th>
                  <th className="py-3 px-4 font-medium">Hành động</th>
                  <th className="py-3 px-4 font-medium">Người thực hiện</th>
                  <th className="py-3 px-4 font-medium">Tài nguyên</th>
                  <th className="py-3 px-4 font-medium">Thời gian / IP</th>
                </tr>
              </thead>
              <tbody>
                {displayedEntries.length > 0 ? (
                  displayedEntries.map((entry) => {
                    const isAlertAction =
                      entry.action.includes('suspend') ||
                      entry.action.includes('reuse') ||
                      entry.action.includes('delete') ||
                      entry.action.includes('revoke');

                    return (
                      <tr key={entry.id} className="md-row">
                        <td
                          className="py-3 px-4 font-mono-tech text-xs tabular-nums whitespace-nowrap"
                          style={{ color: 'var(--md-on-surface-variant)' }}
                        >
                          #{entry.id}
                        </td>

                        <td className="py-3 px-4 whitespace-nowrap">
                          <span
                            className={`font-mono-tech text-[11px] px-2.5 py-0.5 rounded-full ${
                              isAlertAction ? 'chip-warning' : 'chip-neutral'
                            }`}
                          >
                            {entry.action}
                          </span>
                        </td>

                        <td className="py-3 px-4 font-mono-tech text-xs whitespace-nowrap">
                          {entry.actorUserId ?? 'system'}
                        </td>

                        <td className="py-3 px-4 font-mono-tech text-xs max-w-[260px] truncate">
                          {formatResourceSummary(entry)}
                        </td>

                        <td
                          className="py-3 px-4 text-xs tabular-nums whitespace-nowrap"
                          style={{ color: 'var(--md-on-surface-variant)' }}
                        >
                          {formatDateTime(entry.createdAt)}
                          {entry.ipAddress ? (
                            <>
                              {' '}
                              • <span className="font-mono-tech">{entry.ipAddress}</span>
                            </>
                          ) : null}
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
                      {searchQuery.trim() || effectiveAction
                        ? 'Không có bản ghi nhật ký phù hợp với bộ lọc hiện tại.'
                        : 'Chưa có bản ghi nhật ký nào.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {!authLoading && !auditQuery.isLoading && filteredEntries.length > 0 && (
          <TablePagination
            currentPage={safePage}
            totalItems={filteredEntries.length}
            pageSize={pageSize}
            totalPagesOverride={totalPages}
            rangeStartOverride={displayedEntries.length > 0 ? priorServerCount + 1 : 0}
            rangeEndOverride={priorServerCount + displayedEntries.length}
            hasMoreServerPages={auditQuery.hasNextPage}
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
              void ensureNextAuditPage()
                .then((res) => {
                  if (!isClientFiltered) {
                    const nextCount = res.data?.pages.length ?? pages.length;
                    setCurrentPage(nextCount);
                  } else {
                    setCurrentPage((prev) => prev + 1);
                  }
                })
                .finally(() => {
                  setIsAdvancingPage(false);
                });
            }}
            onPrefetchNextServerPage={() => {
              if (auditQuery.hasNextPage && !auditQuery.isFetchingNextPage) {
                void ensureNextAuditPage();
              }
            }}
          />
        )}
      </div>
    </div>
  );
}
