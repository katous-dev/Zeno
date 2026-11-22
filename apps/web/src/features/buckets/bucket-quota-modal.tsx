'use client';

import { type BucketDto, updateBucketQuotaSchema } from '@rustfs-cloud/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Info, Loader2 } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { M3Select } from '@/components/m3-select';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { formatBytes } from '@/lib/formatters';
import { M3Dialog } from './m3-dialog';
import { type QuotaUnit, parseQuotaBytes, toQuotaInputState } from './quota-units';

export interface BucketQuotaModalProps {
  open: boolean;
  onClose: () => void;
  bucket: BucketDto | null;
  effectiveStorageLimitBytes: number;
  totalAllocatedQuotaBytes: number;
}

export function BucketQuotaModal({
  open,
  onClose,
  bucket,
  effectiveStorageLimitBytes,
  totalAllocatedQuotaBytes,
}: BucketQuotaModalProps) {
  const queryClient = useQueryClient();
  const [quotaAmount, setQuotaAmount] = useState('1');
  const [quotaUnit, setQuotaUnit] = useState<QuotaUnit>('GB');
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open && bucket) {
      const initial = toQuotaInputState(bucket.quotaBytes);
      setQuotaAmount(initial.amount);
      setQuotaUnit(initial.unit);
      setServerError(null);
    }
  }, [open, bucket]);

  const updateMutation = useMutation({
    mutationFn: async (payload: { bucketId: string; quotaBytes: number }) => {
      const validated = updateBucketQuotaSchema.parse({ quotaBytes: payload.quotaBytes });
      return apiFetch<BucketDto>(`/api/buckets/${payload.bucketId}/quota`, {
        method: 'PATCH',
        body: JSON.stringify(validated),
      });
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['/api/buckets'] }),
        queryClient.invalidateQueries({ queryKey: ['/api/buckets/overview'] }),
      ]);
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiClientError) {
        setServerError(err.message);
      } else {
        setServerError('Không thể cập nhật Hard Quota lúc này.');
      }
    },
  });

  if (!bucket) {
    return null;
  }

  const minQuotaBytes = Math.max(1, bucket.usedBytesCached);
  const otherAllocatedBytes = Math.max(0, totalAllocatedQuotaBytes - bucket.quotaBytes);
  const planHeadroomMaxBytes = Math.max(0, effectiveStorageLimitBytes - otherAllocatedBytes);
  const isSoftDowngrade = totalAllocatedQuotaBytes > effectiveStorageLimitBytes;

  const parsedQuotaBytes = parseQuotaBytes(quotaAmount, quotaUnit);

  let validationError: string | null = null;
  if (parsedQuotaBytes === null) {
    validationError = 'Vui lòng nhập hạn mức lớn hơn 0.';
  } else if (parsedQuotaBytes < minQuotaBytes) {
    validationError = `Hard Quota không được nhỏ hơn dung lượng thực dùng (${formatBytes(bucket.usedBytesCached)}).`;
  } else if (parsedQuotaBytes > bucket.quotaBytes && parsedQuotaBytes > planHeadroomMaxBytes) {
    validationError = `Không thể tăng vượt quá dung lượng gói khả dụng (${formatBytes(planHeadroomMaxBytes)}).`;
  }

  const canSubmit =
    parsedQuotaBytes !== null && validationError === null && !updateMutation.isPending;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!bucket || !canSubmit || parsedQuotaBytes === null) {
      return;
    }
    setServerError(null);
    updateMutation.mutate({
      bucketId: bucket.id,
      quotaBytes: parsedQuotaBytes,
    });
  }

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      busy={updateMutation.isPending}
      title="Điều chỉnh Hard Bucket Quota"
      subtitle={bucket.rustfsBucketName}
    >
      {isSoftDowngrade && (
        <output className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-warning">
          <Info className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            Tổng hạn mức đã phân bổ đang cao hơn gói hiện tại (Soft Downgrade). Bạn vẫn có thể thu
            hẹp Hard Quota của bucket xuống tối thiểu bằng dung lượng thực dùng.
          </span>
        </output>
      )}

      {serverError && (
        <div role="alert" className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{serverError}</span>
        </div>
      )}

      <div
        className="p-3.5 rounded-2xl grid grid-cols-2 gap-3 text-xs tabular-nums"
        style={{ backgroundColor: 'var(--md-surface-low)' }}
      >
        <div>
          <div style={{ color: 'var(--md-on-surface-variant)' }}>Đang sử dụng</div>
          <div className="font-mono-tech font-semibold mt-0.5">
            {formatBytes(bucket.usedBytesCached)}
          </div>
        </div>
        <div>
          <div style={{ color: 'var(--md-on-surface-variant)' }}>Quota hiện tại</div>
          <div className="font-mono-tech font-semibold mt-0.5">
            {formatBytes(bucket.quotaBytes)}
          </div>
        </div>
      </div>

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <label htmlFor="edit-bucket-quota" className="font-medium">
              Hard Bucket Quota mới
            </label>
            <span className="tabular-nums" style={{ color: 'var(--md-on-surface-variant)' }}>
              Trần tăng tối đa: {formatBytes(Math.max(bucket.quotaBytes, planHeadroomMaxBytes))}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <input
              id="edit-bucket-quota"
              name="quotaAmount"
              type="number"
              min="0.1"
              step="any"
              value={quotaAmount}
              onChange={(e) => {
                setQuotaAmount(e.target.value);
                if (serverError) {
                  setServerError(null);
                }
              }}
              aria-invalid={Boolean(validationError)}
              aria-describedby={validationError ? 'edit-bucket-quota-error' : undefined}
              className="md-input flex-1 min-w-0 min-h-11 px-3.5 py-2 text-xs font-mono-tech tabular-nums"
            />
            <label htmlFor="edit-bucket-quota-unit" className="sr-only">
              Đơn vị dung lượng
            </label>
            <M3Select<QuotaUnit>
              id="edit-bucket-quota-unit"
              ariaLabel="Đơn vị dung lượng"
              value={quotaUnit}
              options={[
                { value: 'GB', label: 'GB' },
                { value: 'MB', label: 'MB' },
              ]}
              onValueChange={setQuotaUnit}
              searchable={false}
              mono={true}
              className="w-24 shrink-0"
            />
          </div>

          {validationError && (
            <p
              id="edit-bucket-quota-error"
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {validationError}
            </p>
          )}
        </div>

        <div className="pt-1 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={updateMutation.isPending}
            className="md-btn-outlined min-h-11 px-4 py-2 text-xs"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="md-btn-primary min-h-11 px-4 py-2 text-xs inline-flex items-center justify-center gap-1.5"
          >
            {updateMutation.isPending && (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            )}
            <span>{updateMutation.isPending ? 'Đang lưu...' : 'Lưu hạn mức'}</span>
          </button>
        </div>
      </form>
    </M3Dialog>
  );
}
