export interface SkeletonRowProps {
  columns?: number;
  count?: number;
  className?: string;
}

const WIDTH_CYCLE = ['w-40', 'w-24', 'w-28', 'w-20', 'w-16'] as const;

export function SkeletonRow({
  columns = 4,
  count = 1,
  className = '',
}: SkeletonRowProps) {
  const safeCount = Math.max(1, count);
  const safeColumns = Math.max(1, columns);
  const rowKeys = Array.from({ length: safeCount }, (_, idx) => `sk-row-${idx + 1}`);
  const colKeys = Array.from({ length: safeColumns }, (_, idx) => ({
    key: `sk-col-${idx + 1}`,
    widthClass: WIDTH_CYCLE[idx % WIDTH_CYCLE.length] ?? 'w-24',
  }));

  return (
    <div aria-busy="true" aria-label="Loading table rows">
      {rowKeys.map((rowKey) => (
        <div
          key={rowKey}
          className={`h-12 min-h-[48px] max-h-[48px] px-4 flex items-center justify-between gap-4 md-row ${className}`.trim()}
        >
          {colKeys.map((col) => (
            <div
              key={`${rowKey}-${col.key}`}
              className={`h-3.5 rounded-full animate-pulse ${col.widthClass}`}
              style={{ backgroundColor: 'var(--md-surface-container)' }}
            />
          ))}
        </div>
      ))}
    </div>
  );
}
