'use client';

import type { BucketDto, MediaApiKeyDto, PaginatedResponse } from '@rustfs-cloud/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Clapperboard, Loader2, RefreshCw, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { CopyField } from '@/components/copy-field';
import { SkeletonRow } from '@/components/skeleton-row';
import { TablePagination, useClientPagination } from '@/components/table-pagination';
import { M3Dialog } from '@/features/buckets/m3-dialog';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { formatDateTime } from '@/lib/formatters';
import { listMediaKeys, revokeMediaKey, rotateMediaWebhookSecret } from '@/lib/media-api';
import { useGlobalSearch } from '@/lib/ui-context';
import { CreateMediaKeyModal } from './create-media-key-modal';
import {
  type MediaSecretRevealPayload,
  OneTimeMediaSecretModal,
} from './one-time-media-secret-modal';

interface RevokeMediaKeyModalProps {
  open: boolean;
  target: MediaApiKeyDto | null;
  onClose: () => void;
}

function RevokeMediaKeyModal({ open, target, onClose }: RevokeMediaKeyModalProps) {
  const queryClient = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open && target) {
      setServerError(null);
    }
  }, [open, target]);

  const revokeMutation = useMutation({
    mutationFn: (keyId: string) => revokeMediaKey(keyId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['/api/media/keys'] });
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiClientError) {
        setServerError(err.message);
      } else {
        setServerError('Không thể thu hồi Media API Key lúc này. Vui lòng thử lại.');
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
      title="Thu hồi Media API Key?"
      subtitle={target.keyPrefix}
    >
      <p className="text-xs leading-relaxed" style={{ color: 'var(--md-on-surface-variant)' }}>
        Bạn có chắc chắn muốn thu hồi khóa{' '}
        <strong style={{ color: 'var(--md-on-surface)' }}>{target.name}</strong> (
        <code className="font-mono-tech">{target.keyPrefix}</code>)? Mọi ứng dụng đang dùng khóa này
        để gọi Media API hoặc ký CDN URL sẽ bị từ chối ngay lập tức.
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

export function MediaKeysScreen() {
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const { searchQuery } = useGlobalSearch();

  const [createOpen, setCreateOpen] = useState(false);
  const [secretReveal, setSecretReveal] = useState<MediaSecretRevealPayload | null>(null);
  const [revokeTarget, setRevokeTarget] = useState<MediaApiKeyDto | null>(null);
  const [rotatingKeyId, setRotatingKeyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const keysQuery = useQuery({
    queryKey: ['/api/media/keys'],
    queryFn: () => listMediaKeys(),
    enabled: isAuthenticated,
  });

  const bucketsQuery = useQuery({
    queryKey: ['/api/buckets'],
    queryFn: () => apiFetch<PaginatedResponse<BucketDto>>('/api/buckets'),
    enabled: isAuthenticated,
  });

  const rotateMutation = useMutation({
    mutationFn: (keyItem: MediaApiKeyDto) => rotateMediaWebhookSecret(keyItem.id),
    onMutate: (keyItem) => {
      setActionError(null);
      setRotatingKeyId(keyItem.id);
    },
    onSuccess: (res, keyItem) => {
      setSecretReveal({
        mode: 'rotate',
        keyName: keyItem.name,
        keyPrefix: keyItem.keyPrefix,
        apiKey: null,
        webhookSecret: res.webhookSecret,
      });
    },
    onError: (err) => {
      if (err instanceof ApiClientError) {
        setActionError(err.message);
      } else {
        setActionError('Không thể xoay Webhook Secret lúc này. Vui lòng thử lại.');
      }
    },
    onSettled: () => {
      setRotatingKeyId(null);
    },
  });

  const keys = keysQuery.data ?? [];
  const buckets = bucketsQuery.data?.data ?? [];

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
        keyItem.keyPrefix.toLowerCase().includes(normalized) ||
        keyItem.status.toLowerCase().includes(normalized) ||
        keyItem.scopes.some((scope) => scope.toLowerCase().includes(normalized)) ||
        bucketName.toLowerCase().includes(normalized)
      );
    });
  }, [keys, bucketById, searchQuery]);

  const keysPagination = useClientPagination(filteredKeys, 10);

  return (
    <div className="space-y-5 max-w-6xl mx-auto min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-xl font-semibold tracking-tight">Media API Keys</h1>
          <p className="text-xs mt-0.5" style={{ color: 'var(--md-on-surface-variant)' }}>
            Quản lý Bearer Token và Webhook HMAC Secret cho Media Upload API, Signed CDN URL và HLS
            Jobs.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          className="md-btn-primary min-h-10 px-4 py-2 text-xs inline-flex items-center gap-1.5"
        >
          <Clapperboard className="w-4 h-4" aria-hidden="true" />
          <span>Tạo Media API Key</span>
        </button>
      </div>

      {(keysQuery.isError || actionError) && (
        <div role="alert" className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            {actionError ?? 'Không thể tải danh sách Media API Keys. Vui lòng tải lại trang.'}
          </span>
        </div>
      )}

      <div className="md-card overflow-hidden min-w-0">
        {authLoading || keysQuery.isLoading || bucketsQuery.isLoading ? (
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
                  <th className="py-3 px-4 font-medium">Tên khóa &amp; Key Prefix</th>
                  <th className="py-3 px-4 font-medium">Phạm vi</th>
                  <th className="py-3 px-4 font-medium">Scopes</th>
                  <th className="py-3 px-4 font-medium">Trạng thái / Lần dùng cuối</th>
                  <th className="py-3 px-4 font-medium text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {keysPagination.pageItems.length > 0 ? (
                  keysPagination.pageItems.map((keyItem) => {
                    const scopedBucket = keyItem.bucketId
                      ? bucketById.get(keyItem.bucketId)
                      : undefined;
                    const isActive = keyItem.status === 'active';
                    const isRotating = rotatingKeyId === keyItem.id;

                    return (
                      <tr key={keyItem.id} className="md-row">
                        <td className="py-3.5 px-4 min-w-[220px]">
                          <div className="text-xs font-medium">{keyItem.name}</div>
                          <div className="mt-1">
                            <CopyField
                              value={keyItem.keyPrefix}
                              label={`Key Prefix ${keyItem.keyPrefix}`}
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

                        <td className="py-3.5 px-4">
                          <div className="flex flex-wrap gap-1">
                            {keyItem.scopes.map((scope) => (
                              <span
                                key={scope}
                                className="text-[11px] font-mono-tech px-2 py-0.5 rounded-full chip-neutral"
                              >
                                {scope}
                              </span>
                            ))}
                          </div>
                        </td>

                        <td className="py-3.5 px-4 whitespace-nowrap">
                          <span
                            className={`text-[11px] px-2.5 py-0.5 rounded-full font-medium ${
                              isActive ? 'chip-success' : 'chip-error'
                            }`}
                          >
                            {keyItem.status}
                          </span>
                          <div
                            className="text-[11px] mt-1 tabular-nums"
                            style={{ color: 'var(--md-on-surface-variant)' }}
                          >
                            Dùng gần nhất:{' '}
                            {keyItem.lastUsedAt
                              ? formatDateTime(keyItem.lastUsedAt)
                              : 'Chưa sử dụng'}
                          </div>
                        </td>

                        <td className="py-3.5 px-4 text-right whitespace-nowrap">
                          {isActive ? (
                            <div className="inline-flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                disabled={isRotating}
                                onClick={() => rotateMutation.mutate(keyItem)}
                                aria-label={`Xoay Webhook Secret ${keyItem.name}`}
                                className="md-btn-outlined min-h-9 px-3 py-1.5 text-xs inline-flex items-center gap-1"
                              >
                                {isRotating ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                                ) : (
                                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                                )}
                                <span>Xoay Webhook Secret</span>
                              </button>

                              <button
                                type="button"
                                onClick={() => setRevokeTarget(keyItem)}
                                aria-label={`Thu hồi Media API Key ${keyItem.name}`}
                                className="md-btn-outlined min-h-9 px-3 py-1.5 text-xs inline-flex items-center gap-1"
                                style={{ color: 'var(--md-error)' }}
                              >
                                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                                <span>Thu hồi</span>
                              </button>
                            </div>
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
                        ? 'Không tìm thấy Media API Key phù hợp với từ khóa tìm kiếm.'
                        : 'Chưa có Media API Key nào. Hãy bấm "Tạo Media API Key" để cấp khóa cho ứng dụng.'}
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

      <CreateMediaKeyModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        buckets={buckets}
        onCreated={(created) => {
          setSecretReveal({
            mode: 'create',
            keyName: created.key.name,
            keyPrefix: created.key.keyPrefix,
            apiKey: created.apiKey,
            webhookSecret: created.webhookSecret,
          });
        }}
      />

      <OneTimeMediaSecretModal
        reveal={secretReveal}
        onClose={() => setSecretReveal(null)}
      />

      <RevokeMediaKeyModal
        open={revokeTarget !== null}
        target={revokeTarget}
        onClose={() => setRevokeTarget(null)}
      />
    </div>
  );
}
