'use client';

import type { AdminSystemStatsDto } from '@rustfs-cloud/shared';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Database,
  RefreshCw,
  ScrollText,
  Server,
  Users,
} from 'lucide-react';
import Link from 'next/link';
import { QuotaBar } from '@/components/quota-bar';
import { SkeletonRow } from '@/components/skeleton-row';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { formatBytes } from '@/lib/formatters';

export function SystemScreen() {
  const { user, isAuthenticated, isLoading: authLoading } = useAuth();
  const isSuperAdmin = isAuthenticated && user?.role === 'super_admin';

  const statsQuery = useQuery({
    queryKey: ['/api/admin/system'],
    queryFn: () => apiFetch<AdminSystemStatsDto>('/api/admin/system'),
    enabled: isSuperAdmin,
  });

  const stats = statsQuery.data;
  const privateBuckets = stats ? Math.max(0, stats.totalBuckets - stats.publicBuckets) : 0;

  return (
    <div className="space-y-6 max-w-6xl mx-auto min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">
            Tổng quan cụm hệ thống (Super Admin)
          </h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--md-on-surface-variant)' }}>
            Giám sát sức khỏe cụm RustFS, Redis nội bộ, tổng dung lượng phân bổ và trạng thái
            Tenants.
          </p>
        </div>

        <button
          type="button"
          disabled={statsQuery.isFetching}
          onClick={() => void statsQuery.refetch()}
          className="md-btn-outlined min-h-10 px-3.5 py-2 text-xs inline-flex items-center gap-1.5"
        >
          <RefreshCw
            className={`w-3.5 h-3.5 ${statsQuery.isFetching ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          <span>{statsQuery.isFetching ? 'Đang làm mới...' : 'Làm mới chỉ số'}</span>
        </button>
      </div>

      {statsQuery.isError && (
        <div role="alert" className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>Không thể tải thống kê cụm hệ thống. Vui lòng kiểm tra kết nối API.</span>
        </div>
      )}

      {authLoading || statsQuery.isLoading ? (
        <div className="md-card overflow-hidden">
          <SkeletonRow count={4} columns={4} />
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <div className="md-card p-5 space-y-2.5 min-w-0">
              <div
                className="text-xs font-medium"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                Trạng thái RustFS
              </div>
              <div
                className="flex items-center gap-2 text-xl font-semibold"
                style={{
                  color: stats?.clusterHealthy ? 'var(--md-success)' : 'var(--md-error)',
                }}
              >
                {stats?.clusterHealthy ? (
                  <CheckCircle2 className="w-5 h-5 shrink-0" aria-hidden="true" />
                ) : (
                  <AlertTriangle className="w-5 h-5 shrink-0" aria-hidden="true" />
                )}
                <span>{stats?.clusterHealthy ? 'Healthy' : 'Degraded'}</span>
              </div>
              <div
                className="text-xs font-mono-tech"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                RustFS: {stats?.rustfsHealthy ? 'Online' : 'Offline'} • Redis:{' '}
                {stats?.redisHealthy ? 'Online' : 'Offline'}
              </div>
            </div>

            <div className="md-card p-5 space-y-2.5 min-w-0">
              <div
                className="text-xs font-medium"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                Tổng thực dùng / Cấp phát
              </div>
              <div className="text-2xl font-semibold tracking-tight tabular-nums">
                {formatBytes(stats?.totalUsedBytes ?? 0)}{' '}
                <span
                  className="text-sm font-normal"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                >
                  / {formatBytes(stats?.totalAllocatedQuotaBytes ?? 0)}
                </span>
              </div>
              <QuotaBar
                usedBytes={stats?.totalUsedBytes ?? 0}
                limitBytes={Math.max(1, stats?.totalAllocatedQuotaBytes ?? 0)}
                showDetails={false}
              />
              <div
                className="text-xs tabular-nums"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                Trần gói hiệu lực: {formatBytes(stats?.totalEffectiveLimitBytes ?? 0)} • Vượt quota:{' '}
                {stats?.overQuotaTenants ?? 0}
              </div>
            </div>

            <div className="md-card p-5 space-y-2.5 min-w-0">
              <div
                className="text-xs font-medium"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                Tenants hoạt động
              </div>
              <div className="text-2xl font-semibold tracking-tight tabular-nums">
                {stats?.activeTenants ?? 0}{' '}
                <span
                  className="text-sm font-normal"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                >
                  / {stats?.totalTenants ?? 0}
                </span>
              </div>
              <div
                className="text-xs tabular-nums"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                {stats?.suspendedTenants ?? 0} bị khóa • {stats?.pendingTenants ?? 0} chờ xác thực
              </div>
            </div>

            <div className="md-card p-5 space-y-2.5 min-w-0">
              <div
                className="text-xs font-medium"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                Tổng số Buckets S3
              </div>
              <div className="text-2xl font-semibold tracking-tight tabular-nums">
                {stats?.totalBuckets ?? 0}
              </div>
              <div
                className="text-xs tabular-nums"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                {stats?.publicBuckets ?? 0} Public Read • {privateBuckets} Private
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Link
              href="/tenants"
              className="md-card p-5 flex items-center justify-between gap-4 transition-opacity hover:opacity-90 min-w-0"
            >
              <div className="flex items-start gap-3 min-w-0">
                <div
                  className="w-10 h-10 rounded-2xl flex items-center justify-center shrink-0"
                  style={{
                    backgroundColor: 'var(--md-primary-container)',
                    color: 'var(--md-on-primary-container)',
                  }}
                >
                  <Users className="w-5 h-5" aria-hidden="true" />
                </div>
                <div className="min-w-0 space-y-0.5">
                  <div className="text-sm font-semibold">Quản lý Tenants &amp; Hạn mức</div>
                  <p className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
                    Thay đổi gói dịch vụ, ghi đè custom_storage_bytes, cân bằng lại Hard Quota hoặc
                    khóa IAM khẩn cấp.
                  </p>
                </div>
              </div>
              <ArrowRight
                className="w-4 h-4 shrink-0"
                style={{ color: 'var(--md-primary)' }}
                aria-hidden="true"
              />
            </Link>

            <Link
              href="/audit-logs"
              className="md-card p-5 flex items-center justify-between gap-4 transition-opacity hover:opacity-90 min-w-0"
            >
              <div className="flex items-start gap-3 min-w-0">
                <div
                  className="w-10 h-10 rounded-2xl flex items-center justify-center shrink-0"
                  style={{
                    backgroundColor: 'var(--md-surface-container)',
                    color: 'var(--md-on-surface)',
                  }}
                >
                  <ScrollText className="w-5 h-5" aria-hidden="true" />
                </div>
                <div className="min-w-0 space-y-0.5">
                  <div className="text-sm font-semibold">Nhật ký thao tác (Audit Logs)</div>
                  <p className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
                    Tra cứu lịch sử tạo khóa, thay đổi quota, bật tắt Public Read và khóa tài khoản
                    theo con trỏ.
                  </p>
                </div>
              </div>
              <ArrowRight
                className="w-4 h-4 shrink-0"
                style={{ color: 'var(--md-primary)' }}
                aria-hidden="true"
              />
            </Link>
          </div>

          <section aria-label="Thành phần hạ tầng" className="md-card p-5 space-y-3 min-w-0">
            <div className="flex items-center gap-2">
              <Server
                className="w-4 h-4 shrink-0"
                style={{ color: 'var(--md-primary)' }}
                aria-hidden="true"
              />
              <h2 className="text-sm font-semibold">Trạng thái thành phần Control &amp; Data Plane</h2>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div
                className="p-3.5 rounded-2xl flex items-center justify-between gap-3"
                style={{ backgroundColor: 'var(--md-surface-low)' }}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Database className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <div>
                    <div className="font-medium">RustFS S3 &amp; Admin API</div>
                    <div
                      className="font-mono-tech text-[11px]"
                      style={{ color: 'var(--md-on-surface-variant)' }}
                    >
                      rustfs/rustfs:1.0.4 (Bucket-per-user)
                    </div>
                  </div>
                </div>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${
                    stats?.rustfsHealthy ? 'chip-success' : 'chip-error'
                  }`}
                >
                  {stats?.rustfsHealthy ? 'Healthy' : 'Unreachable'}
                </span>
              </div>

              <div
                className="p-3.5 rounded-2xl flex items-center justify-between gap-3"
                style={{ backgroundColor: 'var(--md-surface-low)' }}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <Server className="w-4 h-4 shrink-0" aria-hidden="true" />
                  <div>
                    <div className="font-medium">Redis Ephemeral Cache &amp; Locks</div>
                    <div
                      className="font-mono-tech text-[11px]"
                      style={{ color: 'var(--md-on-surface-variant)' }}
                    >
                      JWT Blacklist • Multipart State • Rate Limit
                    </div>
                  </div>
                </div>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium shrink-0 ${
                    stats?.redisHealthy ? 'chip-success' : 'chip-error'
                  }`}
                >
                  {stats?.redisHealthy ? 'Healthy' : 'Unreachable'}
                </span>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
