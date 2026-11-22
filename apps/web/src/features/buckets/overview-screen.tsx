'use client';

import type { BucketDto, PaginatedResponse, StorageOverviewDto } from '@rustfs-cloud/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Database,
  PlugZap,
  Plus,
  RefreshCw,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { CopyField } from '@/components/copy-field';
import { QuotaBar } from '@/components/quota-bar';
import { SkeletonRow } from '@/components/skeleton-row';
import { TablePagination, useClientPagination } from '@/components/table-pagination';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { formatBytes, formatDateTime } from '@/lib/formatters';
import { CreateBucketModal } from './create-bucket-modal';

export function OverviewScreen() {
  const { user, isAuthenticated, isLoading: authLoading } = useAuth();
  const queryClient = useQueryClient();

  const [createOpen, setCreateOpen] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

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

  const syncMutation = useMutation({
    mutationFn: () =>
      apiFetch<StorageOverviewDto>('/api/buckets/sync-usage', {
        method: 'POST',
      }),
    onSuccess: async (freshOverview) => {
      setSyncError(null);
      setSyncNotice('Đã đồng bộ dung lượng lưu trữ mới nhất.');
      queryClient.setQueryData(['/api/buckets/overview'], freshOverview);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['/api/buckets'] }),
        queryClient.invalidateQueries({ queryKey: ['/api/buckets/overview'] }),
      ]);
    },
    onError: (err) => {
      setSyncNotice(null);
      if (err instanceof ApiClientError) {
        setSyncError(err.message);
      } else {
        setSyncError('Không thể đồng bộ dung lượng lúc này. Vui lòng thử lại sau.');
      }
    },
  });

  const overview = overviewQuery.data;
  const buckets = bucketsQuery.data?.data ?? [];
  const overviewBucketsPagination = useClientPagination(buckets, 5);

  const publicBucketCount = buckets.filter((b) => b.isPublicRead).length;
  const privateBucketCount = Math.max(
    0,
    (overview?.activeBucketCount ?? buckets.length) - publicBucketCount,
  );

  const remainingAllocatableBytes = overview
    ? Math.max(0, overview.effectiveStorageLimitBytes - overview.totalAllocatedQuotaBytes)
    : 0;

  const s3Endpoint =
    process.env.NEXT_PUBLIC_S3_ENDPOINT || overview?.s3Endpoint || 'http://localhost:9000';
  const s3Region = overview?.s3Region || 'us-east-1';
  const bucketPrefix = user?.bucketPrefix || overview?.bucketPrefix || '';

  return (
    <div className="space-y-6 max-w-6xl mx-auto min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">Tổng quan lưu trữ</h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--md-on-surface-variant)' }}>
            Tài khoản cô lập theo mô hình Bucket-per-user trên cụm RustFS
            {overview?.lastSyncedAt ? ` • Cập nhật: ${formatDateTime(overview.lastSyncedAt)}` : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={syncMutation.isPending}
            onClick={() => {
              setSyncError(null);
              setSyncNotice(null);
              syncMutation.mutate();
            }}
            className="md-btn-outlined min-h-10 px-3.5 py-2 text-xs inline-flex items-center gap-1.5"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${syncMutation.isPending ? 'animate-spin' : ''}`}
              aria-hidden="true"
            />
            <span>{syncMutation.isPending ? 'Đang đồng bộ...' : 'Đồng bộ dung lượng'}</span>
          </button>

          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="md-btn-primary min-h-10 px-4 py-2 text-xs inline-flex items-center gap-1.5"
          >
            <Plus className="w-4 h-4" aria-hidden="true" />
            <span>Tạo Bucket mới</span>
          </button>
        </div>
      </div>

      {overview?.isOverQuota && (
        <div
          role="alert"
          className="p-4 rounded-2xl text-xs flex flex-wrap items-start justify-between gap-3 chip-error"
        >
          <div className="flex items-start gap-2.5 min-w-0 flex-1">
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <div className="space-y-1">
              <p className="font-semibold">
                Tài khoản đang vượt hạn mức gói lưu trữ ({formatBytes(overview.totalUsedBytes)} /{' '}
                {formatBytes(overview.effectiveStorageLimitBytes)})
              </p>
              <p>
                Tác vụ tạo bucket mới và tải thêm file đang tạm khóa. Hãy xóa bớt object không cần
                thiết, sau đó bấm <strong>Đồng bộ dung lượng</strong> để khôi phục quyền ghi.
              </p>
            </div>
          </div>
        </div>
      )}

      {syncError && (
        <div role="alert" className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{syncError}</span>
        </div>
      )}

      {syncNotice && !syncError && (
        <output className="p-3.5 rounded-2xl text-xs flex items-center gap-2.5 chip-success">
          <CheckCircle2 className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>{syncNotice}</span>
        </output>
      )}

      {/* 4 M3 KPI Cards */}
      {authLoading || overviewQuery.isLoading ? (
        <div
          aria-busy="true"
          aria-label="Đang tải chỉ số tổng quan"
          className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4"
        >
          {['kpi-1', 'kpi-2', 'kpi-3', 'kpi-4'].map((key) => (
            <div key={key} className="md-card p-5 h-[132px] flex flex-col justify-between">
              <div
                className="h-3.5 w-28 rounded-full animate-pulse"
                style={{ backgroundColor: 'var(--md-surface-container)' }}
              />
              <div
                className="h-7 w-36 rounded-full animate-pulse"
                style={{ backgroundColor: 'var(--md-surface-container)' }}
              />
              <div
                className="h-2.5 w-full rounded-full animate-pulse"
                style={{ backgroundColor: 'var(--md-surface-container)' }}
              />
            </div>
          ))}
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          <div className="md-card p-5 space-y-3 min-w-0">
            <div
              className="text-xs font-medium"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              Dung lượng thực dùng
            </div>
            <div className="text-2xl font-semibold tracking-tight tabular-nums">
              {formatBytes(overview?.totalUsedBytes ?? 0)}{' '}
              <span
                className="text-sm font-normal"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                / {formatBytes(overview?.effectiveStorageLimitBytes ?? 0)}
              </span>
            </div>
            <QuotaBar
              usedBytes={overview?.totalUsedBytes ?? 0}
              limitBytes={overview?.effectiveStorageLimitBytes ?? 0}
              label="Gói hiện tại"
              showDetails={false}
            />
          </div>

          <div className="md-card p-5 space-y-2 min-w-0">
            <div
              className="text-xs font-medium"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              Hạn mức đã phân bổ
            </div>
            <div className="text-2xl font-semibold tracking-tight tabular-nums">
              {formatBytes(overview?.totalAllocatedQuotaBytes ?? 0)}{' '}
              <span
                className="text-sm font-normal"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                / {formatBytes(overview?.effectiveStorageLimitBytes ?? 0)}
              </span>
            </div>
            <div
              className="text-xs tabular-nums"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              Còn trống{' '}
              <strong style={{ color: 'var(--md-on-surface)' }}>
                {formatBytes(remainingAllocatableBytes)}
              </strong>{' '}
              để cấp cho bucket mới
            </div>
          </div>

          <div className="md-card p-5 space-y-2 min-w-0">
            <div
              className="text-xs font-medium"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              Buckets đang hoạt động
            </div>
            <div className="text-2xl font-semibold tracking-tight tabular-nums">
              {overview?.activeBucketCount ?? 0}{' '}
              <span
                className="text-sm font-normal"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                / {overview?.maxBuckets ?? 0}
              </span>
            </div>
            <div
              className="text-xs tabular-nums"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              {publicBucketCount} Public Read • {privateBucketCount} Private
            </div>
          </div>

          <div className="md-card p-5 space-y-2 min-w-0">
            <div
              className="text-xs font-medium"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              Service Account Keys
            </div>
            <div className="text-2xl font-semibold tracking-tight tabular-nums">
              {overview?.activeAccessKeyCount ?? 0}{' '}
              <span
                className="text-sm font-normal"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                / {overview?.maxAccessKeys ?? 0}
              </span>
            </div>
            <div className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
              Tương thích S3 SDK &amp; AWS CLI
            </div>
          </div>
        </div>
      )}

      {/* S3 Endpoint Info Card + Bucket Quota Breakdown */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <section aria-label="Thông tin kết nối S3 API" className="md-card p-5 space-y-3.5 min-w-0">
          <div className="flex items-center gap-2">
            <PlugZap
              className="w-4 h-4 shrink-0"
              style={{ color: 'var(--md-primary)' }}
              aria-hidden="true"
            />
            <h2 className="text-sm font-semibold">Thông tin kết nối S3 API</h2>
          </div>
          <p className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
            Dùng chung endpoint tách biệt cho AWS S3 SDK, CLI và Presigned URL (`forcePathStyle:
            true`).
          </p>

          <div className="space-y-3">
            <div className="space-y-1">
              <div
                className="text-[10px] uppercase tracking-wider font-medium"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                S3 Endpoint
              </div>
              <CopyField value={s3Endpoint} label="S3 Endpoint" className="w-full" />
            </div>

            <div className="space-y-1">
              <div
                className="text-[10px] uppercase tracking-wider font-medium"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                Region
              </div>
              <CopyField value={s3Region} label="S3 Region" className="w-full" />
            </div>

            <div className="space-y-1">
              <div
                className="text-[10px] uppercase tracking-wider font-medium"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                Bucket Prefix
              </div>
              <CopyField value={bucketPrefix} label="Bucket Prefix" className="w-full" />
            </div>
          </div>
        </section>

        <section
          aria-label="Phân bổ dung lượng theo Bucket"
          className="md-card p-5 lg:col-span-2 space-y-3.5 min-w-0"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">Phân bổ dung lượng theo Bucket</h2>
            <Link
              href="/buckets"
              className="text-xs font-medium inline-flex items-center gap-1 hover:underline"
              style={{ color: 'var(--md-primary)' }}
            >
              <span>Xem tất cả</span>
              <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
            </Link>
          </div>

          {authLoading || bucketsQuery.isLoading ? (
            <div className="rounded-2xl overflow-hidden">
              <SkeletonRow count={3} columns={3} />
            </div>
          ) : buckets.length === 0 ? (
            <div
              className="p-8 rounded-2xl text-center space-y-3"
              style={{ backgroundColor: 'var(--md-surface-low)' }}
            >
              <p className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
                Chưa có bucket nào được khởi tạo. Tạo bucket đầu tiên để bắt đầu lưu trữ S3.
              </p>
              <button
                type="button"
                onClick={() => setCreateOpen(true)}
                className="md-btn-tonal min-h-10 px-4 py-2 text-xs inline-flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Tạo Bucket đầu tiên</span>
              </button>
            </div>
          ) : (
            <div className="space-y-3">
              {overviewBucketsPagination.pageItems.map((bucket) => (
                <Link
                  key={bucket.id}
                  href={`/buckets/${bucket.rustfsBucketName}`}
                  className="block p-3.5 rounded-2xl transition-opacity hover:opacity-90 min-w-0"
                  style={{ backgroundColor: 'var(--md-surface-low)' }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <Database
                        className="w-4 h-4 shrink-0"
                        style={{ color: 'var(--md-primary)' }}
                        aria-hidden="true"
                      />
                      <span className="font-mono-tech text-xs font-medium truncate">
                        {bucket.rustfsBucketName}
                      </span>
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded-full font-medium shrink-0 ${
                          bucket.isPublicRead ? 'chip-warning' : 'chip-neutral'
                        }`}
                      >
                        {bucket.isPublicRead ? 'Public' : 'Private'}
                      </span>
                    </div>
                    <span className="text-xs font-mono-tech tabular-nums shrink-0">
                      {formatBytes(bucket.usedBytesCached)} / {formatBytes(bucket.quotaBytes)}
                    </span>
                  </div>

                  <QuotaBar
                    usedBytes={bucket.usedBytesCached}
                    limitBytes={bucket.quotaBytes}
                    showDetails={false}
                  />
                </Link>
              ))}

              {buckets.length > 5 && (
                <TablePagination
                  currentPage={overviewBucketsPagination.currentPage}
                  totalItems={overviewBucketsPagination.totalItems}
                  pageSize={overviewBucketsPagination.pageSize}
                  onPageChange={overviewBucketsPagination.setPage}
                  compact={true}
                />
              )}
            </div>
          )}
        </section>
      </div>

      <CreateBucketModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        bucketPrefix={bucketPrefix}
        remainingQuotaBytes={remainingAllocatableBytes}
        isOverQuota={overview?.isOverQuota ?? false}
      />
    </div>
  );
}
