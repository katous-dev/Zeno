'use client';

import { type BucketDto, updateBucketPublicAccessSchema } from '@rustfs-cloud/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, AlertTriangle, Globe, Loader2, Lock } from 'lucide-react';
import { useEffect, useState } from 'react';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { M3Dialog } from './m3-dialog';

export interface PublicAccessModalProps {
  open: boolean;
  onClose: () => void;
  bucket: BucketDto | null;
}

export function PublicAccessModal({ open, onClose, bucket }: PublicAccessModalProps) {
  const queryClient = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open && bucket) {
      setServerError(null);
    }
  }, [open, bucket]);

  const toggleMutation = useMutation({
    mutationFn: async (payload: { bucketId: string; isPublicRead: boolean }) => {
      const validated = updateBucketPublicAccessSchema.parse({
        isPublicRead: payload.isPublicRead,
      });
      return apiFetch<BucketDto>(`/api/buckets/${payload.bucketId}/public-access`, {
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
        setServerError('Không thể cập nhật quyền truy cập công khai lúc này.');
      }
    },
  });

  if (!bucket) {
    return null;
  }

  const nextPublicRead = !bucket.isPublicRead;

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      busy={toggleMutation.isPending}
      title={nextPublicRead ? 'Bật truy cập Public Read?' : 'Chuyển Bucket về chế độ Private?'}
      subtitle={bucket.rustfsBucketName}
    >
      {nextPublicRead ? (
        <div
          role="alert"
          className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-warning"
        >
          <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-semibold">Cảnh báo mở quyền đọc ẩn danh (Anonymous Public Read)</p>
            <p>
              Hệ thống sẽ tắt <strong>Public Access Block</strong> và gắn Bucket Policy cho phép bất
              kỳ ai trên internet tải file trong{' '}
              <code className="font-mono-tech font-semibold">{bucket.rustfsBucketName}</code> mà
              không cần khóa S3. Không lưu dữ liệu nội bộ hoặc nhạy cảm trong bucket này.
            </p>
          </div>
        </div>
      ) : (
        <div
          className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5"
          style={{ backgroundColor: 'var(--md-surface-low)' }}
        >
          <Lock
            className="w-4 h-4 mt-0.5 shrink-0"
            style={{ color: 'var(--md-success)' }}
            aria-hidden="true"
          />
          <span>
            Hệ thống sẽ gỡ Bucket Policy công khai và bật lại <strong>Public Access Block</strong>.
            Mọi truy cập đọc ẩn danh sẽ bị chặn ngay lập tức.
          </span>
        </div>
      )}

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
          disabled={toggleMutation.isPending}
          className="md-btn-outlined min-h-11 px-4 py-2 text-xs"
        >
          Hủy
        </button>
        <button
          type="button"
          disabled={toggleMutation.isPending}
          onClick={() => {
            setServerError(null);
            toggleMutation.mutate({
              bucketId: bucket.id,
              isPublicRead: nextPublicRead,
            });
          }}
          className="md-btn-primary min-h-11 px-4 py-2 text-xs inline-flex items-center justify-center gap-1.5"
        >
          {toggleMutation.isPending ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          ) : nextPublicRead ? (
            <Globe className="w-3.5 h-3.5" aria-hidden="true" />
          ) : (
            <Lock className="w-3.5 h-3.5" aria-hidden="true" />
          )}
          <span>
            {toggleMutation.isPending
              ? 'Đang cập nhật...'
              : nextPublicRead
                ? 'Xác nhận bật Public Read'
                : 'Chuyển về Private'}
          </span>
        </button>
      </div>
    </M3Dialog>
  );
}

export interface DeleteBucketModalProps {
  open: boolean;
  onClose: () => void;
  bucket: BucketDto | null;
  onRequestEmptyBucket: (bucket: BucketDto) => void;
}

export function DeleteBucketModal({
  open,
  onClose,
  bucket,
  onRequestEmptyBucket,
}: DeleteBucketModalProps) {
  const queryClient = useQueryClient();
  const [serverError, setServerError] = useState<string | null>(null);
  const [isBucketNotEmpty, setIsBucketNotEmpty] = useState(false);

  useEffect(() => {
    if (open && bucket) {
      setServerError(null);
      setIsBucketNotEmpty(false);
    }
  }, [open, bucket]);

  const deleteMutation = useMutation({
    mutationFn: async (bucketId: string) => {
      return apiFetch<{ ok: true }>(`/api/buckets/${bucketId}`, {
        method: 'DELETE',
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
        setIsBucketNotEmpty(err.code === 'BUCKET_NOT_EMPTY' || err.status === 409);
      } else {
        setServerError('Không thể xóa bucket lúc này. Vui lòng thử lại.');
        setIsBucketNotEmpty(false);
      }
    },
  });

  if (!bucket) {
    return null;
  }

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      busy={deleteMutation.isPending}
      title="Xác nhận xóa Bucket"
      subtitle={bucket.rustfsBucketName}
    >
      <p className="text-xs leading-relaxed" style={{ color: 'var(--md-on-surface-variant)' }}>
        Bạn có chắc chắn muốn xóa bucket{' '}
        <code
          className="font-mono-tech font-semibold"
          style={{ color: 'var(--md-on-surface)' }}
        >
          {bucket.rustfsBucketName}
        </code>
        ? Thao tác này yêu cầu bucket phải hoàn toàn rỗng, sẽ thu hồi Hard Quota và vô hiệu hóa mọi
        Service Account Key đang gắn riêng với bucket này.
      </p>

      {serverError && (
        <div role="alert" className="p-3.5 rounded-2xl text-xs space-y-2.5 chip-error">
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <div className="space-y-1">
              <p className="font-semibold">{serverError}</p>
              {isBucketNotEmpty && (
                <p>
                  Bucket vẫn còn chứa object hoặc phiên Multipart Upload chưa hoàn tất. Hãy làm rỗng
                  bucket trước khi xóa.
                </p>
              )}
            </div>
          </div>

          {isBucketNotEmpty && (
            <div>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onRequestEmptyBucket(bucket);
                }}
                className="md-btn-tonal min-h-9 px-3.5 py-1.5 text-xs"
              >
                Mở hộp thoại Làm rỗng Bucket
              </button>
            </div>
          )}
        </div>
      )}

      <div className="pt-1 flex flex-wrap justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          disabled={deleteMutation.isPending}
          className="md-btn-outlined min-h-11 px-4 py-2 text-xs"
        >
          Hủy
        </button>
        <button
          type="button"
          disabled={deleteMutation.isPending}
          onClick={() => {
            setServerError(null);
            setIsBucketNotEmpty(false);
            deleteMutation.mutate(bucket.id);
          }}
          className="md-btn-primary min-h-11 px-4 py-2 text-xs inline-flex items-center justify-center gap-1.5"
          style={{
            backgroundColor: 'var(--md-error)',
            color: 'var(--md-on-error)',
          }}
        >
          {deleteMutation.isPending && (
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          )}
          <span>{deleteMutation.isPending ? 'Đang xóa...' : 'Xác nhận xóa Bucket'}</span>
        </button>
      </div>
    </M3Dialog>
  );
}
