'use client';

import { useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  UploadCloud,
  X,
} from 'lucide-react';
import { useEffect } from 'react';
import { formatBytes } from '@/lib/formatters';
import {
  type UploadQueueManager,
  uploadQueueStore,
  useUploadQueue,
} from './upload-queue-store';

export interface UploadQueueWidgetProps {
  store?: UploadQueueManager;
}

export function UploadQueueWidget({ store = uploadQueueStore }: UploadQueueWidgetProps) {
  const queryClient = useQueryClient();
  const { jobs, collapsed, activeCount } = useUploadQueue(store);

  useEffect(() => {
    return store.onJobCompleted((job) => {
      void queryClient.invalidateQueries({
        queryKey: ['/api/buckets', job.bucketId, 'objects'],
      });
      void queryClient.invalidateQueries({
        queryKey: ['media-assets', job.bucketId],
      });
      void queryClient.invalidateQueries({ queryKey: ['/api/buckets'] });
      void queryClient.invalidateQueries({ queryKey: ['/api/buckets/overview'] });
    });
  }, [queryClient, store]);

  if (jobs.length === 0) {
    return null;
  }

  const completedCount = jobs.filter((j) => j.status === 'completed').length;
  const headerText =
    activeCount > 0
      ? `Đang tải lên ${activeCount} tệp`
      : `Đã hoàn tất ${completedCount}/${jobs.length} tệp`;

  return (
    <aside
      aria-label="Hàng đợi tải tệp lên"
      className="fixed bottom-4 right-4 z-40 w-[calc(100vw-2rem)] sm:w-96 md-card overflow-hidden"
    >
      <div
        className="flex items-center justify-between gap-2 px-4 py-2.5"
        style={{
          backgroundColor: 'var(--md-surface-container)',
          borderBottom: collapsed ? 'none' : '1px solid var(--md-outline-variant)',
        }}
      >
        <div className="flex items-center gap-2 min-w-0 text-xs font-semibold">
          <UploadCloud
            className="w-4 h-4 shrink-0"
            style={{ color: 'var(--md-primary)' }}
            aria-hidden="true"
          />
          <output aria-live="polite" className="truncate">
            {headerText}
          </output>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => store.toggleCollapsed()}
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Mở rộng hàng đợi tải lên' : 'Thu gọn hàng đợi tải lên'}
            className="min-h-9 min-w-9 p-2 rounded-full inline-flex items-center justify-center transition-opacity hover:opacity-80"
          >
            {collapsed ? (
              <ChevronUp className="w-4 h-4" aria-hidden="true" />
            ) : (
              <ChevronDown className="w-4 h-4" aria-hidden="true" />
            )}
          </button>

          <button
            type="button"
            disabled={activeCount > 0}
            onClick={() => store.dismissFinished()}
            aria-label="Đóng các tệp đã hoàn tất"
            title={
              activeCount > 0
                ? 'Chờ hoàn tất hoặc hủy các tệp đang tải trước khi đóng'
                : 'Đóng hàng đợi'
            }
            className="min-h-9 min-w-9 p-2 rounded-full inline-flex items-center justify-center transition-opacity hover:opacity-80 disabled:opacity-40"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="max-h-64 overflow-y-auto">
          {jobs.map((job) => {
            const isActive = job.status === 'queued' || job.status === 'uploading';
            const isDone = job.status === 'completed';
            const isFailed = job.status === 'failed';
            const isCancelled = job.status === 'cancelled';

            const barColor = isDone
              ? 'var(--md-success)'
              : isFailed
                ? 'var(--md-error)'
                : isCancelled
                  ? 'var(--md-outline)'
                  : 'var(--md-primary)';

            return (
              <div key={job.id} className="px-4 py-3 space-y-1.5 md-row">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium" title={job.fileName}>
                      {job.fileName}
                    </div>
                    <div
                      className="text-[11px] font-mono-tech tabular-nums"
                      style={{ color: 'var(--md-on-surface-variant)' }}
                    >
                      {formatBytes(job.sizeBytes)}
                      {job.isMultipart ? ' • Multipart' : ' • Single PUT'}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {isDone && (
                      <span
                        className="inline-flex items-center gap-1 text-[11px] font-medium"
                        style={{ color: 'var(--md-success)' }}
                      >
                        <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Hoàn tất</span>
                      </span>
                    )}

                    {isActive && (
                      <>
                        <span
                          className="font-mono-tech text-[11px] tabular-nums"
                          style={{ color: 'var(--md-primary)' }}
                        >
                          {job.progress}% ({job.partsDone}/{job.totalParts} part)
                        </span>
                        <button
                          type="button"
                          onClick={() => void store.cancelJob(job.id)}
                          aria-label={`Hủy tải lên ${job.fileName}`}
                          className="md-btn-outlined min-h-7 px-2.5 py-1 text-[11px]"
                          style={{ color: 'var(--md-error)' }}
                        >
                          Hủy
                        </button>
                      </>
                    )}

                    {isCancelled && (
                      <span
                        className="text-[11px] font-medium"
                        style={{ color: 'var(--md-on-surface-variant)' }}
                      >
                        Đã hủy
                      </span>
                    )}

                    {isFailed && (
                      <span
                        className="inline-flex items-center gap-1 text-[11px] font-medium"
                        style={{ color: 'var(--md-error)' }}
                      >
                        <AlertCircle className="w-3.5 h-3.5" aria-hidden="true" />
                        <span>Thất bại</span>
                      </span>
                    )}
                  </div>
                </div>

                <div
                  role="progressbar"
                  tabIndex={-1}
                  aria-label={`Tiến độ tải lên ${job.fileName}`}
                  aria-valuenow={job.progress}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  className="w-full h-1.5 rounded-full overflow-hidden"
                  style={{ backgroundColor: 'var(--md-surface-container)' }}
                >
                  <div
                    className="h-full rounded-full transition-transform duration-200 origin-left"
                    style={{
                      width: '100%',
                      transform: `scaleX(${Math.max(0, Math.min(100, job.progress)) / 100})`,
                      backgroundColor: barColor,
                    }}
                  />
                </div>

                {isFailed && job.error && (
                  <p className="text-[11px]" style={{ color: 'var(--md-error)' }}>
                    {job.error}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </aside>
  );
}
