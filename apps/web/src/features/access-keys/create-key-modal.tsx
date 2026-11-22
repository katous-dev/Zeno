'use client';

import {
  type AccessKeyScope,
  type BucketDto,
  type CreateAccessKeyResponseDto,
  createAccessKeySchema,
} from '@rustfs-cloud/shared';
import { useQueryClient } from '@tanstack/react-query';
import { AlertCircle, KeyRound, Loader2, ShieldCheck } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { M3Select } from '@/components/m3-select';
import { M3Dialog } from '@/features/buckets/m3-dialog';
import { ApiClientError, apiFetch } from '@/lib/api-client';

export type ExpiryPreset = '30d' | '90d' | '365d' | 'none' | 'custom';

export interface CreateKeyModalProps {
  open: boolean;
  onClose: () => void;
  buckets: BucketDto[];
  onCreated: (created: CreateAccessKeyResponseDto) => void;
}

function createIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `idem-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function computePresetIso(preset: Exclude<ExpiryPreset, 'none' | 'custom'>): string {
  const days = preset === '30d' ? 30 : preset === '90d' ? 90 : 365;
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

export function CreateKeyModal({ open, onClose, buckets, onCreated }: CreateKeyModalProps) {
  const queryClient = useQueryClient();
  const idempotencyKeyRef = useRef<string>('');
  const wasOpenRef = useRef(false);
  const hasFailedAttemptRef = useRef(false);
  const succeededRef = useRef(false);

  if (open && !wasOpenRef.current) {
    idempotencyKeyRef.current = createIdempotencyKey();
    hasFailedAttemptRef.current = false;
    succeededRef.current = false;
  }
  wasOpenRef.current = open;

  const [name, setName] = useState('');
  const [scope, setScope] = useState<AccessKeyScope>('read_write');
  const [expiryPreset, setExpiryPreset] = useState<ExpiryPreset>('90d');
  const [presetIsoValue, setPresetIsoValue] = useState<string>(() => computePresetIso('90d'));
  const [customExpiresAt, setCustomExpiresAt] = useState('');
  const [bucketId, setBucketId] = useState('');
  const [pendingCount, setPendingCount] = useState(0);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setName('');
      setScope('read_write');
      setExpiryPreset('90d');
      setPresetIsoValue(computePresetIso('90d'));
      setCustomExpiresAt('');
      setBucketId('');
      setPendingCount(0);
      setServerError(null);
    }
  }, [open]);

  function markInputChanged() {
    if (hasFailedAttemptRef.current) {
      idempotencyKeyRef.current = createIdempotencyKey();
      hasFailedAttemptRef.current = false;
    }
    if (serverError) {
      setServerError(null);
    }
  }

  let resolvedExpiresAt: string | null = null;
  let expiryError: string | null = null;

  if (expiryPreset === 'none') {
    resolvedExpiresAt = null;
  } else if (expiryPreset === 'custom') {
    if (!customExpiresAt.trim()) {
      expiryError = 'Vui lòng chọn thời điểm hết hạn tùy chỉnh.';
    } else {
      const parsedDate = new Date(customExpiresAt);
      if (Number.isNaN(parsedDate.getTime()) || parsedDate.getTime() <= Date.now()) {
        expiryError = 'Thời điểm hết hạn phải nằm trong tương lai.';
      } else {
        resolvedExpiresAt = parsedDate.toISOString();
      }
    }
  } else {
    resolvedExpiresAt = presetIsoValue;
  }

  const trimmedName = name.trim();
  const nameError =
    name.length > 0 && trimmedName.length === 0
      ? 'Tên gợi nhớ không được để trống.'
      : trimmedName.length > 100
        ? 'Tên gợi nhớ tối đa 100 ký tự.'
        : null;

  const isBusy = pendingCount > 0;
  const canSubmit =
    trimmedName.length >= 1 &&
    trimmedName.length <= 100 &&
    expiryError === null &&
    !isBusy;

  async function submitAccessKey(payload: {
    name: string;
    scope: AccessKeyScope;
    bucketId: string | null;
    expiresAt: string | null;
  }) {
    const idemKey = idempotencyKeyRef.current;
    setPendingCount((c) => c + 1);

    try {
      const validated = createAccessKeySchema.parse(payload);
      const created = await apiFetch<CreateAccessKeyResponseDto>('/api/access-keys', {
        method: 'POST',
        headers: {
          'Idempotency-Key': idemKey,
        },
        body: JSON.stringify(validated),
      });

      if (!succeededRef.current) {
        succeededRef.current = true;
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ['/api/access-keys'] }),
          queryClient.invalidateQueries({ queryKey: ['/api/buckets/overview'] }),
        ]);
        onCreated(created);
        onClose();
      }
    } catch (err) {
      if (succeededRef.current) {
        return;
      }
      hasFailedAttemptRef.current = true;
      if (err instanceof ApiClientError) {
        setServerError(err.message);
      } else {
        setServerError('Không thể tạo Access Key lúc này. Vui lòng thử lại.');
      }
    } finally {
      setPendingCount((c) => Math.max(0, c - 1));
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (trimmedName.length < 1 || trimmedName.length > 100 || expiryError !== null) {
      return;
    }
    setServerError(null);
    void submitAccessKey({
      name: trimmedName,
      scope,
      bucketId: bucketId ? bucketId : null,
      expiresAt: resolvedExpiresAt,
    });
  }

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      busy={isBusy}
      title="Tạo Access Key (Service Account)"
      subtitle="Khóa con gắn Session Policy trực tiếp dưới tài khoản IAM cô lập của bạn."
    >
      {serverError && (
        <div role="alert" className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{serverError}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="create-key-name" className="block text-xs font-medium">
            Tên gợi nhớ
          </label>
          <input
            id="create-key-name"
            name="name"
            type="text"
            maxLength={100}
            autoComplete="off"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              markInputChanged();
            }}
            aria-invalid={Boolean(nameError)}
            aria-describedby={nameError ? 'create-key-name-error' : undefined}
            placeholder="vd: Mobile App Upload"
            className="md-input w-full min-h-11 px-3.5 py-2 text-xs"
          />
          {nameError && (
            <p
              id="create-key-name-error"
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {nameError}
            </p>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="space-y-1.5">
            <label htmlFor="create-key-scope" className="block text-xs font-medium">
              Quyền hạn
            </label>
            <M3Select<AccessKeyScope>
              id="create-key-scope"
              name="scope"
              value={scope}
              options={[
                { value: 'read_write', label: 'Read & Write', description: 'Đọc và ghi đối tượng' },
                { value: 'read_only', label: 'Read Only', description: 'Chỉ đọc đối tượng' },
                { value: 'write_only', label: 'Write Only', description: 'Chỉ tải lên đối tượng' },
              ]}
              onValueChange={(next) => {
                setScope(next);
                markInputChanged();
              }}
              searchable={false}
              className="w-full"
            />
          </div>

          <div className="space-y-1.5">
            <label htmlFor="create-key-expiry" className="block text-xs font-medium">
              Thời hạn hiệu lực
            </label>
            <M3Select<ExpiryPreset>
              id="create-key-expiry"
              name="expiryPreset"
              value={expiryPreset}
              options={[
                { value: '30d', label: '30 ngày' },
                { value: '90d', label: '90 ngày' },
                { value: '365d', label: '1 năm' },
                { value: 'none', label: 'Không hết hạn' },
                { value: 'custom', label: 'Tùy chỉnh...' },
              ]}
              onValueChange={(next) => {
                setExpiryPreset(next);
                if (next === '30d' || next === '90d' || next === '365d') {
                  setPresetIsoValue(computePresetIso(next));
                }
                markInputChanged();
              }}
              searchable={false}
              className="w-full"
            />
          </div>
        </div>

        {expiryPreset === 'custom' && (
          <div className="space-y-1.5">
            <label htmlFor="create-key-custom-expiry" className="block text-xs font-medium">
              Ngày giờ hết hạn tùy chỉnh
            </label>
            <input
              id="create-key-custom-expiry"
              name="customExpiresAt"
              type="datetime-local"
              value={customExpiresAt}
              onChange={(e) => {
                setCustomExpiresAt(e.target.value);
                markInputChanged();
              }}
              aria-invalid={Boolean(expiryError)}
              aria-describedby={expiryError ? 'create-key-expiry-error' : undefined}
              className="md-input w-full min-h-11 px-3.5 py-2 text-xs font-mono-tech tabular-nums"
            />
            {expiryError && (
              <p
                id="create-key-expiry-error"
                role="alert"
                className="text-xs"
                style={{ color: 'var(--md-error)' }}
              >
                {expiryError}
              </p>
            )}
          </div>
        )}

        <div className="space-y-1.5">
          <label htmlFor="create-key-bucket" className="block text-xs font-medium">
            Giới hạn Bucket (Session Policy)
          </label>
          <M3Select
            id="create-key-bucket"
            name="bucketId"
            value={bucketId}
            options={[
              { value: '', label: 'Tất cả bucket của tôi' },
              ...buckets.map((bucket) => ({
                value: bucket.id,
                label: bucket.rustfsBucketName,
                badge: bucket.isPublicRead ? 'Public' : 'Private',
              })),
            ]}
            onValueChange={(next) => {
              setBucketId(next);
              markInputChanged();
            }}
            searchPlaceholder="Tìm tên bucket..."
            mono={true}
            className="w-full"
          />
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
            Secret Access Key chỉ hiển thị <strong>1 lần duy nhất</strong> ngay sau khi tạo và không
            bao giờ được lưu trong cơ sở dữ liệu.
          </span>
        </div>

        <div className="pt-1 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={isBusy}
            className="md-btn-outlined min-h-11 px-4 py-2 text-xs"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="md-btn-primary min-h-11 px-4 py-2 text-xs inline-flex items-center justify-center gap-1.5"
          >
            {isBusy ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{isBusy ? 'Đang tạo...' : 'Tạo khóa'}</span>
          </button>
        </div>
      </form>
    </M3Dialog>
  );
}
