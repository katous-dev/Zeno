'use client';

import {
  type QuotaTone,
  calculateQuotaPercent,
  formatBytes,
  getQuotaTone,
} from '@/lib/formatters';

export interface QuotaBarProps {
  usedBytes: number;
  limitBytes: number;
  label?: string;
  showDetails?: boolean;
  className?: string;
}

const TONE_META: Record<
  QuotaTone,
  { barColor: string; chipClass: string; statusText: string }
> = {
  success: {
    barColor: 'var(--md-success)',
    chipClass: 'chip-success',
    statusText: 'Healthy',
  },
  warning: {
    barColor: 'var(--md-warning)',
    chipClass: 'chip-warning',
    statusText: 'Near limit',
  },
  error: {
    barColor: 'var(--md-error)',
    chipClass: 'chip-error',
    statusText: 'Critical',
  },
};

export function QuotaBar({
  usedBytes,
  limitBytes,
  label,
  showDetails = true,
  className = '',
}: QuotaBarProps) {
  const percent = calculateQuotaPercent(usedBytes, limitBytes);
  const clampedWidth = Math.min(100, Math.max(0, percent));
  const tone = getQuotaTone(percent);
  const meta = TONE_META[tone];
  const ariaLabel = label ? `${label} storage usage` : 'Storage quota usage';

  return (
    <div className={`space-y-1.5 ${className}`.trim()}>
      <div className="flex items-center justify-between gap-2 text-xs">
        {label ? (
          <span className="font-medium truncate">{label}</span>
        ) : (
          <span style={{ color: 'var(--md-on-surface-variant)' }}>{meta.statusText}</span>
        )}
        <span
          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-medium font-mono-tech tabular-nums shrink-0 ${meta.chipClass}`}
        >
          <span>{percent}%</span>
          <span className="sr-only">({meta.statusText})</span>
        </span>
      </div>

      <div
        role="progressbar"
        tabIndex={-1}
        aria-label={ariaLabel}
        aria-valuenow={Math.min(100, percent)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuetext={`${percent}% (${meta.statusText})`}
        className="w-full h-2 rounded-full overflow-hidden"
        style={{ backgroundColor: 'var(--md-surface-container)' }}
      >
        <div
          className="h-full rounded-full transition-[width] duration-300"
          style={{
            width: `${clampedWidth}%`,
            backgroundColor: meta.barColor,
          }}
        />
      </div>

      {showDetails && (
        <div
          className="text-[11px] tabular-nums"
          style={{ color: 'var(--md-on-surface-variant)' }}
        >
          {formatBytes(usedBytes)} / {formatBytes(limitBytes)} used
        </div>
      )}
    </div>
  );
}
