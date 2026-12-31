'use client';

import type { MediaHlsStatus } from '@rustfs-cloud/shared';

const HLS_STATUS_META: Record<
  Exclude<MediaHlsStatus, 'none'>,
  { label: string; chipClass: string }
> = {
  pending: { label: 'Chờ xử lý', chipClass: 'chip-neutral' },
  processing: { label: 'Đang nén', chipClass: 'chip-primary' },
  ready: { label: 'HLS sẵn sàng', chipClass: 'chip-success' },
  failed: { label: 'Lỗi HLS', chipClass: 'chip-error' },
};

export function HlsStatusBadge({ status }: { status: MediaHlsStatus }) {
  if (status === 'none') {
    return null;
  }
  const meta = HLS_STATUS_META[status];
  return (
    <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium whitespace-nowrap ${meta.chipClass}`}>
      {meta.label}
    </span>
  );
}
