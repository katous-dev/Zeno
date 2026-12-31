'use client';

import type {
  AccessKeyDto,
  AccessKeyScope,
  BucketDto,
  CreateAccessKeyResponseDto,
  PaginatedResponse,
  StorageOverviewDto,
} from '@rustfs-cloud/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, KeyRound, Loader2, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { CopyField } from '@/components/copy-field';
import { SkeletonRow } from '@/components/skeleton-row';
import { TablePagination, useClientPagination } from '@/components/table-pagination';
import { M3Dialog } from '@/features/buckets/m3-dialog';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { formatDateTime } from '@/lib/formatters';
import { useGlobalSearch } from '@/lib/ui-context';
import { CreateKeyModal } from './create-key-modal';
import { OneTimeSecretModal } from './one-time-secret-modal';

const SCOPE_LABELS: Record<AccessKeyScope, string> = {
  read_write: 'Read & Write',
  read_only: 'Read Only',
  write_only: 'Write Only',
};

interface RevokeKeyModalProps {
  open: boolean;
  target: AccessKeyDto | null;
  onClose: () => void;
}

function RevokeKeyModal({ open, target, onClose }: RevokeKeyModalProps) {
  const queryClient = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open && target) {
      setServerError(null);
    }
  }, [open, target]);

  const revokeMutation = useMutation({
    mutationFn: async (keyId: string) => {
      return apiFetch<{ ok: true }>(`/api/access-keys/${keyId}`, {
        method: 'DELETE',
      });
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['/api/access-keys'] }),
        queryClient.invalidateQueries({ queryKey: ['/api/buckets/overview'] }),
      ]);
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiClientError) {
        setServerError(err.message);
      } else {
        setServerError('Không thể thu hồi Access Key lúc này. Vui lòng thử lại.');
      }
    },
  });

  if (!target) {
    return null;
  }

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      busy={revokeMutation.isPending}
      title="Thu hồi Access Key?"
      subtitle={target.accessKeyId}
    >
      <p className="text-xs leading-relaxed" style={{ color: 'var(--md-on-surface-variant)' }}>
        Bạn có chắc chắn muốn thu hồi khóa{' '}
        <strong style={{ color: 'var(--md-on-surface)' }}>{target.name}</strong> (
        <code className="font-mono-tech">{target.accessKeyId}</code>)? Mọi ứng dụng hoặc CLI đang sử
        dụng khóa này sẽ bị từ chối truy cập S3 ngay lập tức và không thể khôi phục lại.
      </p>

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
          disabled={revokeMutation.isPending}
          className="md-btn-outlined min-h-11 px-4 py-2 text-xs"
        >
          Hủy
        </button>
        <button
          type="button"
          disabled={revokeMutation.isPending}
          onClick={() => {
            setServerError(null);
            revokeMutation.mutate(target.id);
          }}
          className="md-btn-primary min-h-11 px-4 py-2 text-xs inline-flex items-center justify-center gap-1.5"
          style={{
            backgroundColor: 'var(--md-error)',
            color: 'var(--md-on-error)',
          }}
        >
          {revokeMutation.isPending ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
          )}
          <span>{revokeMutation.isPending ? 'Đang thu hồi...' : 'Xác nhận thu hồi'}</span>
        </button>
      </div>
    </M3Dialog>
  );
}

export function AccessKeysScreen() {
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const { searchQuery } = useGlobalSearch();

  const [createOpen, setCreateOpen] = useState(false);
  const [createdSecret, setCreatedSecret] = useState<CreateAccessKeyResponseDto | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<AccessKeyDto | null>(null);

  const keysQuery = useQuery({
    queryKey: ['/api/access-keys'],
    queryFn: () => apiFetch<PaginatedResponse<AccessKeyDto>>('/api/access-keys'),
    enabled: isAuthenticated,
  });

  const bucketsQuery = useQuery({
    queryKey: ['/api/buckets'],
    queryFn: () => apiFetch<PaginatedResponse<BucketDto>>('/api/buckets'),
    enabled: isAuthenticated,
  });

  const overviewQuery = useQuery({
    queryKey: ['/api/buckets/overview'],
    queryFn: () => apiFetch<StorageOverviewDto>('/api/buckets/overview'),
    enabled: isAuthenticated,
  });

  const keys = keysQuery.data?.data ?? [];
  const buckets = bucketsQuery.data?.data ?? [];
  const overview = overviewQuery.data;

  const bucketById = useMemo(() => {
    const map = new Map<string, BucketDto>();
    for (const bucket of buckets) {
      map.set(bucket.id, bucket);
    }
    return map;
  }, [buckets]);

  const filteredKeys = useMemo(() => {
    const normalized = searchQuery.trim().toLowerCase();
    if (!normalized) {
      return keys;
    }
    return keys.filter((keyItem) => {
      const bucketName = keyItem.bucketId
        ? (bucketById.get(keyItem.bucketId)?.rustfsBucketName ?? '')
        : '';
      return (
        keyItem.name.toLowerCase().includes(normalized) ||
        keyItem.accessKeyId.toLowerCase().includes(normalized) ||
        keyItem.scope.toLowerCase().includes(normalized) ||
        keyItem.status.toLowerCase().includes(normalized) ||
        bucketName.toLowerCase().includes(normalized)
      );
    });
  }, [keys, bucketById, searchQuery]);

  const keysPagination = useClientPagination(filteredKeys, 10);

  const limitReached =
    overview !== undefined && overview.activeAccessKeyCount >= overview.maxAccessKeys;

  return (
    <div className="space-y-5 max-w-6xl mx-auto min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">Access Keys (Service Accounts)</h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--md-on-surface-variant)' }}>
            Secret Key chỉ hiển thị 1 lần lúc tạo và không lưu dạng rõ trong cơ sở dữ liệu
            {overview
              ? ` • Đang hoạt động: ${overview.activeAccessKeyCount} / ${overview.maxAccessKeys}`
              : '.'}
          </p>
        </div>

        <button
          type="button"
          disabled={limitReached}
          onClick={() => setCreateOpen(true)}
          title={limitReached ? 'Đã đạt giới hạn số lượng Access Key của gói' : undefined}
          className="md-btn-primary min-h-10 px-4 py-2 text-xs inline-flex items-center gap-1.5"
        >
          <KeyRound className="w-4 h-4" aria-hidden="true" />
          <span>Tạo Access Key</span>
        </button>
      </div>

      {keysQuery.isError && (
        <div role="alert" className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>Không thể tải danh sách Access Keys. Vui lòng tải lại trang.</span>
        </div>
      )}

      <div className="md-card overflow-hidden min-w-0">
        {authLoading || keysQuery.isLoading ? (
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
                  <th className="py-3 px-4 font-medium">Tên khóa &amp; Access Key ID</th>
                  <th className="py-3 px-4 font-medium">Phạm vi</th>
                  <th className="py-3 px-4 font-medium">Quyền</th>
                  <th className="py-3 px-4 font-medium">Trạng thái / Hết hạn</th>
                  <th className="py-3 px-4 font-medium text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {keysPagination.pageItems.length > 0 ? (
                  keysPagination.pageItems.map((keyItem) => {
                    const scopedBucket = keyItem.bucketId
                      ? bucketById.get(keyItem.bucketId)
                      : undefined;
                    const isExpiredByTime =
                      keyItem.status === 'active' &&
                      keyItem.expiresAt !== null &&
                      new Date(keyItem.expiresAt).getTime() <= Date.now();
                    const effectiveStatus = isExpiredByTime ? 'expired' : keyItem.status;
                    const statusClass =
                      effectiveStatus === 'active'
                        ? 'chip-success'
                        : effectiveStatus === 'expired'
                          ? 'chip-warning'
                          : 'chip-error';

                    return (
                      <tr key={keyItem.id} className="md-row">
                        <td className="py-3.5 px-4 min-w-[220px]">
                          <div className="text-xs font-medium">{keyItem.name}</div>
                          <div className="mt-1">
                            <CopyField
                              value={keyItem.accessKeyId}
                              label={`Access Key ID ${keyItem.accessKeyId}`}
                            />
                          </div>
                        </td>

                        <td className="py-3.5 px-4 text-xs whitespace-nowrap">
                          {scopedBucket ? (
                            <span className="font-mono-tech">{scopedBucket.rustfsBucketName}</span>
                          ) : keyItem.bucketId ? (
                            <span
                              className="font-mono-tech"
                              style={{ color: 'var(--md-on-surface-variant)' }}
                            >
                              Bucket đã xóa
                            </span>
                          ) : (
                            <span>Tất cả bucket của tôi</span>
                          )}
                        </td>

                        <td className="py-3.5 px-4 whitespace-nowrap">
                          <span className="text-[11px] px-2.5 py-0.5 rounded-full chip-neutral">
                            {SCOPE_LABELS[keyItem.scope]}
                          </span>
                        </td>

                        <td className="py-3.5 px-4 whitespace-nowrap">
                          <span
                            className={`text-[11px] px-2.5 py-0.5 rounded-full font-medium ${statusClass}`}
                          >
                            {effectiveStatus}
                          </span>
                          <div
                            className="text-[11px] mt-1 tabular-nums"
                            style={{ color: 'var(--md-on-surface-variant)' }}
                          >
                            Hết hạn:{' '}
                            {keyItem.expiresAt ? formatDateTime(keyItem.expiresAt) : 'Không giới hạn'}
                          </div>
                        </td>

                        <td className="py-3.5 px-4 text-right whitespace-nowrap">
                          {keyItem.status === 'active' ? (
                            <button
                              type="button"
                              onClick={() => setRevokeTarget(keyItem)}
                              aria-label={`Thu hồi khóa ${keyItem.accessKeyId}`}
                              className="md-btn-outlined min-h-9 px-3 py-1.5 text-xs inline-flex items-center gap-1"
                              style={{ color: 'var(--md-error)' }}
                            >
                              <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                              <span>Thu hồi</span>
                            </button>
                          ) : (
                            <span
                              className="text-xs"
                              style={{ color: 'var(--md-on-surface-variant)' }}
                            >
                              —
                            </span>
                          )}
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
                      {searchQuery.trim()
                        ? 'Không tìm thấy Access Key phù hợp với từ khóa tìm kiếm.'
                        : 'Chưa có Access Key nào. Hãy bấm "Tạo Access Key" để cấp khóa cho SDK/CLI.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        {!authLoading && !keysQuery.isLoading && filteredKeys.length > 0 && (
          <TablePagination
            currentPage={keysPagination.currentPage}
            totalItems={keysPagination.totalItems}
            pageSize={keysPagination.pageSize}
            onPageChange={keysPagination.setPage}
            onPageSizeChange={keysPagination.setPageSize}
          />
        )}
      </div>

      <CreateKeyModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        buckets={buckets}
        onCreated={(created) => {
          setCreatedSecret(created);
        }}
      />

      <OneTimeSecretModal
        open={createdSecret !== null}
        accessKeyId={createdSecret?.key.accessKeyId ?? null}
        secretAccessKey={createdSecret?.secretAccessKey ?? null}
        keyName={createdSecret?.key.name}
        onClose={() => {
          setCreatedSecret(null);
        }}
      />

      <RevokeKeyModal
        open={revokeTarget !== null}
        target={revokeTarget}
        onClose={() => setRevokeTarget(null)}
      />
    </div>
  );
}
