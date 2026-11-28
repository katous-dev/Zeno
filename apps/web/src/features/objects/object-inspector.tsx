'use client';

import type { BucketDto, ObjectItemDto, PresignUrlResponseDto } from '@rustfs-cloud/shared';
import { useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  FileArchive,
  FileText,
  Image as ImageIcon,
  Loader2,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { CopyField } from '@/components/copy-field';
import { SideSheet } from '@/components/side-sheet';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { formatBytes, formatDateTime } from '@/lib/formatters';
import {
  getObjectFileName,
  inferContentType,
  isPreviewableImage,
  isPreviewablePdf,
} from './mime-utils';

export interface ObjectInspectorProps {
  bucket: BucketDto;
  object: ObjectItemDto | null;
  onClose: () => void;
  onDeleteObject: (key: string) => void;
  deleting?: boolean;
}

const SHARE_EXPIRES_SEC = 900; // 15 minutes

function fallbackCopyText(text: string): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(textarea);
  return ok;
}

export function ObjectInspector({
  bucket,
  object,
  onClose,
  onDeleteObject,
  deleting = false,
}: ObjectInspectorProps) {
  const [copiedShare, setCopiedShare] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [imageLoadFailed, setImageLoadFailed] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const objectKey = object?.key ?? '';
  const fileName = object ? getObjectFileName(object.key) : '';
  const mimeType = object ? inferContentType(object.key) : 'application/octet-stream';
  const isImage = isPreviewableImage(mimeType);
  const isPdf = isPreviewablePdf(mimeType);

  const [trackedObjectKey, setTrackedObjectKey] = useState(objectKey);
  if (trackedObjectKey !== objectKey) {
    setTrackedObjectKey(objectKey);
    setCopiedShare(false);
    setActionError(null);
    setImageLoadFailed(false);
  }

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const presignPreviewQuery = useQuery({
    queryKey: ['/api/buckets', bucket.id, 'objects/presign-get', objectKey, 'preview'],
    queryFn: () =>
      apiFetch<PresignUrlResponseDto>(`/api/buckets/${bucket.id}/objects/presign-get`, {
        method: 'POST',
        body: JSON.stringify({
          key: objectKey,
          download: false,
          expiresInSec: SHARE_EXPIRES_SEC,
        }),
      }),
    enabled: Boolean(object && objectKey),
    staleTime: 10 * 60 * 1000,
  });

  const shareUrl = presignPreviewQuery.data?.url ?? '';

  async function handleCopyShareUrl() {
    if (!shareUrl) {
      return;
    }
    let copied = false;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(shareUrl);
        copied = true;
      } catch {
        copied = fallbackCopyText(shareUrl);
      }
    } else {
      copied = fallbackCopyText(shareUrl);
    }

    if (copied) {
      setCopiedShare(true);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = setTimeout(() => setCopiedShare(false), 2000);
    }
  }

  async function handleDownload() {
    if (!object) {
      return;
    }
    setDownloading(true);
    setActionError(null);
    try {
      const signed = await apiFetch<PresignUrlResponseDto>(
        `/api/buckets/${bucket.id}/objects/presign-get`,
        {
          method: 'POST',
          body: JSON.stringify({
            key: object.key,
            download: true,
            expiresInSec: SHARE_EXPIRES_SEC,
          }),
        },
      );

      const anchor = document.createElement('a');
      anchor.href = signed.url;
      anchor.download = fileName;
      anchor.rel = 'noopener noreferrer';
      anchor.style.display = 'none';
      document.body.appendChild(anchor);
      anchor.click();
      document.body.removeChild(anchor);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setActionError(err.message);
      } else {
        setActionError('Không thể tạo liên kết tải xuống. Vui lòng thử lại.');
      }
    } finally {
      setDownloading(false);
    }
  }

  return (
    <SideSheet
      open={object !== null}
      onClose={onClose}
      title={fileName || 'Chi tiết đối tượng'}
      subtitle={object?.key}
      footer={
        object ? (
          <div className="space-y-2">
            {actionError && (
              <div
                role="alert"
                className="p-2.5 rounded-xl text-xs flex items-start gap-2 chip-error"
              >
                <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                <span>{actionError}</span>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={downloading}
                onClick={() => void handleDownload()}
                className="md-btn-primary min-h-10 px-3 py-2 text-xs inline-flex items-center justify-center gap-1.5"
              >
                {downloading ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Download className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>Tải xuống</span>
              </button>

              <button
                type="button"
                disabled={deleting}
                onClick={() => onDeleteObject(object.key)}
                className="md-btn-outlined min-h-10 px-3 py-2 text-xs inline-flex items-center justify-center gap-1.5"
                style={{ color: 'var(--md-error)' }}
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Xóa file</span>
              </button>
            </div>
          </div>
        ) : undefined
      }
    >
      {object && (
        <>
          <div
            className="rounded-2xl p-4 min-h-[188px] flex flex-col items-center justify-center text-center overflow-hidden"
            style={{
              backgroundColor: 'var(--md-surface-low)',
              border: '1px solid var(--md-outline-variant)',
            }}
          >
            {presignPreviewQuery.isLoading ? (
              <div className="w-full h-40 rounded-xl animate-pulse flex items-center justify-center">
                <Loader2
                  className="w-5 h-5 animate-spin"
                  style={{ color: 'var(--md-primary)' }}
                  aria-hidden="true"
                />
              </div>
            ) : isImage && shareUrl && !imageLoadFailed ? (
              <div className="w-full space-y-2">
                <img
                  src={shareUrl}
                  alt={fileName}
                  loading="lazy"
                  referrerPolicy="no-referrer"
                  onError={() => setImageLoadFailed(true)}
                  className="max-h-52 w-auto mx-auto rounded-xl object-contain"
                />
                <div
                  className="text-[11px] font-mono-tech"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                >
                  Xem trước hình ảnh (Presigned GET)
                </div>
              </div>
            ) : isPdf && shareUrl ? (
              <div className="w-full space-y-2">
                <iframe
                  src={shareUrl}
                  title={`Xem trước PDF: ${fileName}`}
                  referrerPolicy="no-referrer"
                  className="w-full h-60 rounded-xl border-0 bg-white"
                />
                <div
                  className="text-[11px] font-mono-tech"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                >
                  Xem trước PDF (Presigned GET)
                </div>
              </div>
            ) : (
              <>
                <div
                  className="w-14 h-14 rounded-2xl flex items-center justify-center mb-2.5"
                  style={{
                    backgroundColor: 'var(--md-primary-container)',
                    color: 'var(--md-on-primary-container)',
                  }}
                >
                  {isImage ? (
                    <ImageIcon className="w-7 h-7" aria-hidden="true" />
                  ) : isPdf ? (
                    <FileText className="w-7 h-7" aria-hidden="true" />
                  ) : (
                    <FileArchive className="w-7 h-7" aria-hidden="true" />
                  )}
                </div>
                <div className="text-xs font-medium">Đối tượng nhị phân</div>
                <div
                  className="text-[11px] font-mono-tech mt-1"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                >
                  {mimeType}
                </div>
              </>
            )}
          </div>

          <div className="space-y-2.5 text-xs">
            <div
              className="flex items-center justify-between gap-2 py-1.5"
              style={{ borderBottom: '1px solid var(--md-outline-variant)' }}
            >
              <span style={{ color: 'var(--md-on-surface-variant)' }}>Bucket</span>
              <span className="font-mono-tech truncate">{bucket.rustfsBucketName}</span>
            </div>

            <div
              className="space-y-1.5 py-1.5"
              style={{ borderBottom: '1px solid var(--md-outline-variant)' }}
            >
              <div style={{ color: 'var(--md-on-surface-variant)' }}>Object Key</div>
              <CopyField
                value={object.key}
                label="Object Key"
                truncate={false}
                className="w-full"
              />
            </div>

            <div
              className="flex items-center justify-between gap-2 py-1.5"
              style={{ borderBottom: '1px solid var(--md-outline-variant)' }}
            >
              <span style={{ color: 'var(--md-on-surface-variant)' }}>Kích thước</span>
              <span className="font-mono-tech tabular-nums">{formatBytes(object.sizeBytes)}</span>
            </div>

            <div
              className="flex items-center justify-between gap-2 py-1.5"
              style={{ borderBottom: '1px solid var(--md-outline-variant)' }}
            >
              <span style={{ color: 'var(--md-on-surface-variant)' }}>Cập nhật</span>
              <span className="tabular-nums">{formatDateTime(object.lastModified)}</span>
            </div>

            {object.etag && (
              <div
                className="flex items-center justify-between gap-2 py-1.5"
                style={{ borderBottom: '1px solid var(--md-outline-variant)' }}
              >
                <span style={{ color: 'var(--md-on-surface-variant)' }}>ETag</span>
                <span className="font-mono-tech truncate max-w-[180px]" title={object.etag}>
                  {object.etag}
                </span>
              </div>
            )}

            <div className="flex items-center justify-between gap-2 py-1.5">
              <span style={{ color: 'var(--md-on-surface-variant)' }}>Truy cập</span>
              <span
                className={`text-[11px] px-2.5 py-0.5 rounded-full font-medium ${
                  bucket.isPublicRead ? 'chip-warning' : 'chip-success'
                }`}
              >
                {bucket.isPublicRead ? 'Public Read' : 'Private'}
              </span>
            </div>
          </div>

          <div
            className="p-3.5 rounded-2xl space-y-2.5"
            style={{ backgroundColor: 'var(--md-surface-low)' }}
          >
            <div className="text-xs font-medium flex items-center justify-between">
              <span>Link chia sẻ tạm (15 phút)</span>
              <span className="text-[10px] font-mono-tech" style={{ color: 'var(--md-primary)' }}>
                SigV4
              </span>
            </div>

            {presignPreviewQuery.isError ? (
              <p className="text-xs" style={{ color: 'var(--md-error)' }}>
                Không thể tạo Presigned URL xem trước.
              </p>
            ) : (
              <>
                <div
                  className="text-[11px] font-mono-tech p-2 rounded-xl break-all max-h-20 overflow-y-auto"
                  style={{
                    backgroundColor: 'var(--md-card)',
                    border: '1px solid var(--md-outline-variant)',
                    color: 'var(--md-on-surface-variant)',
                  }}
                >
                  {shareUrl || 'Đang ký Presigned GET URL...'}
                </div>

                <button
                  type="button"
                  disabled={!shareUrl}
                  onClick={() => void handleCopyShareUrl()}
                  className="md-btn-tonal w-full min-h-10 px-3 py-2 text-xs inline-flex items-center justify-center gap-1.5"
                >
                  {copiedShare ? (
                    <>
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Đã sao chép Presigned URL</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                      <span>Sao chép Presigned URL</span>
                    </>
                  )}
                </button>
              </>
            )}
          </div>
        </>
      )}
    </SideSheet>
  );
}
