'use client';

import type { BucketDto, PaginatedResponse, StorageOverviewDto } from '@rustfs-cloud/shared';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  Check,
  Clapperboard,
  Copy,
  Eraser,
  FolderOpen,
  Globe,
  Lock,
  Plus,
  SlidersHorizontal,
  Trash2,
} from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { QuotaBar } from '@/components/quota-bar';
import { SkeletonRow } from '@/components/skeleton-row';
import { TablePagination, useClientPagination } from '@/components/table-pagination';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { formatBytes, formatDateTime } from '@/lib/formatters';
import { useGlobalSearch } from '@/lib/ui-context';
import { DeleteBucketModal, PublicAccessModal } from './bucket-confirm-modals';
import { BucketMediaSettingsDialog } from './bucket-media-settings-dialog';
import { BucketQuotaModal } from './bucket-quota-modal';
import { CreateBucketModal } from './create-bucket-modal';
import { EmptyBucketModal } from './empty-bucket-modal';

function CopyBucketNameButton({ bucketName }: { bucketName: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(bucketName);
      setCopied(true);
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failure in restricted contexts
    }
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label={copied ? `Đã sao chép ${bucketName}` : `Sao chép tên bucket ${bucketName}`}
      title="Sao chép tên bucket"
      className="min-h-8 min-w-8 p-1.5 rounded-full inline-flex items-center justify-center shrink-0 transition-colors hover:bg-[var(--md-surface-container)]"
      style={{ color: copied ? 'var(--md-success)' : 'var(--md-on-surface-variant)' }}
    >
      {copied ? (
        <Check className="w-3.5 h-3.5" aria-hidden="true" />
      ) : (
        <Copy className="w-3.5 h-3.5" aria-hidden="true" />
      )}
    </button>
  );
}

export function BucketsScreen() {
  const { user, isAuthenticated, isLoading: authLoading } = useAuth();
  const { searchQuery } = useGlobalSearch();

  const [createOpen, setCreateOpen] = useState(false);
  const [quotaTarget, setQuotaTarget] = useState<BucketDto | null>(null);
  const [mediaTarget, setMediaTarget] = useState<BucketDto | null>(null);
  const [publicTarget, setPublicTarget] = useState<BucketDto | null>(null);
  const [emptyTarget, setEmptyTarget] = useState<BucketDto | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BucketDto | null>(null);

  const overviewQuery = useQuery({
    queryKey: ['/api/buckets/overview'],
    queryFn: () => apiFetch<StorageOverviewDto>('/api/buckets/overview'),
    enabled: isAuthenticated,
  });

  const bucketsQuery = useQuery({
    queryKey: ['/api/buckets'],
    queryFn: () => apiFetch<PaginatedResponse<BucketDto>>('/api/buckets'),
    enabled: isAuthenticated,
  });

  const buckets = bucketsQuery.data?.data ?? [];
  const overview = overviewQuery.data;

  const filteredBuckets = useMemo(() => {
    const normalized = searchQuery.trim().toLowerCase();
    if (!normalized) {
      return buckets;
    }
    return buckets.filter(
      (b) =>
        b.rustfsBucketName.toLowerCase().includes(normalized) ||
        b.displayName.toLowerCase().includes(normalized),
    );
  }, [buckets, searchQuery]);

  const bucketPagination = useClientPagination(filteredBuckets, 10);

  const bucketPrefix = user?.bucketPrefix || overview?.bucketPrefix || '';
  const effectiveStorageLimitBytes = overview?.effectiveStorageLimitBytes ?? 0;
  const totalAllocatedQuotaBytes =
    overview?.totalAllocatedQuotaBytes ?? buckets.reduce((sum, b) => sum + b.quotaBytes, 0);
  const remainingQuotaBytes = Math.max(0, effectiveStorageLimitBytes - totalAllocatedQuotaBytes);

  return (
    <div className="space-y-5 max-w-6xl mx-auto min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">Quản lý Buckets</h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--md-on-surface-variant)' }}>
            Mỗi bucket tự động gắn prefix{' '}
            <code className="font-mono-tech">{bucketPrefix || 'u<id>-'}</code>, bật Public Access
            Block mặc định và áp Hard Quota riêng.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          className="md-btn-primary min-h-10 px-4 py-2 text-xs inline-flex items-center gap-1.5"
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
          <span>Tạo Bucket</span>
        </button>
      </div>

      {bucketsQuery.isError && (
        <div role="alert" className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>Không thể tải danh sách buckets. Vui lòng tải lại trang.</span>
        </div>
      )}

      <div className="md-card overflow-hidden min-w-0">
        {authLoading || bucketsQuery.isLoading ? (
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
                  <th className="py-3 px-4 font-medium">Tên Bucket (S3)</th>
                  <th className="py-3 px-4 font-medium">Truy cập</th>
                  <th className="py-3 px-4 font-medium">Dung lượng / Hard Quota</th>
                  <th className="py-3 px-4 font-medium">Objects</th>
                  <th className="py-3 px-4 font-medium text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {bucketPagination.pageItems.length > 0 ? (
                  bucketPagination.pageItems.map((bucket) => (
                    <tr key={bucket.id} className="md-row">
                      <td className="py-3.5 px-4 min-w-[200px]">
                        <div className="flex items-center gap-1.5">
                          <Link
                            href={`/buckets/${bucket.rustfsBucketName}`}
                            className="font-mono-tech text-xs font-semibold hover:underline truncate"
                            style={{ color: 'var(--md-primary)' }}
                          >
                            {bucket.rustfsBucketName}
                          </Link>
                          <CopyBucketNameButton bucketName={bucket.rustfsBucketName} />
                        </div>
                        <div
                          className="text-[11px] mt-0.5 tabular-nums"
                          style={{ color: 'var(--md-on-surface-variant)' }}
                        >
                          Tạo ngày {formatDateTime(bucket.createdAt)}
                        </div>
                      </td>

                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => setPublicTarget(bucket)}
                          aria-label={`Đổi quyền truy cập ${bucket.rustfsBucketName}`}
                          className={`text-[11px] min-h-8 px-2.5 py-1 rounded-full font-medium inline-flex items-center gap-1.5 transition-opacity hover:opacity-85 ${
                            bucket.isPublicRead ? 'chip-warning' : 'chip-success'
                          }`}
                        >
                          {bucket.isPublicRead ? (
                            <Globe className="w-3 h-3" aria-hidden="true" />
                          ) : (
                            <Lock className="w-3 h-3" aria-hidden="true" />
                          )}
                          <span>{bucket.isPublicRead ? 'Public Read' : 'Private'}</span>
                        </button>
                      </td>

                      <td className="py-3.5 px-4 min-w-[200px]">
                        <div className="flex justify-between gap-2 text-xs font-mono-tech tabular-nums mb-1">
                          <span>{formatBytes(bucket.usedBytesCached)}</span>
                          <span style={{ color: 'var(--md-on-surface-variant)' }}>
                            / {formatBytes(bucket.quotaBytes)}
                          </span>
                        </div>
                        <QuotaBar
                          usedBytes={bucket.usedBytesCached}
                          limitBytes={bucket.quotaBytes}
                          showDetails={false}
                        />
                      </td>

                      <td className="py-3.5 px-4 font-mono-tech text-xs tabular-nums whitespace-nowrap">
                        {bucket.objectCountCached.toLocaleString()}
                      </td>

                      <td className="py-3.5 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1">
                          <Link
                            href={`/buckets/${bucket.rustfsBucketName}`}
                            className="md-btn-tonal min-h-9 px-3 py-1.5 text-xs inline-flex items-center gap-1"
                          >
                            <FolderOpen className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Duyệt file</span>
                          </Link>

                          <button
                            type="button"
                            onClick={() => setMediaTarget(bucket)}
                            aria-label={`Media & CORS ${bucket.rustfsBucketName}`}
                            title="Cài đặt Media & CORS"
                            className="md-btn-outlined min-h-9 px-3 py-1.5 text-xs inline-flex items-center gap-1"
                          >
                            <Clapperboard className="w-3.5 h-3.5" aria-hidden="true" />
                            <span>Media &amp; CORS</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => setQuotaTarget(bucket)}
                            aria-label={`Chỉnh quota ${bucket.rustfsBucketName}`}
                            title="Điều chỉnh Hard Quota"
                            className="min-h-9 min-w-9 p-2 rounded-full inline-flex items-center justify-center transition-colors hover:bg-[var(--md-surface-container)]"
                            style={{ color: 'var(--md-on-surface-variant)' }}
                          >
                            <SlidersHorizontal className="w-4 h-4" aria-hidden="true" />
                          </button>

                          <button
                            type="button"
                            onClick={() => setEmptyTarget(bucket)}
                            aria-label={`Làm rỗng bucket ${bucket.rustfsBucketName}`}
                            title="Làm rỗng Bucket"
                            className="min-h-9 min-w-9 p-2 rounded-full inline-flex items-center justify-center transition-colors hover:bg-[var(--md-surface-container)]"
                            style={{ color: 'var(--md-warning)' }}
                          >
                            <Eraser className="w-4 h-4" aria-hidden="true" />
                          </button>

                          <button
                            type="button"
                            onClick={() => setDeleteTarget(bucket)}
                            aria-label={`Xóa bucket ${bucket.rustfsBucketName}`}
                            title="Xóa Bucket"
                            className="min-h-9 min-w-9 p-2 rounded-full inline-flex items-center justify-center transition-colors hover:bg-[var(--md-surface-container)]"
                            style={{ color: 'var(--md-error)' }}
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td
                      colSpan={5}
                      className="py-10 px-4 text-center text-xs"
                      style={{ color: 'var(--md-on-surface-variant)' }}
                    >
                      {searchQuery.trim()
                        ? 'Không tìm thấy bucket phù hợp với từ khóa tìm kiếm.'
                        : 'Chưa có bucket nào. Hãy bấm "Tạo Bucket" để bắt đầu.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {!authLoading && !bucketsQuery.isLoading && filteredBuckets.length > 0 && (
          <TablePagination
            currentPage={bucketPagination.currentPage}
            totalItems={bucketPagination.totalItems}
            pageSize={bucketPagination.pageSize}
            onPageChange={bucketPagination.setPage}
            onPageSizeChange={bucketPagination.setPageSize}
          />
        )}
      </div>

      <CreateBucketModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        bucketPrefix={bucketPrefix}
        remainingQuotaBytes={remainingQuotaBytes}
        isOverQuota={overview?.isOverQuota ?? false}
      />

      <BucketQuotaModal
        open={quotaTarget !== null}
        onClose={() => setQuotaTarget(null)}
        bucket={quotaTarget}
        effectiveStorageLimitBytes={effectiveStorageLimitBytes}
        totalAllocatedQuotaBytes={totalAllocatedQuotaBytes}
      />

      <BucketMediaSettingsDialog
        open={mediaTarget !== null}
        onClose={() => setMediaTarget(null)}
        bucket={mediaTarget}
      />

      <PublicAccessModal
        open={publicTarget !== null}
        onClose={() => setPublicTarget(null)}
        bucket={publicTarget}
      />

      <EmptyBucketModal
        open={emptyTarget !== null}
        onClose={() => setEmptyTarget(null)}
        bucket={emptyTarget}
      />

      <DeleteBucketModal
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        bucket={deleteTarget}
        onRequestEmptyBucket={(bucket) => setEmptyTarget(bucket)}
      />
    </div>
  );
}
