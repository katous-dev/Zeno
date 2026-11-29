'use client';

import type {
  BucketDto,
  ListObjectsResponseDto,
  MediaAssetDto,
  ObjectItemDto,
  PaginatedResponse,
  StorageOverviewDto,
} from '@rustfs-cloud/shared';
import {
  type InfiniteData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  type TableMeta,
  createColumnHelper,
  tableFeatures,
  useTable,
} from '@tanstack/react-table';
import { observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import {
  AlertCircle,
  ChevronRight,
  Clapperboard,
  CornerLeftUp,
  Database,
  FileArchive,
  FileText,
  Film,
  Folder,
  FolderPlus,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  Trash2,
  Upload,
} from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  type ChangeEvent,
  type DragEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { M3Select } from '@/components/m3-select';
import { SkeletonRow } from '@/components/skeleton-row';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { formatBytes, formatDateTime } from '@/lib/formatters';
import { listMediaAssets, triggerObjectTranscode } from '@/lib/media-api';
import { usePortalSideSheet } from '@/lib/portal-slot-context';
import { useGlobalSearch } from '@/lib/ui-context';
import { CreateFolderModal } from './create-folder-modal';
import { HlsStatusBadge } from './hls-status-badge';
import {
  getParentPrefix,
  getRelativeDisplayName,
  inferContentType,
  isVideoObject,
  normalizePrefix,
  splitPrefixSegments,
} from './mime-utils';
import { ObjectInspector } from './object-inspector';
import { uploadQueueStore } from './upload-queue-store';

export type ObjectBrowserRow =
  | {
      id: string;
      kind: 'folder';
      prefix: string;
      displayName: string;
      mimeLabel: string;
      sizeBytes: null;
      lastModified: null;
    }
  | {
      id: string;
      kind: 'file';
      object: ObjectItemDto;
      displayName: string;
      mimeLabel: string;
      sizeBytes: number;
      lastModified: string | null;
    };

const ROW_HEIGHT_PX = 48;
const GRID_COLS_CLASS =
  'grid grid-cols-[44px_minmax(180px,1fr)_120px_96px_136px_176px] items-center';

const objectTableFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof objectTableFeatures, ObjectBrowserRow>();

interface ObjectTableMeta {
  allSelected: boolean;
  hasRows: boolean;
  selectedRowIds: Set<string>;
  mediaAssetByKey: Map<string, MediaAssetDto>;
  transcodingKeys: Set<string>;
  isOverQuota: boolean;
  onToggleAll: (checked: boolean) => void;
  onToggleRow: (rowId: string) => void;
  onTriggerTranscode: (key: string) => void;
}

function getObjectTableMeta(
  meta: TableMeta<typeof objectTableFeatures, ObjectBrowserRow> | undefined,
): ObjectTableMeta | undefined {
  return (meta as { objectBrowser?: ObjectTableMeta } | undefined)?.objectBrowser;
}

const objectBrowserColumns = columnHelper.columns([
  columnHelper.display({
    id: 'select',
    header: ({ table }) => {
      const meta = getObjectTableMeta(table.options.meta);
      return (
        <input
          type="checkbox"
          checked={meta?.allSelected ?? false}
          disabled={!meta?.hasRows}
          onChange={(e) => meta?.onToggleAll(e.target.checked)}
          aria-label="Chọn tất cả đối tượng hiển thị"
          className="w-4 h-4 rounded accent-[var(--md-primary)] cursor-pointer"
        />
      );
    },
    cell: ({ row, table }) => {
      const item = row.original;
      const meta = getObjectTableMeta(table.options.meta);
      const checked = meta?.selectedRowIds.has(item.id) ?? false;
      return (
        <input
          type="checkbox"
          checked={checked}
          onChange={() => meta?.onToggleRow(item.id)}
          onClick={(e) => e.stopPropagation()}
          aria-label={`Chọn ${item.displayName}`}
          className="w-4 h-4 rounded accent-[var(--md-primary)] cursor-pointer"
        />
      );
    },
  }),
  columnHelper.accessor('displayName', {
    header: 'Tên đối tượng',
    cell: ({ row }) => {
      const item = row.original;
      return (
        <div className="flex items-center gap-2.5 min-w-0">
          {renderRowIcon(item)}
          <span
            className={`text-xs truncate ${
              item.kind === 'folder' ? 'font-mono-tech font-semibold' : 'font-medium'
            }`}
            title={item.displayName}
          >
            {item.displayName}
          </span>
        </div>
      );
    },
  }),
  columnHelper.accessor('mimeLabel', {
    header: 'Loại',
    cell: ({ getValue }) => (
      <span
        className="text-xs font-mono-tech truncate block"
        style={{ color: 'var(--md-on-surface-variant)' }}
      >
        {getValue()}
      </span>
    ),
  }),
  columnHelper.accessor('sizeBytes', {
    header: 'Kích thước',
    cell: ({ row }) => (
      <span className="text-xs font-mono-tech tabular-nums">
        {row.original.kind === 'folder' ? '—' : formatBytes(row.original.sizeBytes)}
      </span>
    ),
  }),
  columnHelper.accessor('lastModified', {
    header: 'Cập nhật',
    cell: ({ row }) => (
      <span
        className="text-xs tabular-nums"
        style={{ color: 'var(--md-on-surface-variant)' }}
      >
        {row.original.kind === 'folder'
          ? '—'
          : formatDateTime(row.original.lastModified)}
      </span>
    ),
  }),
  columnHelper.display({
    id: 'mediaHls',
    header: 'Media / HLS',
    cell: ({ row, table }) => {
      const item = row.original;
      if (item.kind === 'folder' || !isVideoObject(item.object.key, item.mimeLabel)) {
        return (
          <span className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
            —
          </span>
        );
      }

      const meta = getObjectTableMeta(table.options.meta);
      const asset = meta?.mediaAssetByKey.get(item.object.key);
      const isTranscoding = meta?.transcodingKeys.has(item.object.key) ?? false;

      if (
        asset &&
        (asset.hlsStatus === 'pending' ||
          asset.hlsStatus === 'processing' ||
          asset.hlsStatus === 'ready')
      ) {
        return <HlsStatusBadge status={asset.hlsStatus} />;
      }

      return (
        <div className="flex items-center gap-1.5 min-w-0">
          {asset?.hlsStatus === 'failed' && <HlsStatusBadge status="failed" />}
          <button
            type="button"
            disabled={isTranscoding || Boolean(meta?.isOverQuota)}
            onClick={(e) => {
              e.stopPropagation();
              meta?.onTriggerTranscode(item.object.key);
            }}
            aria-label={`Chuyển HLS ${item.displayName}`}
            className="md-btn-tonal min-h-8 px-2.5 py-1 text-[11px] inline-flex items-center gap-1 whitespace-nowrap"
          >
            {isTranscoding ? (
              <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
            ) : (
              <Clapperboard className="w-3 h-3" aria-hidden="true" />
            )}
            <span>Chuyển HLS</span>
          </button>
        </div>
      );
    },
  }),
]);

function isEditableOrModalActive(target: EventTarget | null): boolean {
  const candidates = [
    target instanceof HTMLElement ? target : null,
    typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  ];

  for (const el of candidates) {
    if (!el) {
      continue;
    }
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      return true;
    }
    if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
      return true;
    }
    if (el.closest('dialog[open], [role="dialog"], [aria-modal="true"]')) {
      return true;
    }
  }

  if (
    typeof document !== 'undefined' &&
    document.querySelector('dialog[open], [aria-modal="true"]')
  ) {
    return true;
  }

  return false;
}

function renderRowIcon(row: ObjectBrowserRow) {
  if (row.kind === 'folder') {
    return (
      <Folder
        className="w-4 h-4 shrink-0"
        style={{ color: 'var(--md-primary)' }}
        aria-hidden="true"
      />
    );
  }
  if (row.mimeLabel.startsWith('image/')) {
    return (
      <ImageIcon
        className="w-4 h-4 shrink-0"
        style={{ color: 'var(--md-on-surface-variant)' }}
        aria-hidden="true"
      />
    );
  }
  if (row.mimeLabel === 'application/pdf' || row.mimeLabel.startsWith('text/')) {
    return (
      <FileText
        className="w-4 h-4 shrink-0"
        style={{ color: 'var(--md-on-surface-variant)' }}
        aria-hidden="true"
      />
    );
  }
  if (row.mimeLabel.startsWith('video/')) {
    return (
      <Film
        className="w-4 h-4 shrink-0"
        style={{ color: 'var(--md-on-surface-variant)' }}
        aria-hidden="true"
      />
    );
  }
  return (
    <FileArchive
      className="w-4 h-4 shrink-0"
      style={{ color: 'var(--md-on-surface-variant)' }}
      aria-hidden="true"
    />
  );
}

export interface ObjectTableProps {
  rows: ObjectBrowserRow[];
  currentPrefix: string;
  selectedRowIds: Set<string>;
  inspectedKey: string | null;
  mediaAssetByKey: Map<string, MediaAssetDto>;
  transcodingKeys: Set<string>;
  isLoading: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  isOverQuota: boolean;
  onToggleRow: (rowId: string) => void;
  onToggleAll: (checked: boolean) => void;
  onNavigateFolder: (prefix: string) => void;
  onInspectObject: (object: ObjectItemDto) => void;
  onTriggerTranscode: (key: string) => void;
  onDropFiles: (files: FileList | File[]) => void;
  onLoadMore: () => void;
}

export function ObjectTable({
  rows,
  currentPrefix,
  selectedRowIds,
  inspectedKey,
  mediaAssetByKey,
  transcodingKeys,
  isLoading,
  hasNextPage,
  isFetchingNextPage,
  isOverQuota,
  onToggleRow,
  onToggleAll,
  onNavigateFolder,
  onInspectObject,
  onTriggerTranscode,
  onDropFiles,
  onLoadMore,
}: ObjectTableProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dragDepthRef = useRef(0);
  const [dropActive, setDropActive] = useState(false);

  const allSelected =
    rows.length > 0 && rows.every((row) => selectedRowIds.has(row.id));

  const tableMeta = useMemo(
    () =>
      ({
        objectBrowser: {
          allSelected,
          hasRows: rows.length > 0,
          selectedRowIds,
          mediaAssetByKey,
          transcodingKeys,
          isOverQuota,
          onToggleAll,
          onToggleRow,
          onTriggerTranscode,
        },
      }) as unknown as TableMeta<typeof objectTableFeatures, ObjectBrowserRow>,
    [
      allSelected,
      isOverQuota,
      mediaAssetByKey,
      onToggleAll,
      onToggleRow,
      onTriggerTranscode,
      rows.length,
      selectedRowIds,
      transcodingKeys,
    ],
  );

  const table = useTable({
    features: objectTableFeatures,
    columns: objectBrowserColumns,
    data: rows,
    getRowId: (row) => row.id,
    meta: tableMeta,
  });

  const tableRows = table.getRowModel().rows;

  const rowVirtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_HEIGHT_PX,
    getItemKey: (index) => tableRows[index]?.id ?? index,
    overscan: 8,
    initialRect: { width: 1024, height: 480 },
    observeElementRect: (instance, cb) =>
      observeElementRect(instance, (rect) => {
        if (rect.height === 0 && rect.width === 0) {
          cb({ width: 1024, height: 480 });
          return;
        }
        cb(rect);
      }),
  });

  function handleScroll(event: React.UIEvent<HTMLDivElement>) {
    if (!hasNextPage || isFetchingNextPage) {
      return;
    }
    const el = event.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) {
      onLoadMore();
    }
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    if (isOverQuota) {
      return;
    }
    dragDepthRef.current += 1;
    setDropActive(true);
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setDropActive(false);
    }
  }

  function handleDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setDropActive(false);
    if (isOverQuota) {
      return;
    }
    const dropped = event.dataTransfer?.files;
    if (dropped && dropped.length > 0) {
      onDropFiles(dropped);
    }
  }

  const virtualItems = rowVirtualizer.getVirtualItems();

  return (
    <div
      data-testid="object-browser-dropzone"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`md-card overflow-hidden min-w-0 transition-colors ${
        dropActive ? 'drop-active' : ''
      }`}
    >
      {isLoading ? (
        <SkeletonRow count={6} columns={6} />
      ) : (
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="max-h-[560px] overflow-auto min-w-0"
        >
          <table className="w-full min-w-[760px] text-left border-collapse text-sm block">
            <thead
              className="sticky top-0 z-10 block"
              style={{
                backgroundColor: 'var(--md-surface-low)',
                color: 'var(--md-on-surface-variant)',
                borderBottom: '1px solid var(--md-outline-variant)',
              }}
            >
              {table.getHeaderGroups().map((headerGroup) => (
                <tr key={headerGroup.id} className={`${GRID_COLS_CLASS} h-11 text-xs`}>
                  {headerGroup.headers.map((header) => (
                    <th key={header.id} className="px-3 font-medium truncate">
                      {header.isPlaceholder ? null : (
                        <table.FlexRender header={header} />
                      )}
                    </th>
                  ))}
                </tr>
              ))}
            </thead>

            {currentPrefix !== '' && (
              <tbody className="block">
                <tr
                  onClick={() => onNavigateFolder(getParentPrefix(currentPrefix))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onNavigateFolder(getParentPrefix(currentPrefix));
                    }
                  }}
                  tabIndex={0}
                  aria-label="Lùi về thư mục cha"
                  className="md-row h-12 min-h-[48px] max-h-[48px] px-3 flex items-center gap-2 cursor-pointer text-xs font-mono-tech"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                >
                  <td colSpan={6} className="flex items-center gap-2">
                    <CornerLeftUp className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span>.. (Thư mục cha)</span>
                  </td>
                </tr>
              </tbody>
            )}

            {tableRows.length === 0 ? (
              <tbody className="block">
                <tr className="block">
                  <td
                    colSpan={6}
                    className="py-12 px-4 text-center text-xs block"
                    style={{ color: 'var(--md-on-surface-variant)' }}
                  >
                    Thư mục trống — kéo thả tệp vào đây hoặc bấm{' '}
                    <strong className="font-semibold">Tải file lên</strong>.
                  </td>
                </tr>
              </tbody>
            ) : (
              <tbody
                className="block relative"
                style={{ height: `${rowVirtualizer.getTotalSize()}px` }}
              >
                {virtualItems.map((virtualItem) => {
                  const row = tableRows[virtualItem.index];
                  if (!row) {
                    return null;
                  }
                  const item = row.original;
                  const isSelected =
                    item.kind === 'file' && inspectedKey === item.object.key;

                  return (
                    <tr
                      key={row.id}
                      data-virtual-row="true"
                      data-index={virtualItem.index}
                      onClick={() => {
                        if (item.kind === 'folder') {
                          onNavigateFolder(item.prefix);
                        } else {
                          onInspectObject(item.object);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          if (item.kind === 'folder') {
                            onNavigateFolder(item.prefix);
                          } else {
                            onInspectObject(item.object);
                          }
                        }
                      }}
                      tabIndex={0}
                      className={`${GRID_COLS_CLASS} md-row h-12 min-h-[48px] max-h-[48px] cursor-pointer absolute top-0 left-0 w-full ${
                        isSelected ? 'selected' : ''
                      }`}
                      style={{
                        transform: `translateY(${virtualItem.start}px)`,
                      }}
                    >
                      {row.getAllCells().map((cell) => (
                        <td key={cell.id} className="px-3 min-w-0">
                          <table.FlexRender cell={cell} />
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            )}
          </table>
        </div>
      )}

      <div
        className="px-4 py-2.5 text-[11px] flex flex-wrap items-center justify-between gap-2"
        style={{
          backgroundColor: 'var(--md-surface-low)',
          color: 'var(--md-on-surface-variant)',
          borderTop: '1px solid var(--md-outline-variant)',
        }}
      >
        <span className="tabular-nums">
          Hiển thị {rows.length.toLocaleString()} mục (ContinuationToken • Row Virtualization)
        </span>

        <div className="flex items-center gap-3">
          {hasNextPage && (
            <button
              type="button"
              disabled={isFetchingNextPage}
              onClick={onLoadMore}
              className="md-btn-tonal min-h-8 px-3 py-1 text-xs inline-flex items-center gap-1.5"
            >
              {isFetchingNextPage && (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              )}
              <span>{isFetchingNextPage ? 'Đang tải...' : 'Tải thêm'}</span>
            </button>
          )}
          <span className="hidden sm:inline">Kéo-thả tệp vào bảng hoặc dùng nút Tải file lên</span>
        </div>
      </div>
    </div>
  );
}

export interface BucketBrowserScreenProps {
  bucketName: string;
}

export function BucketBrowserScreen({ bucketName }: BucketBrowserScreenProps) {
  const router = useRouter();
  const queryClient = useQueryClient();
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const { searchQuery } = useGlobalSearch();
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [currentPrefix, setCurrentPrefix] = useState('');
  const [selectedRowIds, setSelectedRowIds] = useState<Set<string>>(new Set());
  const [inspectedObject, setInspectedObject] = useState<ObjectItemDto | null>(null);
  const [createFolderOpen, setCreateFolderOpen] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [transcodingKeys, setTranscodingKeys] = useState<Set<string>>(new Set());

  const overviewQuery = useQuery({
    queryKey: ['/api/buckets/overview'],
    queryFn: () => apiFetch<StorageOverviewDto>('/api/buckets/overview'),
    enabled: isAuthenticated,
  });

  const bucketsQuery = useQuery({
    queryKey: ['/api/buckets'],
    queryFn: () => apiFetch<PaginatedResponse<BucketDto>>('/api/buckets'),
    enabled: isAuthenticated,
  });

  const buckets = bucketsQuery.data?.data ?? [];
  const activeBucket = useMemo(
    () =>
      buckets.find(
        (b) => b.rustfsBucketName === bucketName || b.displayName === bucketName,
      ) ?? null,
    [buckets, bucketName],
  );

  const [trackedBucketName, setTrackedBucketName] = useState(bucketName);
  if (trackedBucketName !== bucketName) {
    setTrackedBucketName(bucketName);
    setCurrentPrefix('');
    setSelectedRowIds(new Set());
    setInspectedObject(null);
    setMutationError(null);
  }

  const navigateToPrefix = useCallback((nextPrefix: string) => {
    setCurrentPrefix(normalizePrefix(nextPrefix));
    setSelectedRowIds(new Set());
    setInspectedObject(null);
    setMutationError(null);
  }, []);

  useEffect(() => {
    if (!currentPrefix) {
      return;
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (
        event.key !== 'Backspace' ||
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      ) {
        return;
      }
      if (isEditableOrModalActive(event.target)) {
        return;
      }
      event.preventDefault();
      navigateToPrefix(getParentPrefix(currentPrefix));
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [currentPrefix, navigateToPrefix]);

  const objectsQueryKey = useMemo(
    () => ['/api/buckets', activeBucket?.id ?? '', 'objects', currentPrefix] as const,
    [activeBucket?.id, currentPrefix],
  );

  const objectsInfiniteQuery = useInfiniteQuery({
    queryKey: objectsQueryKey,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => {
      if (!activeBucket) {
        throw new Error('Bucket chưa sẵn sàng');
      }
      const params = new URLSearchParams();
      if (currentPrefix) {
        params.set('prefix', currentPrefix);
      }
      if (pageParam) {
        params.set('cursor', pageParam);
      }
      params.set('limit', '100');
      return apiFetch<ListObjectsResponseDto>(
        `/api/buckets/${activeBucket.id}/objects?${params.toString()}`,
      );
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: Boolean(isAuthenticated && activeBucket),
  });

  const mediaAssetsQuery = useQuery({
    queryKey: ['media-assets', activeBucket?.id ?? ''],
    queryFn: () => {
      if (!activeBucket) {
        throw new Error('Bucket chưa sẵn sàng');
      }
      return listMediaAssets(activeBucket.id);
    },
    enabled: Boolean(isAuthenticated && activeBucket),
    refetchInterval: (query) => {
      const assets = query.state.data ?? [];
      const hasInFlight = assets.some(
        (asset) =>
          !asset.supersededAt &&
          !asset.deletedAt &&
          (asset.hlsStatus === 'pending' || asset.hlsStatus === 'processing'),
      );
      return hasInFlight ? 4000 : false;
    },
  });

  const mediaAssetByKey = useMemo(() => {
    const map = new Map<string, MediaAssetDto>();
    const assets = mediaAssetsQuery.data ?? [];
    for (const asset of assets) {
      if (asset.supersededAt || asset.deletedAt) {
        continue;
      }
      const existing = map.get(asset.objectKey);
      if (!existing || existing.createdAt < asset.createdAt) {
        map.set(asset.objectKey, asset);
      }
    }
    return map;
  }, [mediaAssetsQuery.data]);

  const allRows = useMemo<ObjectBrowserRow[]>(() => {
    const pages = objectsInfiniteQuery.data?.pages ?? [];
    const seenFolders = new Set<string>();
    const seenKeys = new Set<string>();
    const folderRows: ObjectBrowserRow[] = [];
    const fileRows: ObjectBrowserRow[] = [];

    for (const page of pages) {
      for (const folderPrefix of page.folders) {
        if (seenFolders.has(folderPrefix)) {
          continue;
        }
        seenFolders.add(folderPrefix);
        folderRows.push({
          id: `folder:${folderPrefix}`,
          kind: 'folder',
          prefix: folderPrefix,
          displayName: getRelativeDisplayName(folderPrefix, currentPrefix),
          mimeLabel: 'Folder',
          sizeBytes: null,
          lastModified: null,
        });
      }

      for (const obj of page.objects) {
        if (seenKeys.has(obj.key) || (currentPrefix && obj.key === currentPrefix)) {
          continue;
        }
        seenKeys.add(obj.key);
        fileRows.push({
          id: `file:${obj.key}`,
          kind: 'file',
          object: obj,
          displayName: getRelativeDisplayName(obj.key, currentPrefix),
          mimeLabel: inferContentType(obj.key),
          sizeBytes: obj.sizeBytes,
          lastModified: obj.lastModified,
        });
      }
    }

    folderRows.sort((a, b) => a.displayName.localeCompare(b.displayName));
    return [...folderRows, ...fileRows];
  }, [currentPrefix, objectsInfiniteQuery.data?.pages]);

  const filteredRows = useMemo(() => {
    const normalized = searchQuery.trim().toLowerCase();
    if (!normalized) {
      return allRows;
    }
    return allRows.filter((row) => row.displayName.toLowerCase().includes(normalized));
  }, [allRows, searchQuery]);

  // Selective Optimistic UI #1: Create Virtual Folder
  const createFolderMutation = useMutation({
    mutationFn: async (normalizedFullPrefix: string) => {
      if (!activeBucket) {
        throw new Error('Bucket chưa sẵn sàng');
      }
      return apiFetch<{ ok: true; prefix: string }>(
        `/api/buckets/${activeBucket.id}/objects/folders`,
        {
          method: 'POST',
          body: JSON.stringify({ prefix: normalizedFullPrefix }),
        },
      );
    },
    onMutate: async (normalizedFullPrefix) => {
      setMutationError(null);
      await queryClient.cancelQueries({ queryKey: objectsQueryKey });
      const previous =
        queryClient.getQueryData<InfiniteData<ListObjectsResponseDto>>(objectsQueryKey);

      queryClient.setQueryData<InfiniteData<ListObjectsResponseDto>>(
        objectsQueryKey,
        (old) => {
          if (!old || old.pages.length === 0) {
            return {
              pageParams: [undefined],
              pages: [{ folders: [normalizedFullPrefix], objects: [], nextCursor: null }],
            };
          }
          const firstPage = old.pages[0];
          if (!firstPage || firstPage.folders.includes(normalizedFullPrefix)) {
            return old;
          }
          const updatedFirst: ListObjectsResponseDto = {
            ...firstPage,
            folders: [...firstPage.folders, normalizedFullPrefix].sort(),
          };
          return {
            ...old,
            pages: [updatedFirst, ...old.pages.slice(1)],
          };
        },
      );

      return { previous, queryKey: objectsQueryKey };
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.previous !== undefined) {
        queryClient.setQueryData(ctx.queryKey, ctx.previous);
      }
      setMutationError(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể tạo thư mục ảo. Đã khôi phục danh sách.',
      );
    },
    onSuccess: () => {
      if (!activeBucket) {
        return;
      }
      void queryClient.invalidateQueries({
        queryKey: ['/api/buckets', activeBucket.id, 'objects'],
      });
      void queryClient.invalidateQueries({ queryKey: ['/api/buckets/overview'] });
    },
  });

  // Selective Optimistic UI #2: Delete Objects & Virtual Folders
  const deleteItemsMutation = useMutation({
    mutationFn: async ({
      keys,
      folderPrefixes,
    }: {
      keys: string[];
      folderPrefixes: string[];
    }) => {
      if (!activeBucket) {
        throw new Error('Bucket chưa sẵn sàng');
      }

      if (keys.length > 0) {
        for (let i = 0; i < keys.length; i += 1000) {
          const chunk = keys.slice(i, i + 1000);
          await apiFetch<{ ok: true; deletedCount: number }>(
            `/api/buckets/${activeBucket.id}/objects/delete`,
            {
              method: 'POST',
              body: JSON.stringify({ keys: chunk }),
            },
          );
        }
      }

      for (const folderPrefix of folderPrefixes) {
        await apiFetch<{ ok: true; deletedCount: number }>(
          `/api/buckets/${activeBucket.id}/objects/delete`,
          {
            method: 'POST',
            body: JSON.stringify({ folderPrefix }),
          },
        );
      }
    },
    onMutate: async ({ keys, folderPrefixes }) => {
      setMutationError(null);
      await queryClient.cancelQueries({ queryKey: objectsQueryKey });
      const previous =
        queryClient.getQueryData<InfiniteData<ListObjectsResponseDto>>(objectsQueryKey);
      const previousInspected = inspectedObject;
      const previousSelected = new Set(selectedRowIds);

      const keySet = new Set(keys);
      const folderSet = new Set(folderPrefixes);

      queryClient.setQueryData<InfiniteData<ListObjectsResponseDto>>(
        objectsQueryKey,
        (old) => {
          if (!old) {
            return old;
          }
          return {
            ...old,
            pages: old.pages.map((page) => ({
              ...page,
              folders: page.folders.filter((f) => !folderSet.has(f)),
              objects: page.objects.filter((o) => !keySet.has(o.key)),
            })),
          };
        },
      );

      setSelectedRowIds((prev) => {
        const next = new Set(prev);
        for (const k of keys) {
          next.delete(`file:${k}`);
        }
        for (const f of folderPrefixes) {
          next.delete(`folder:${f}`);
        }
        return next;
      });

      if (inspectedObject && keySet.has(inspectedObject.key)) {
        setInspectedObject(null);
      }

      return {
        previous,
        previousInspected,
        previousSelected,
        queryKey: objectsQueryKey,
      };
    },
    onError: (err, _vars, ctx) => {
      if (ctx?.previous !== undefined) {
        queryClient.setQueryData(ctx.queryKey, ctx.previous);
      }
      if (ctx?.previousInspected) {
        setInspectedObject(ctx.previousInspected);
      }
      if (ctx?.previousSelected) {
        setSelectedRowIds(ctx.previousSelected);
      }
      setMutationError(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể xóa đối tượng. Đã khôi phục danh sách.',
      );
    },
    onSuccess: () => {
      if (!activeBucket) {
        return;
      }
      void queryClient.invalidateQueries({
        queryKey: ['/api/buckets', activeBucket.id, 'objects'],
      });
      void queryClient.invalidateQueries({
        queryKey: ['media-assets', activeBucket.id],
      });
      void queryClient.invalidateQueries({ queryKey: ['/api/buckets'] });
      void queryClient.invalidateQueries({ queryKey: ['/api/buckets/overview'] });
    },
  });

  const transcodeMutation = useMutation({
    mutationFn: async (key: string) => {
      if (!activeBucket) {
        throw new Error('Bucket chưa sẵn sàng');
      }
      return triggerObjectTranscode(activeBucket.id, { key });
    },
    onMutate: (key) => {
      setMutationError(null);
      setTranscodingKeys((prev) => {
        const next = new Set(prev);
        next.add(key);
        return next;
      });
    },
    onSuccess: async () => {
      if (!activeBucket) {
        return;
      }
      await queryClient.invalidateQueries({
        queryKey: ['media-assets', activeBucket.id],
      });
    },
    onError: (err) => {
      setMutationError(
        err instanceof ApiClientError
          ? err.message
          : 'Không thể xếp hàng chuyển HLS lúc này. Vui lòng thử lại.',
      );
    },
    onSettled: (_data, _err, key) => {
      setTranscodingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    },
  });

  const handleEnqueueFiles = useCallback(
    (files: FileList | File[]) => {
      if (!activeBucket) {
        return;
      }
      uploadQueueStore.enqueueFiles({
        bucketId: activeBucket.id,
        prefix: currentPrefix,
        files,
      });
    },
    [activeBucket, currentPrefix],
  );

  function handleFileInputChange(event: ChangeEvent<HTMLInputElement>) {
    const files = event.target.files;
    if (files && files.length > 0) {
      handleEnqueueFiles(files);
    }
    event.target.value = '';
  }

  function handleBulkDelete() {
    const keys: string[] = [];
    const folderPrefixes: string[] = [];

    for (const id of selectedRowIds) {
      if (id.startsWith('file:')) {
        keys.push(id.slice('file:'.length));
      } else if (id.startsWith('folder:')) {
        folderPrefixes.push(id.slice('folder:'.length));
      }
    }

    if (keys.length === 0 && folderPrefixes.length === 0) {
      return;
    }

    deleteItemsMutation.mutate({ keys, folderPrefixes });
  }

  const handleToggleRow = useCallback((rowId: string) => {
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(rowId)) {
        next.delete(rowId);
      } else {
        next.add(rowId);
      }
      return next;
    });
  }, []);

  const handleToggleAll = useCallback(
    (checked: boolean) => {
      if (!checked) {
        setSelectedRowIds(new Set());
        return;
      }
      setSelectedRowIds(new Set(filteredRows.map((r) => r.id)));
    },
    [filteredRows],
  );

  const { mutate: mutateDeleteItems, isPending: isDeletingItems } = deleteItemsMutation;

  const handleInspectorDelete = useCallback(
    (key: string) => {
      mutateDeleteItems({ keys: [key], folderPrefixes: [] });
    },
    [mutateDeleteItems],
  );

  const { mutate: mutateTranscode } = transcodeMutation;

  const handleTriggerTranscode = useCallback(
    (key: string) => {
      mutateTranscode(key);
    },
    [mutateTranscode],
  );

  const handleCloseInspector = useCallback(() => {
    setInspectedObject(null);
  }, []);

  const isOverQuota = overviewQuery.data?.isOverQuota ?? false;
  const inspectedMediaAsset = inspectedObject
    ? (mediaAssetByKey.get(inspectedObject.key) ?? null)
    : null;
  const isInspectedTranscoding = inspectedObject
    ? transcodingKeys.has(inspectedObject.key)
    : false;
  const cdnEndpoint = overviewQuery.data?.cdnEndpoint;

  const inspectorNode = useMemo(
    () =>
      activeBucket && inspectedObject ? (
        <ObjectInspector
          bucket={activeBucket}
          object={inspectedObject}
          mediaAsset={inspectedMediaAsset}
          cdnEndpoint={cdnEndpoint}
          onTriggerTranscode={handleTriggerTranscode}
          isTranscoding={isInspectedTranscoding}
          isOverQuota={isOverQuota}
          onClose={handleCloseInspector}
          onDeleteObject={handleInspectorDelete}
          deleting={isDeletingItems}
        />
      ) : null,
    [
      activeBucket,
      cdnEndpoint,
      handleCloseInspector,
      handleInspectorDelete,
      handleTriggerTranscode,
      inspectedMediaAsset,
      inspectedObject,
      isDeletingItems,
      isInspectedTranscoding,
      isOverQuota,
    ],
  );

  const sideSheetDockedInPortal = usePortalSideSheet(inspectorNode);

  const prefixSegments = useMemo(() => splitPrefixSegments(currentPrefix), [currentPrefix]);

  if (!authLoading && !bucketsQuery.isLoading && !activeBucket) {
    return (
      <div className="max-w-3xl mx-auto md-card p-6 space-y-3 text-center">
        <Database
          className="w-8 h-8 mx-auto"
          style={{ color: 'var(--md-primary)' }}
          aria-hidden="true"
        />
        <h1 className="text-base font-semibold">
          Không tìm thấy bucket <code className="font-mono-tech">{bucketName}</code>
        </h1>
        <p className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
          Bucket không tồn tại hoặc bạn không có quyền truy cập.
        </p>
        <div>
          <Link
            href="/buckets"
            className="md-btn-primary min-h-10 px-4 py-2 text-xs inline-flex items-center gap-1.5"
          >
            <span>Quay lại Quản lý Buckets</span>
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-4 min-w-0">
      <div className="flex-1 space-y-4 max-w-6xl mx-auto min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 flex-wrap min-w-0">
            <h1 className="text-xl font-semibold tracking-tight">Object Browser</h1>

            {buckets.length > 0 && (
              <div className="inline-flex items-center gap-1.5">
                <label htmlFor="bucket-switcher-select" className="sr-only">
                  Chuyển đổi Bucket
                </label>
                <M3Select
                  id="bucket-switcher-select"
                  ariaLabel="Chuyển đổi Bucket"
                  value={activeBucket?.rustfsBucketName ?? ''}
                  options={buckets.map((b) => ({
                    value: b.rustfsBucketName,
                    label: b.rustfsBucketName,
                    badge: b.isPublicRead ? 'Public' : 'Private',
                  }))}
                  onValueChange={(next) => {
                    if (next) {
                      router.push(`/buckets/${next}`);
                    }
                  }}
                  mono={true}
                  className="min-w-[230px]"
                />
              </div>
            )}
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {selectedRowIds.size > 0 && (
              <button
                type="button"
                disabled={deleteItemsMutation.isPending}
                onClick={handleBulkDelete}
                className="md-btn-outlined min-h-10 px-3.5 py-2 text-xs inline-flex items-center gap-1.5"
                style={{ color: 'var(--md-error)' }}
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                <span>Xóa ({selectedRowIds.size})</span>
              </button>
            )}

            <button
              type="button"
              disabled={!activeBucket || isOverQuota}
              onClick={() => setCreateFolderOpen(true)}
              className="md-btn-outlined min-h-10 px-3.5 py-2 text-xs inline-flex items-center gap-1.5"
            >
              <FolderPlus className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Thư mục mới</span>
            </button>

            <input
              ref={fileInputRef}
              data-testid="object-upload-file-input"
              type="file"
              multiple
              disabled={!activeBucket || isOverQuota}
              onChange={handleFileInputChange}
              className="sr-only"
              tabIndex={-1}
              aria-hidden="true"
            />
            <button
              type="button"
              disabled={!activeBucket || isOverQuota}
              onClick={() => fileInputRef.current?.click()}
              className="md-btn-primary min-h-10 px-4 py-2 text-xs inline-flex items-center gap-1.5"
            >
              <Upload className="w-3.5 h-3.5" aria-hidden="true" />
              <span>Tải file lên</span>
            </button>
          </div>
        </div>

        {isOverQuota && (
          <div
            role="alert"
            className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-warning"
          >
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <span>
              Tài khoản đang vượt hạn mức gói lưu trữ. Thao tác tải lên và tạo thư mục mới tạm
              khóa; bạn vẫn có thể tải xuống và xóa bớt tệp.
            </span>
          </div>
        )}

        {(mutationError || objectsInfiniteQuery.isError) && (
          <div
            role="alert"
            className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error"
          >
            <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <span>
              {mutationError ??
                'Không thể tải danh sách đối tượng từ RustFS. Vui lòng thử lại.'}
            </span>
          </div>
        )}

        {/* Breadcrumb */}
        <nav
          aria-label="Đường dẫn thư mục S3"
          className="flex items-center gap-1.5 text-xs px-3.5 py-2.5 rounded-2xl overflow-x-auto"
          style={{ backgroundColor: 'var(--md-surface-low)' }}
        >
          <button
            type="button"
            onClick={() => navigateToPrefix('')}
            className="font-mono-tech font-medium hover:underline inline-flex items-center gap-1.5 shrink-0"
            style={{ color: 'var(--md-primary)' }}
          >
            <HardDrive className="w-3.5 h-3.5" aria-hidden="true" />
            <span>{activeBucket?.rustfsBucketName ?? bucketName}</span>
          </button>

          {prefixSegments.map((segment, index) => {
            const targetPrefix = `${prefixSegments.slice(0, index + 1).join('/')}/`;
            const isLast = index === prefixSegments.length - 1;
            return (
              <span key={targetPrefix} className="inline-flex items-center gap-1.5 shrink-0">
                <ChevronRight
                  className="w-3.5 h-3.5 shrink-0"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                  aria-hidden="true"
                />
                <button
                  type="button"
                  onClick={() => navigateToPrefix(targetPrefix)}
                  aria-current={isLast ? 'location' : undefined}
                  className={`font-mono-tech hover:underline ${
                    isLast ? 'font-semibold' : ''
                  }`}
                >
                  {segment}
                </button>
              </span>
            );
          })}
        </nav>

        <ObjectTable
          rows={filteredRows}
          currentPrefix={currentPrefix}
          selectedRowIds={selectedRowIds}
          inspectedKey={inspectedObject?.key ?? null}
          mediaAssetByKey={mediaAssetByKey}
          transcodingKeys={transcodingKeys}
          isLoading={authLoading || bucketsQuery.isLoading || objectsInfiniteQuery.isLoading}
          hasNextPage={Boolean(objectsInfiniteQuery.hasNextPage)}
          isFetchingNextPage={objectsInfiniteQuery.isFetchingNextPage}
          isOverQuota={isOverQuota}
          onToggleRow={handleToggleRow}
          onToggleAll={handleToggleAll}
          onNavigateFolder={navigateToPrefix}
          onInspectObject={(obj) => setInspectedObject(obj)}
          onTriggerTranscode={handleTriggerTranscode}
          onDropFiles={handleEnqueueFiles}
          onLoadMore={() => void objectsInfiniteQuery.fetchNextPage()}
        />

        <CreateFolderModal
          open={createFolderOpen}
          onClose={() => setCreateFolderOpen(false)}
          currentPrefix={currentPrefix}
          onSubmitPrefix={(normalizedFullPrefix) =>
            createFolderMutation.mutate(normalizedFullPrefix)
          }
        />
      </div>

      {!sideSheetDockedInPortal && inspectorNode}
    </div>
  );
}
