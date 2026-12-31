'use client';

import {
  type BucketDto,
  bucketDisplayNameSchema,
  createBucketSchema,
} from '@rustfs-cloud/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Loader2, ShieldCheck } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { M3Select } from '@/components/m3-select';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { formatBytes } from '@/lib/formatters';
import { M3Dialog } from './m3-dialog';
import {
  BYTES_PER_GIB,
  type QuotaUnit,
  parseQuotaBytes,
  toQuotaInputState,
} from './quota-units';

export interface CreateBucketModalProps {
  open: boolean;
  onClose: () => void;
  bucketPrefix: string;
  remainingQuotaBytes: number;
  isOverQuota?: boolean;
  onCreated?: (bucket: BucketDto) => void;
}

function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

export function CreateBucketModal({
  open,
  onClose,
  bucketPrefix,
  remainingQuotaBytes,
  isOverQuota = false,
  onCreated,
}: CreateBucketModalProps) {
  const queryClient = useQueryClient();
  const idempotencyKeyRef = useRef<string>('');
  const wasOpenRef = useRef(false);

  if (open && !wasOpenRef.current) {
    idempotencyKeyRef.current = createIdempotencyKey();
  }
  wasOpenRef.current = open;

  const initialDefaultBytes = Math.min(1 * BYTES_PER_GIB, Math.max(0, remainingQuotaBytes));
  const initialQuota = toQuotaInputState(initialDefaultBytes);

  const [displayName, setDisplayName] = useState('');
  const [quotaAmount, setQuotaAmount] = useState(initialQuota.amount);
  const [quotaUnit, setQuotaUnit] = useState<QuotaUnit>(initialQuota.unit);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      const nextDefault = toQuotaInputState(
        Math.min(1 * BYTES_PER_GIB, Math.max(0, remainingQuotaBytes)),
      );
      setDisplayName('');
      setQuotaAmount(nextDefault.amount);
      setQuotaUnit(nextDefault.unit);
      setServerError(null);
    }
  }, [open, remainingQuotaBytes]);

  const nameValidation = bucketDisplayNameSchema.safeParse(displayName);
  const nameError =
    displayName.length > 0 && !nameValidation.success
      ? (nameValidation.error.issues[0]?.message ?? 'Tên bucket không hợp lệ')
      : null;

  const parsedQuotaBytes = parseQuotaBytes(quotaAmount, quotaUnit);
  const safeRemainingBytes = Math.max(0, remainingQuotaBytes);

  let quotaError: string | null = null;
  if (safeRemainingBytes <= 0) {
    quotaError = 'Hạn mức gói đã được phân bổ hết. Hãy giảm quota bucket khác trước khi tạo mới.';
  } else if (parsedQuotaBytes === null) {
    quotaError = 'Vui lòng nhập hạn mức Hard Quota lớn hơn 0.';
  } else if (parsedQuotaBytes > safeRemainingBytes) {
    quotaError = `Quota vượt quá hạn mức còn trống (${formatBytes(safeRemainingBytes)}).`;
  }

  const createMutation = useMutation({
    mutationFn: async (payload: { displayName: string; quotaBytes: number }) => {
      const validated = createBucketSchema.parse(payload);
      return apiFetch<BucketDto>('/api/buckets', {
        method: 'POST',
        headers: {
          'Idempotency-Key': idempotencyKeyRef.current,
        },
        body: JSON.stringify(validated),
      });
    },
    onSuccess: async (createdBucket) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['/api/buckets'] }),
        queryClient.invalidateQueries({ queryKey: ['/api/buckets/overview'] }),
      ]);
      onCreated?.(createdBucket);
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiClientError) {
        setServerError(err.message);
      } else {
        setServerError('Không thể tạo bucket lúc này. Vui lòng thử lại.');
      }
    },
  });

  const canSubmit =
    !isOverQuota &&
    nameValidation.success &&
    parsedQuotaBytes !== null &&
    parsedQuotaBytes > 0 &&
    parsedQuotaBytes <= safeRemainingBytes &&
    !createMutation.isPending;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || parsedQuotaBytes === null) {
      return;
    }
    setServerError(null);
    createMutation.mutate({
      displayName: nameValidation.data,
      quotaBytes: parsedQuotaBytes,
    });
  }

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      busy={createMutation.isPending}
      title="Tạo Bucket mới"
      subtitle="Bucket mới sẽ được gắn prefix cố định theo tenant và áp Hard Quota riêng."
    >
      {isOverQuota && (
        <div role="alert" className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>
            Tài khoản đang vượt hạn mức lưu trữ gói. Vui lòng xóa bớt dữ liệu và đồng bộ dung lượng
            trước khi tạo bucket mới.
          </span>
        </div>
      )}

      {serverError && (
        <div role="alert" className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{serverError}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="create-bucket-display-name" className="block text-xs font-medium">
            Tên hiển thị (chữ thường, số, dấu gạch ngang, 3–40 ký tự)
          </label>
          <input
            id="create-bucket-display-name"
            name="displayName"
            type="text"
            autoComplete="off"
            value={displayName}
            onChange={(e) => {
              setDisplayName(e.target.value);
              if (serverError) {
                setServerError(null);
              }
            }}
            aria-invalid={Boolean(nameError)}
            aria-describedby={nameError ? 'create-bucket-name-error' : 'create-bucket-s3-preview'}
            placeholder="vd: static-assets"
            className="md-input w-full min-h-11 px-3.5 py-2 text-xs font-mono-tech"
          />
          <div
            id="create-bucket-s3-preview"
            className="text-[11px] flex flex-wrap items-center gap-1"
            style={{ color: 'var(--md-on-surface-variant)' }}
          >
            <span>Tên thật trên RustFS:</span>
            <code
              className="font-mono-tech font-semibold break-all"
              style={{ color: 'var(--md-primary)' }}
            >
              {bucketPrefix}
              {displayName || '...'}
            </code>
          </div>
          {nameError && (
            <p
              id="create-bucket-name-error"
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {nameError}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <label htmlFor="create-bucket-quota" className="font-medium">
              Hard Bucket Quota
            </label>
            <span className="tabular-nums" style={{ color: 'var(--md-on-surface-variant)' }}>
              Còn trống: {formatBytes(safeRemainingBytes)}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <input
              id="create-bucket-quota"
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
              aria-invalid={Boolean(quotaError)}
              aria-describedby={quotaError ? 'create-bucket-quota-error' : undefined}
              className="md-input flex-1 min-w-0 min-h-11 px-3.5 py-2 text-xs font-mono-tech tabular-nums"
            />
            <label htmlFor="create-bucket-quota-unit" className="sr-only">
              Đơn vị dung lượng
            </label>
            <M3Select<QuotaUnit>
              id="create-bucket-quota-unit"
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

          {quotaError && (
            <p
              id="create-bucket-quota-error"
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {quotaError}
            </p>
          )}
        </div>

        <div
          className="p-3 rounded-2xl text-xs flex items-start gap-2.5"
          style={{ backgroundColor: 'var(--md-surface-low)' }}
        >
          <ShieldCheck
            className="w-4 h-4 shrink-0 mt-0.5"
            style={{ color: 'var(--md-success)' }}
            aria-hidden="true"
          />
          <span>
            Mặc định bật <strong>Public Access Block</strong>, tự dọn Multipart treo sau 1 ngày và
            chặn truy cập ẩn danh.
          </span>
        </div>

        <div className="pt-1 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={createMutation.isPending}
            className="md-btn-outlined min-h-11 px-4 py-2 text-xs"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="md-btn-primary min-h-11 px-4 py-2 text-xs inline-flex items-center justify-center gap-1.5"
          >
            {createMutation.isPending && (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            )}
            <span>{createMutation.isPending ? 'Đang tạo...' : 'Tạo Bucket'}</span>
          </button>
        </div>
      </form>
    </M3Dialog>
  );
}
