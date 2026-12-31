'use client';

import {
  type BucketDto,
  type CreateMediaApiKeyResponseDto,
  MEDIA_API_KEY_SCOPES,
  type MediaApiKeyScope,
  createMediaApiKeySchema,
} from '@rustfs-cloud/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Clapperboard, Loader2, ShieldCheck } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { M3Select } from '@/components/m3-select';
import { M3Dialog } from '@/features/buckets/m3-dialog';
import { ApiClientError } from '@/lib/api-client';
import { createMediaKey } from '@/lib/media-api';

const SCOPE_DESCRIPTIONS: Record<MediaApiKeyScope, { label: string; description: string }> = {
  upload: {
    label: 'upload',
    description: 'Khởi tạo và hoàn tất upload ảnh/video qua Media API',
  },
  sign_url: {
    label: 'sign_url',
    description: 'Ký URL CDN có thời hạn (HMAC) cho bucket Private',
  },
  read_jobs: {
    label: 'read_jobs',
    description: 'Kiểm tra trạng thái nén HLS và metadata asset',
  },
};

export interface CreateMediaKeyModalProps {
  open: boolean;
  onClose: () => void;
  buckets: BucketDto[];
  onCreated: (created: CreateMediaApiKeyResponseDto) => void;
}

export function CreateMediaKeyModal({
  open,
  onClose,
  buckets,
  onCreated,
}: CreateMediaKeyModalProps) {
  const queryClient = useQueryClient();
  const [name, setName] = useState('');
  const [bucketId, setBucketId] = useState('');
  const [scopes, setScopes] = useState<MediaApiKeyScope[]>([...MEDIA_API_KEY_SCOPES]);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setName('');
      setBucketId('');
      setScopes([...MEDIA_API_KEY_SCOPES]);
      setServerError(null);
    }
  }, [open]);

  const createMutation = useMutation({
    mutationFn: async (payload: {
      name: string;
      bucketId: string | null;
      scopes: MediaApiKeyScope[];
    }) => {
      const validated = createMediaApiKeySchema.parse(payload);
      return createMediaKey({
        name: validated.name,
        bucketId: validated.bucketId ?? null,
        scopes: validated.scopes,
      });
    },
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({ queryKey: ['/api/media/keys'] });
      onCreated(created);
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiClientError) {
        setServerError(err.message);
      } else {
        setServerError('Không thể tạo Media API Key lúc này. Vui lòng thử lại.');
      }
    },
  });

  const trimmedName = name.trim();
  const nameError =
    name.length > 0 && trimmedName.length === 0
      ? 'Tên gợi nhớ không được để trống.'
      : trimmedName.length > 100
        ? 'Tên gợi nhớ tối đa 100 ký tự.'
        : null;
  const scopeError = scopes.length === 0 ? 'Vui lòng chọn ít nhất 1 quyền (scope).' : null;

  const canSubmit =
    trimmedName.length >= 1 &&
    trimmedName.length <= 100 &&
    scopes.length > 0 &&
    !createMutation.isPending;

  function toggleScope(scope: MediaApiKeyScope) {
    setServerError(null);
    setScopes((prev) => {
      if (prev.includes(scope)) {
        return prev.filter((item) => item !== scope);
      }
      return MEDIA_API_KEY_SCOPES.filter((candidate) => candidate === scope || prev.includes(candidate));
    });
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) {
      return;
    }
    setServerError(null);
    createMutation.mutate({
      name: trimmedName,
      bucketId: bucketId ? bucketId : null,
      scopes,
    });
  }

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      busy={createMutation.isPending}
      title="Tạo Media API Key"
      subtitle="Cấp Bearer Token cho ứng dụng ngoài gọi Media Upload, Signing & HLS Jobs."
    >
      {serverError && (
        <div role="alert" className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{serverError}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="media-key-name" className="block text-xs font-medium">
            Tên gợi nhớ
          </label>
          <input
            id="media-key-name"
            name="name"
            type="text"
            maxLength={100}
            autoComplete="off"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (serverError) {
                setServerError(null);
              }
            }}
            aria-invalid={Boolean(nameError)}
            aria-describedby={nameError ? 'media-key-name-error' : undefined}
            placeholder="vd: Next.js Web Backend"
            className="md-input w-full min-h-11 px-3.5 py-2 text-xs"
          />
          {nameError && (
            <p
              id="media-key-name-error"
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {nameError}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <label htmlFor="media-key-bucket" className="block text-xs font-medium">
            Phạm vi Bucket
          </label>
          <M3Select
            id="media-key-bucket"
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
              if (serverError) {
                setServerError(null);
              }
            }}
            searchPlaceholder="Tìm tên bucket..."
            mono={true}
            className="w-full"
          />
        </div>

        <fieldset className="space-y-2">
          <legend className="text-xs font-medium">Quyền hạn (Scopes)</legend>
          <div className="space-y-2">
            {MEDIA_API_KEY_SCOPES.map((scope) => {
              const info = SCOPE_DESCRIPTIONS[scope];
              const checked = scopes.includes(scope);
              const inputId = `media-key-scope-${scope}`;
              return (
                <label
                  key={scope}
                  htmlFor={inputId}
                  className="flex items-start gap-2.5 p-2.5 rounded-2xl cursor-pointer transition-colors"
                  style={{ backgroundColor: 'var(--md-surface-low)' }}
                >
                  <input
                    id={inputId}
                    type="checkbox"
                    checked={checked}
                    disabled={createMutation.isPending}
                    onChange={() => toggleScope(scope)}
                    className="mt-0.5 w-4 h-4 rounded accent-[var(--md-primary)] cursor-pointer"
                  />
                  <div className="min-w-0">
                    <div className="text-xs font-mono-tech font-medium">{info.label}</div>
                    <div
                      className="text-[11px]"
                      style={{ color: 'var(--md-on-surface-variant)' }}
                    >
                      {info.description}
                    </div>
                  </div>
                </label>
              );
            })}
          </div>
          {scopeError && (
            <p role="alert" className="text-xs" style={{ color: 'var(--md-error)' }}>
              {scopeError}
            </p>
          )}
        </fieldset>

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
            API Key và Webhook Secret chỉ hiển thị <strong>1 lần duy nhất</strong> ngay sau khi tạo
            và không thể xem lại từ danh sách.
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
            {createMutation.isPending ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Clapperboard className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            <span>{createMutation.isPending ? 'Đang tạo...' : 'Tạo Media Key'}</span>
          </button>
        </div>
      </form>
    </M3Dialog>
  );
}
