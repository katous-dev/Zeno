'use client';

import { type BucketDto, emptyBucketSchema } from '@rustfs-cloud/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, AlertTriangle, Loader2 } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { formatBytes } from '@/lib/formatters';
import { M3Dialog } from './m3-dialog';

export interface EmptyBucketModalProps {
  open: boolean;
  onClose: () => void;
  bucket: BucketDto | null;
  onEmptied?: (bucket: BucketDto) => void;
}

export function EmptyBucketModal({
  open,
  onClose,
  bucket,
  onEmptied,
}: EmptyBucketModalProps) {
  const queryClient = useQueryClient();
  const [confirmName, setConfirmName] = useState('');
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open && bucket) {
      setConfirmName('');
      setServerError(null);
    }
  }, [open, bucket]);

  const emptyMutation = useMutation({
    mutationFn: async (payload: { bucketId: string; confirmName: string }) => {
      const validated = emptyBucketSchema.parse({ confirmName: payload.confirmName });
      return apiFetch<{ ok: true }>(`/api/buckets/${payload.bucketId}/empty`, {
        method: 'POST',
        body: JSON.stringify(validated),
      });
    },
    onSuccess: async (_data, variables) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['/api/buckets'] }),
        queryClient.invalidateQueries({ queryKey: ['/api/buckets/overview'] }),
        queryClient.invalidateQueries({
          queryKey: ['/api/buckets', bucket?.id ?? variables.bucketId, 'objects'],
        }),
      ]);
      if (bucket) {
        onEmptied?.(bucket);
      }
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiClientError) {
        setServerError(err.message);
      } else {
        setServerError('Không thể làm rỗng bucket lúc này. Vui lòng thử lại.');
      }
    },
  });

  if (!bucket) {
    return null;
  }

  const isExactMatch = confirmName === bucket.rustfsBucketName;
  const canSubmit = isExactMatch && !emptyMutation.isPending;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!bucket || !canSubmit) {
      return;
    }
    setServerError(null);
    emptyMutation.mutate({
      bucketId: bucket.id,
      confirmName,
    });
  }

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      busy={emptyMutation.isPending}
      title="Làm rỗng toàn bộ Bucket"
      subtitle="Thao tác này không thể hoàn tác."
    >
      <div role="alert" className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error">
        <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
        <div className="space-y-1">
          <p className="font-semibold">
            Xóa vĩnh viễn toàn bộ object và các phiên Multipart Upload đang treo
          </p>
          <p className="tabular-nums">
            Bucket <code className="font-mono-tech font-semibold">{bucket.rustfsBucketName}</code>{' '}
            hiện có <strong>{bucket.objectCountCached.toLocaleString()}</strong> objects (
            {formatBytes(bucket.usedBytesCached)}).
          </p>
        </div>
      </div>

      {serverError && (
        <div role="alert" className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{serverError}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="empty-bucket-confirm-name" className="block text-xs font-medium">
            Nhập tên bucket để xác nhận:{' '}
            <code className="font-mono-tech font-semibold">{bucket.rustfsBucketName}</code>
          </label>
          <input
            id="empty-bucket-confirm-name"
            name="confirmName"
            type="text"
            autoComplete="off"
            value={confirmName}
            onChange={(e) => {
              setConfirmName(e.target.value);
              if (serverError) {
                setServerError(null);
              }
            }}
            placeholder={bucket.rustfsBucketName}
            className="md-input w-full min-h-11 px-3.5 py-2 text-xs font-mono-tech"
          />
        </div>

        <div className="pt-1 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={emptyMutation.isPending}
            className="md-btn-outlined min-h-11 px-4 py-2 text-xs"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="md-btn-primary min-h-11 px-4 py-2 text-xs inline-flex items-center justify-center gap-1.5"
            style={{
              backgroundColor: 'var(--md-error)',
              color: 'var(--md-on-error)',
            }}
          >
            {emptyMutation.isPending && (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            )}
            <span>{emptyMutation.isPending ? 'Đang làm rỗng...' : 'Làm rỗng Bucket'}</span>
          </button>
        </div>
      </form>
    </M3Dialog>
  );
}
