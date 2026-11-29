'use client';

import {
  type BucketDto,
  type UpdateBucketMediaSettingsInput,
  cdnCorsOriginSchema,
  updateBucketMediaSettingsSchema,
  uploadCorsOriginSchema,
} from '@rustfs-cloud/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Loader2 } from 'lucide-react';
import { type FormEvent, useEffect, useId, useMemo, useState } from 'react';
import type { z } from 'zod';
import { ApiClientError } from '@/lib/api-client';
import { updateBucketMediaSettings } from '@/lib/media-api';
import { M3Dialog } from './m3-dialog';

export interface BucketMediaSettingsDialogProps {
  open: boolean;
  onClose: () => void;
  bucket: BucketDto | null;
}

const MAX_CORS_ORIGINS = 50;

function parseOriginTokens(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

interface OriginValidationResult {
  origins: string[];
  error: string | null;
}

function validateOriginList(
  raw: string,
  schema: z.ZodEffects<z.ZodString, string, string>,
  options: { allowWildcard: boolean; fieldLabel: string },
): OriginValidationResult {
  const tokens = parseOriginTokens(raw);
  const normalized: string[] = [];

  for (const token of tokens) {
    if (!options.allowWildcard && token.includes('*')) {
      return {
        origins: [],
        error: `${options.fieldLabel} không cho phép wildcard "*". Vui lòng nhập origin đầy đủ (ví dụ: https://app.example.com).`,
      };
    }

    const parsed = schema.safeParse(token);
    if (!parsed.success) {
      return {
        origins: [],
        error: options.allowWildcard
          ? `Origin không hợp lệ "${token}". Hãy nhập "*" hoặc origin http/https hợp lệ (không có đường dẫn hoặc dấu / cuối).`
          : `Origin không hợp lệ "${token}". Hãy nhập origin http/https chính xác (không có wildcard "*", đường dẫn, query hoặc dấu / cuối).`,
      };
    }
    normalized.push(parsed.data);
  }

  const unique = Array.from(new Set(normalized));
  if (unique.length > MAX_CORS_ORIGINS) {
    return {
      origins: [],
      error: `${options.fieldLabel} chỉ hỗ trợ tối đa ${MAX_CORS_ORIGINS} origins.`,
    };
  }

  return { origins: unique, error: null };
}

interface MediaSwitchRowProps {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onToggle: (next: boolean) => void;
}

function MediaSwitchRow({
  label,
  description,
  checked,
  disabled = false,
  onToggle,
}: MediaSwitchRowProps) {
  const labelId = useId();
  const descriptionId = useId();

  return (
    <div
      className="p-3.5 rounded-2xl flex items-center justify-between gap-3"
      style={{ backgroundColor: 'var(--md-surface-low)' }}
    >
      <div className="min-w-0 space-y-0.5">
        <div id={labelId} className="text-xs font-medium">
          {label}
        </div>
        <p id={descriptionId} className="text-[11px]" style={{ color: 'var(--md-on-surface-variant)' }}>
          {description}
        </p>
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={descriptionId}
        disabled={disabled}
        onClick={() => onToggle(!checked)}
        className="relative inline-flex h-7 w-12 shrink-0 items-center rounded-full p-1 transition-colors disabled:opacity-50"
        style={{
          backgroundColor: checked ? 'var(--md-primary)' : 'var(--md-outline-variant)',
        }}
      >
        <span
          aria-hidden="true"
          className="inline-block h-5 w-5 rounded-full transition-transform"
          style={{
            backgroundColor: checked ? 'var(--md-on-primary)' : 'var(--md-card)',
            transform: checked ? 'translateX(20px)' : 'translateX(0px)',
          }}
        />
      </button>
    </div>
  );
}

export function BucketMediaSettingsDialog({
  open,
  onClose,
  bucket,
}: BucketMediaSettingsDialogProps) {
  const queryClient = useQueryClient();
  const uploadCorsId = useId();
  const uploadCorsErrorId = useId();
  const cdnCorsId = useId();
  const cdnCorsErrorId = useId();

  const [autoTranscodeVideo, setAutoTranscodeVideo] = useState(false);
  const [cdnEnabled, setCdnEnabled] = useState(true);
  const [uploadCorsText, setUploadCorsText] = useState('');
  const [cdnCorsText, setCdnCorsText] = useState('*');
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open && bucket) {
      setAutoTranscodeVideo(bucket.autoTranscodeVideo ?? false);
      setCdnEnabled(bucket.cdnEnabled ?? true);
      setUploadCorsText((bucket.uploadCorsOrigins ?? []).join('\n'));
      setCdnCorsText((bucket.cdnCorsOrigins ?? ['*']).join('\n'));
      setServerError(null);
    }
  }, [open, bucket]);

  const uploadCorsResult = useMemo(
    () =>
      validateOriginList(uploadCorsText, uploadCorsOriginSchema, {
        allowWildcard: false,
        fieldLabel: 'Upload CORS Origins',
      }),
    [uploadCorsText],
  );

  const cdnCorsResult = useMemo(
    () =>
      validateOriginList(cdnCorsText, cdnCorsOriginSchema, {
        allowWildcard: true,
        fieldLabel: 'CDN CORS Origins',
      }),
    [cdnCorsText],
  );

  const mutation = useMutation({
    mutationFn: async (payload: { bucketId: string; input: UpdateBucketMediaSettingsInput }) => {
      const validated = updateBucketMediaSettingsSchema.parse(payload.input);
      return updateBucketMediaSettings(payload.bucketId, validated);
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
        setServerError('Không thể cập nhật cài đặt Media & CORS lúc này.');
      }
    },
  });

  if (!bucket) {
    return null;
  }

  const hasValidationError = Boolean(uploadCorsResult.error || cdnCorsResult.error);
  const canSubmit = !hasValidationError && !mutation.isPending;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!bucket || !canSubmit) {
      return;
    }

    const candidate: UpdateBucketMediaSettingsInput = {
      autoTranscodeVideo,
      cdnEnabled,
      uploadCorsOrigins: uploadCorsResult.origins,
      cdnCorsOrigins: cdnCorsResult.origins,
    };

    const parsed = updateBucketMediaSettingsSchema.safeParse(candidate);
    if (!parsed.success) {
      return;
    }

    setServerError(null);
    mutation.mutate({
      bucketId: bucket.id,
      input: parsed.data,
    });
  }

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      busy={mutation.isPending}
      title="Cài đặt Media & CORS"
      subtitle={bucket.rustfsBucketName}
    >
      {serverError && (
        <div role="alert" className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{serverError}</span>
        </div>
      )}

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div className="space-y-2.5">
          <MediaSwitchRow
            label="Auto-transcode Video (HLS)"
            description="Tự động tạo bản phát HLS (360p/720p/1080p) khi tải video lên bucket."
            checked={autoTranscodeVideo}
            disabled={mutation.isPending}
            onToggle={(next) => {
              setAutoTranscodeVideo(next);
              if (serverError) {
                setServerError(null);
              }
            }}
          />

          <MediaSwitchRow
            label="Bật Media CDN"
            description="Cho phép phân phối ảnh biến đổi và luồng HLS qua CDN endpoint."
            checked={cdnEnabled}
            disabled={mutation.isPending}
            onToggle={(next) => {
              setCdnEnabled(next);
              if (serverError) {
                setServerError(null);
              }
            }}
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor={uploadCorsId} className="block text-xs font-medium">
            Upload CORS Origins
          </label>
          <textarea
            id={uploadCorsId}
            name="uploadCorsOrigins"
            rows={3}
            value={uploadCorsText}
            onChange={(e) => {
              setUploadCorsText(e.target.value);
              if (serverError) {
                setServerError(null);
              }
            }}
            placeholder={'https://app.example.com\nhttps://studio.example.com'}
            aria-invalid={Boolean(uploadCorsResult.error)}
            aria-describedby={uploadCorsResult.error ? uploadCorsErrorId : undefined}
            className="md-input w-full px-3.5 py-2.5 text-xs font-mono-tech resize-y"
          />
          <p className="text-[11px]" style={{ color: 'var(--md-on-surface-variant)' }}>
            Phân tách bằng dấu phẩy hoặc xuống dòng. Không hỗ trợ wildcard <code>*</code>; hệ thống
            luôn giữ nguyên origin của Portal trên RustFS.
          </p>
          {uploadCorsResult.error && (
            <p
              id={uploadCorsErrorId}
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {uploadCorsResult.error}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <label htmlFor={cdnCorsId} className="block text-xs font-medium">
            CDN CORS Origins
          </label>
          <textarea
            id={cdnCorsId}
            name="cdnCorsOrigins"
            rows={2}
            value={cdnCorsText}
            onChange={(e) => {
              setCdnCorsText(e.target.value);
              if (serverError) {
                setServerError(null);
              }
            }}
            placeholder="*"
            aria-invalid={Boolean(cdnCorsResult.error)}
            aria-describedby={cdnCorsResult.error ? cdnCorsErrorId : undefined}
            className="md-input w-full px-3.5 py-2.5 text-xs font-mono-tech resize-y"
          />
          <p className="text-[11px]" style={{ color: 'var(--md-on-surface-variant)' }}>
            Hỗ trợ <code>*</code> hoặc danh sách origin <code>http/https</code> phân tách bằng dấu
            phẩy hoặc xuống dòng.
          </p>
          {cdnCorsResult.error && (
            <p
              id={cdnCorsErrorId}
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {cdnCorsResult.error}
            </p>
          )}
        </div>

        <div className="pt-1 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={mutation.isPending}
            className="md-btn-outlined min-h-11 px-4 py-2 text-xs"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="md-btn-primary min-h-11 px-4 py-2 text-xs inline-flex items-center justify-center gap-1.5"
          >
            {mutation.isPending && (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            )}
            <span>{mutation.isPending ? 'Đang lưu...' : 'Lưu cài đặt'}</span>
          </button>
        </div>
      </form>
    </M3Dialog>
  );
}
