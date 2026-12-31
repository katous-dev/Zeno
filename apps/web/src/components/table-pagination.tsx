'use client';

import { ChevronLeft, ChevronRight, Loader2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { M3Select } from './m3-select';

export interface TablePaginationProps {
  currentPage: number;
  totalItems: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
  pageSizeOptions?: readonly number[];
  hasMoreServerPages?: boolean;
  isLoadingNextPage?: boolean;
  onLoadNextServerPage?: () => void;
  onPrefetchNextServerPage?: () => void;
  totalPagesOverride?: number;
  rangeStartOverride?: number;
  rangeEndOverride?: number;
  compact?: boolean;
}

const DEFAULT_PAGE_SIZE_OPTIONS = [5, 10, 20, 50] as const;

function buildVisiblePages(current: number, total: number): Array<number | 'ellipsis-start' | 'ellipsis-end'> {
  if (total <= 7) {
    return Array.from({ length: total }, (_, idx) => idx + 1);
  }
  const pages: Array<number | 'ellipsis-start' | 'ellipsis-end'> = [1];
  const windowStart = Math.max(2, current - 1);
  const windowEnd = Math.min(total - 1, current + 1);

  if (windowStart > 2) {
    pages.push('ellipsis-start');
  }
  for (let p = windowStart; p <= windowEnd; p += 1) {
    pages.push(p);
  }
  if (windowEnd < total - 1) {
    pages.push('ellipsis-end');
  }
  pages.push(total);
  return pages;
}

export function TablePagination({
  currentPage,
  totalItems,
  pageSize,
  onPageChange,
  onPageSizeChange,
  pageSizeOptions = DEFAULT_PAGE_SIZE_OPTIONS,
  hasMoreServerPages = false,
  isLoadingNextPage = false,
  onLoadNextServerPage,
  onPrefetchNextServerPage,
  totalPagesOverride,
  rangeStartOverride,
  rangeEndOverride,
  compact = false,
}: TablePaginationProps) {
  const loadedPages =
    totalPagesOverride !== undefined
      ? Math.max(1, totalPagesOverride)
      : Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(Math.max(1, currentPage), loadedPages);

  if (totalItems === 0 && !hasMoreServerPages) {
    return null;
  }

  const startItem =
    rangeStartOverride ?? (totalItems === 0 ? 0 : (safePage - 1) * pageSize + 1);
  const endItem = rangeEndOverride ?? Math.min(totalItems, safePage * pageSize);
  const canGoPrev = safePage > 1 && !isLoadingNextPage;
  const canGoNextLoaded = safePage < loadedPages;
  const canGoNextServer = safePage >= loadedPages && hasMoreServerPages && Boolean(onLoadNextServerPage);
  const canGoNext = (canGoNextLoaded || canGoNextServer) && !isLoadingNextPage;

  const visiblePages = buildVisiblePages(safePage, loadedPages);

  return (
    <div
      className={`px-4 py-3 text-xs flex flex-wrap items-center justify-between gap-3 ${
        compact ? 'rounded-2xl mt-2' : ''
      }`}
      style={{
        backgroundColor: 'var(--md-surface-low)',
        color: 'var(--md-on-surface-variant)',
        borderTop: compact ? undefined : '1px solid var(--md-outline-variant)',
      }}
    >
      <div className="flex flex-wrap items-center gap-3">
        <span className="font-mono-tech tabular-nums">
          Hiển thị {startItem}–{endItem} / {totalItems}
          {hasMoreServerPages ? '+' : ''}
        </span>

        {onPageSizeChange && !compact && (
          <div className="flex items-center gap-1.5">
            <label htmlFor="table-page-size-select" className="text-[11px]">
              Số dòng mỗi trang
            </label>
            <M3Select
              id="table-page-size-select"
              ariaLabel="Số dòng mỗi trang"
              value={String(pageSize)}
              options={pageSizeOptions.map((opt) => ({
                value: String(opt),
                label: String(opt),
              }))}
              onValueChange={(val) => onPageSizeChange(Number(val))}
              searchable={false}
              mono={true}
              size="sm"
              className="w-20"
            />
          </div>
        )}
      </div>

      <nav aria-label="Phân trang bảng dữ liệu" className="flex items-center gap-1">
        <button
          type="button"
          disabled={!canGoPrev}
          onClick={() => onPageChange(safePage - 1)}
          aria-label="Trang trước"
          className="md-btn-outlined min-h-9 px-2.5 py-1.5 text-xs inline-flex items-center gap-1 disabled:opacity-40"
        >
          <ChevronLeft className="w-3.5 h-3.5" aria-hidden="true" />
          <span className="hidden sm:inline">Trước</span>
        </button>

        {!compact &&
          visiblePages.map((entry) => {
            if (entry === 'ellipsis-start' || entry === 'ellipsis-end') {
              return (
                <span key={entry} className="px-1.5 text-xs select-none" aria-hidden="true">
                  …
                </span>
              );
            }
            const isCurrent = entry === safePage;
            return (
              <button
                key={entry}
                type="button"
                aria-label={`Trang ${entry}`}
                aria-current={isCurrent ? 'page' : undefined}
                onClick={() => onPageChange(entry)}
                className={`min-h-9 min-w-9 px-2.5 py-1.5 rounded-full text-xs font-mono-tech tabular-nums transition-colors ${
                  isCurrent ? 'md-btn-primary font-semibold' : 'md-btn-outlined'
                }`}
              >
                {entry}
              </button>
            );
          })}

        {compact && (
          <span className="px-2 font-mono-tech tabular-nums text-xs">
            Trang {safePage} / {loadedPages}
          </span>
        )}

        <button
          type="button"
          disabled={!canGoNext}
          onMouseEnter={() => {
            if (canGoNextServer && !isLoadingNextPage && onPrefetchNextServerPage) {
              onPrefetchNextServerPage();
            }
          }}
          onFocus={() => {
            if (canGoNextServer && !isLoadingNextPage && onPrefetchNextServerPage) {
              onPrefetchNextServerPage();
            }
          }}
          onClick={() => {
            if (canGoNextLoaded) {
              onPageChange(safePage + 1);
            } else if (canGoNextServer && onLoadNextServerPage) {
              onLoadNextServerPage();
            }
          }}
          aria-label="Trang sau"
          className="md-btn-outlined min-h-9 px-2.5 py-1.5 text-xs inline-flex items-center gap-1 disabled:opacity-40"
        >
          {isLoadingNextPage ? (
            <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
          ) : null}
          <span className="hidden sm:inline">Sau</span>
          <ChevronRight className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </nav>
    </div>
  );
}

export function useClientPagination<T>(items: readonly T[], initialPageSize = 10) {
  const [pageSize, setPageSizeState] = useState(initialPageSize);
  const [requestedPage, setRequestedPage] = useState(1);

  const totalItems = items.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const currentPage = Math.min(Math.max(1, requestedPage), totalPages);

  const pageItems = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return items.slice(start, start + pageSize);
  }, [items, currentPage, pageSize]);

  function setPage(nextPage: number) {
    setRequestedPage(Math.max(1, nextPage));
  }

  function setPageSize(nextSize: number) {
    setPageSizeState(nextSize);
    setRequestedPage(1);
  }

  return {
    currentPage,
    pageSize,
    totalItems,
    totalPages,
    pageItems,
    setPage,
    setPageSize,
  };
}
