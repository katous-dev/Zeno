'use client';

import type {
  BucketDto,
  ImageTransformOps,
  MediaAssetDto,
  MediaSignedUrlResponseDto,
  ObjectItemDto,
  PresignUrlResponseDto,
} from '@rustfs-cloud/shared';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  AlertCircle,
  Check,
  Clapperboard,
  Copy,
  Download,
  FileArchive,
  FileText,
  Film,
  Globe,
  Image as ImageIcon,
  Loader2,
  Lock,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { CopyField } from '@/components/copy-field';
import { M3Select } from '@/components/m3-select';
import { SideSheet } from '@/components/side-sheet';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { formatBytes, formatDateTime } from '@/lib/formatters';
import { signMediaUrl } from '@/lib/media-api';
import { HlsStatusBadge } from './hls-status-badge';
import {
  getObjectFileName,
  inferContentType,
  isPreviewableImage,
  isPreviewablePdf,
  isVideoObject,
} from './mime-utils';

export interface ObjectInspectorProps {
  bucket: BucketDto;
  object: ObjectItemDto | null;
  mediaAsset?: MediaAssetDto | null;
  cdnEndpoint?: string;
  onTriggerTranscode?: (key: string) => void;
  isTranscoding?: boolean;
  isOverQuota?: boolean;
  onClose: () => void;
  onDeleteObject: (key: string) => void;
  deleting?: boolean;
}

const SHARE_EXPIRES_SEC = 900; // 15 minutes
const SIGNED_CDN_EXPIRES_SEC = 3600; // 1 hour

type PublicImagePreset = 'thumb' | 'md' | 'lg' | 'orig';
type SignedImagePresetOption = 'default' | 'thumb' | 'md' | 'lg';

const PUBLIC_IMAGE_PRESETS: ReadonlyArray<{ preset: PublicImagePreset; label: string }> = [
  { preset: 'thumb', label: 'Thumbnail (200x200 WebP)' },
  { preset: 'md', label: 'Medium (960w WebP)' },
  { preset: 'lg', label: 'Large (1600w WebP)' },
  { preset: 'orig', label: 'Gốc an toàn (orig)' },
];

const SIGNED_IMAGE_OPS_MAP: Record<SignedImagePresetOption, ImageTransformOps | undefined> = {
  default: undefined,
  thumb: { w: 200, h: 200, fit: 'cover', f: 'webp' },
  md: { w: 960, f: 'webp' },
  lg: { w: 1600, f: 'webp' },
};

function encodeObjectKeyPath(key: string): string {
  return key.split('/').map(encodeURIComponent).join('/');
}

function buildPublicPresetUrl(
  cdnBaseUrl: string,
  rustfsBucketName: string,
  preset: PublicImagePreset,
  key: string,
): string {
  return `${cdnBaseUrl}/p/${preset}/${encodeURIComponent(rustfsBucketName)}/${encodeObjectKeyPath(key)}`;
}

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
  mediaAsset = null,
  cdnEndpoint,
  onTriggerTranscode,
  isTranscoding = false,
  isOverQuota = false,
  onClose,
  onDeleteObject,
  deleting = false,
}: ObjectInspectorProps) {
  const [copiedShare, setCopiedShare] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [imageLoadFailed, setImageLoadFailed] = useState(false);
  const [signedImagePreset, setSignedImagePreset] = useState<SignedImagePresetOption>('default');
  const [signedCdnResult, setSignedCdnResult] = useState<MediaSignedUrlResponseDto | null>(null);
  const [signCdnError, setSignCdnError] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const objectKey = object?.key ?? '';
  const fileName = object ? getObjectFileName(object.key) : '';
  const mimeType = object ? inferContentType(object.key) : 'application/octet-stream';
  const isImage = isPreviewableImage(mimeType);
  const isPdf = isPreviewablePdf(mimeType);
  const isVideo = object ? isVideoObject(object.key, mimeType) : false;

  const activeAsset =
    mediaAsset && !mediaAsset.supersededAt && !mediaAsset.deletedAt ? mediaAsset : null;
  const resolvedCdnEndpoint = (
    cdnEndpoint?.trim() ||
    process.env.NEXT_PUBLIC_CDN_ENDPOINT?.trim() ||
    'http://localhost:8080'
  ).replace(/\/+$/, '');

  const objectScopeKey = `${bucket.id}:${objectKey}:${activeAsset?.id ?? ''}:${activeAsset?.hlsStatus ?? ''}`;
  const [trackedObjectKey, setTrackedObjectKey] = useState(objectScopeKey);
  if (trackedObjectKey !== objectScopeKey) {
    setTrackedObjectKey(objectScopeKey);
    setCopiedShare(false);
    setActionError(null);
    setImageLoadFailed(false);
    setSignedImagePreset('default');
    setSignedCdnResult(null);
    setSignCdnError(null);
  }

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const signCdnMutation = useMutation({
    mutationFn: async () => {
      if (!object) {
        throw new Error('Không tìm thấy đối tượng.');
      }
      if (isVideo && activeAsset?.hlsStatus === 'ready') {
        return signMediaUrl({
          type: 'video_hls',
          assetId: activeAsset.id,
          expiresInSec: SIGNED_CDN_EXPIRES_SEC,
        });
      }
      const ops = isImage ? SIGNED_IMAGE_OPS_MAP[signedImagePreset] : undefined;
      return signMediaUrl({
        type: 'image',
        bucketId: bucket.id,
        key: object.key,
        ...(ops ? { ops } : {}),
        expiresInSec: SIGNED_CDN_EXPIRES_SEC,
      });
    },
    onMutate: () => {
      setSignCdnError(null);
    },
    onSuccess: (res) => {
      setSignedCdnResult(res);
    },
    onError: (err) => {
      if (err instanceof ApiClientError) {
        setSignCdnError(err.message);
      } else {
        setSignCdnError('Không thể tạo link CDN có chữ ký. Vui lòng thử lại.');
      }
    },
  });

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
                  ) : isVideo ? (
                    <Film className="w-7 h-7" aria-hidden="true" />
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

          {isVideo && (
            <div
              className="p-3.5 rounded-2xl space-y-2.5"
              style={{ backgroundColor: 'var(--md-surface-low)' }}
            >
              <div className="text-xs font-medium flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5">
                  <Clapperboard
                    className="w-3.5 h-3.5"
                    style={{ color: 'var(--md-primary)' }}
                    aria-hidden="true"
                  />
                  <span>Video HLS Pipeline</span>
                </span>
                {activeAsset && activeAsset.hlsStatus !== 'none' ? (
                  <HlsStatusBadge status={activeAsset.hlsStatus} />
                ) : (
                  <span className="text-[11px] px-2 py-0.5 rounded-full chip-neutral">
                    Chưa chuyển HLS
                  </span>
                )}
              </div>

              {onTriggerTranscode &&
                (!activeAsset ||
                  activeAsset.hlsStatus === 'none' ||
                  activeAsset.hlsStatus === 'failed') && (
                  <button
                    type="button"
                    disabled={isTranscoding || isOverQuota}
                    onClick={() => onTriggerTranscode(object.key)}
                    className="md-btn-tonal w-full min-h-10 px-3 py-2 text-xs inline-flex items-center justify-center gap-1.5"
                  >
                    {isTranscoding ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Clapperboard className="w-3.5 h-3.5" aria-hidden="true" />
                    )}
                    <span>{isTranscoding ? 'Đang xếp hàng HLS...' : 'Chuyển HLS'}</span>
                  </button>
                )}
            </div>
          )}

          <div
            className="p-3.5 rounded-2xl space-y-2.5"
            style={{ backgroundColor: 'var(--md-surface-low)' }}
          >
            <div className="text-xs font-medium flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5">
                {bucket.isPublicRead ? (
                  <Globe
                    className="w-3.5 h-3.5"
                    style={{ color: 'var(--md-primary)' }}
                    aria-hidden="true"
                  />
                ) : (
                  <Lock
                    className="w-3.5 h-3.5"
                    style={{ color: 'var(--md-success)' }}
                    aria-hidden="true"
                  />
                )}
                <span>Media CDN URLs</span>
              </span>
              <span
                className="text-[10px] font-mono-tech"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                {bucket.isPublicRead ? 'Public' : 'HMAC Signed'}
              </span>
            </div>

            {bucket.cdnEnabled === false ? (
              <p className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
                Media CDN đang tắt cho bucket này. Hãy bật lại trong Cài đặt Media &amp; CORS để
                phân phối URL CDN.
              </p>
            ) : bucket.isPublicRead ? (
              <div className="space-y-2.5">
                {isImage ? (
                  PUBLIC_IMAGE_PRESETS.map(({ preset, label }) => {
                    const url = buildPublicPresetUrl(
                      resolvedCdnEndpoint,
                      bucket.rustfsBucketName,
                      preset,
                      object.key,
                    );
                    return (
                      <div key={preset} className="space-y-1">
                        <div
                          className="text-[10px] uppercase tracking-wider font-medium"
                          style={{ color: 'var(--md-on-surface-variant)' }}
                        >
                          {label}
                        </div>
                        <CopyField
                          value={url}
                          label={`CDN ${preset}`}
                          truncate={false}
                          className="w-full"
                        />
                      </div>
                    );
                  })
                ) : isVideo ? (
                  activeAsset?.hlsStatus === 'ready' ? (
                    <>
                      <div className="space-y-1">
                        <div
                          className="text-[10px] uppercase tracking-wider font-medium"
                          style={{ color: 'var(--md-on-surface-variant)' }}
                        >
                          HLS Master Playlist (.m3u8)
                        </div>
                        <CopyField
                          value={`${resolvedCdnEndpoint}/v/${activeAsset.id}/hls/master.m3u8`}
                          label="HLS Master URL"
                          truncate={false}
                          className="w-full"
                        />
                      </div>

                      <div className="space-y-1">
                        <div
                          className="text-[10px] uppercase tracking-wider font-medium"
                          style={{ color: 'var(--md-on-surface-variant)' }}
                        >
                          Video Poster (.webp)
                        </div>
                        <CopyField
                          value={`${resolvedCdnEndpoint}/v/${activeAsset.id}/poster.webp`}
                          label="Video Poster URL"
                          truncate={false}
                          className="w-full"
                        />
                      </div>
                    </>
                  ) : (
                    <p className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
                      Video chưa hoàn tất chuyển HLS. Sau khi HLS sẵn sàng, URL phát trực tuyến và
                      ảnh bìa sẽ hiển thị tại đây.
                    </p>
                  )
                ) : (
                  <div className="space-y-1">
                    <div
                      className="text-[10px] uppercase tracking-wider font-medium"
                      style={{ color: 'var(--md-on-surface-variant)' }}
                    >
                      CDN Passthrough (orig)
                    </div>
                    <CopyField
                      value={buildPublicPresetUrl(
                        resolvedCdnEndpoint,
                        bucket.rustfsBucketName,
                        'orig',
                        object.key,
                      )}
                      label="CDN orig"
                      truncate={false}
                      className="w-full"
                    />
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-2.5">
                <p className="text-[11px]" style={{ color: 'var(--md-on-surface-variant)' }}>
                  Bucket đang ở chế độ Private. Hệ thống chỉ cấp URL CDN có chữ ký HMAC tạm thời.
                </p>

                {isImage && (
                  <div className="space-y-1">
                    <label
                      htmlFor="inspector-signed-image-preset"
                      className="block text-[10px] uppercase tracking-wider font-medium"
                      style={{ color: 'var(--md-on-surface-variant)' }}
                    >
                      Biến đổi ảnh
                    </label>
                    <M3Select<SignedImagePresetOption>
                      id="inspector-signed-image-preset"
                      value={signedImagePreset}
                      options={[
                        { value: 'default', label: 'Mặc định (Gốc)' },
                        { value: 'thumb', label: 'Thumbnail 200x200 WebP' },
                        { value: 'md', label: 'Medium 960w WebP' },
                        { value: 'lg', label: 'Large 1600w WebP' },
                      ]}
                      onValueChange={(next) => {
                        setSignedImagePreset(next);
                        setSignedCdnResult(null);
                        setSignCdnError(null);
                      }}
                      searchable={false}
                      size="sm"
                      className="w-full"
                    />
                  </div>
                )}

                {signCdnError && (
                  <div
                    role="alert"
                    className="p-2.5 rounded-xl text-xs flex items-start gap-2 chip-error"
                  >
                    <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" aria-hidden="true" />
                    <span>{signCdnError}</span>
                  </div>
                )}

                <button
                  type="button"
                  disabled={signCdnMutation.isPending}
                  onClick={() => signCdnMutation.mutate()}
                  className="md-btn-tonal w-full min-h-10 px-3 py-2 text-xs inline-flex items-center justify-center gap-1.5"
                >
                  {signCdnMutation.isPending ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {signCdnMutation.isPending
                      ? 'Đang ký URL CDN...'
                      : 'Tạo link CDN có chữ ký'}
                  </span>
                </button>

                {signedCdnResult && (
                  <div className="space-y-1">
                    <div
                      className="text-[10px] uppercase tracking-wider font-medium"
                      style={{ color: 'var(--md-on-surface-variant)' }}
                    >
                      Signed CDN URL (Hết hạn: {formatDateTime(signedCdnResult.expiresAt)})
                    </div>
                    <CopyField
                      value={signedCdnResult.url}
                      label="Signed CDN URL"
                      truncate={false}
                      className="w-full"
                    />
                  </div>
                )}
              </div>
            )}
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
