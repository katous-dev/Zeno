import type {
  BucketDto,
  ListObjectsResponseDto,
  MediaAssetDto,
  MediaSignedUrlResponseDto,
  PaginatedResponse,
  StorageOverviewDto,
} from '@rustfs-cloud/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BucketBrowserPage from '@/app/(portal)/buckets/[bucketName]/page';
import ObjectBrowserEntryPage from '@/app/(portal)/browser/page';
import PortalLayout from '@/app/(portal)/layout';
import { API_BASE_URL, clearAccessToken, setAccessToken } from '@/lib/api-client';
import { AuthProvider } from '@/lib/auth-context';
import { UiProvider } from '@/lib/ui-context';
import { uploadQueueStore } from '../upload-queue-store';

const replaceMock = vi.fn();
const pushMock = vi.fn();
let mockBucketParam = 'u1a2b3c4-static-assets';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: pushMock,
    replace: replaceMock,
  }),
  usePathname: () => `/buckets/${mockBucketParam}`,
  useParams: () => ({ bucketName: mockBucketParam }),
  useSearchParams: () => new URLSearchParams(),
}));

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

const SAMPLE_BUCKET_A: BucketDto = {
  id: '11111111-1111-4111-8111-111111111111',
  userId: 'user-1',
  displayName: 'static-assets',
  rustfsBucketName: 'u1a2b3c4-static-assets',
  quotaBytes: 10 * GIB,
  usedBytesCached: 2 * GIB,
  objectCountCached: 142,
  usageSyncedAt: '2026-11-22T06:00:00.000Z',
  isPublicRead: false,
  publicAccessBlock: true,
  createdAt: '2026-11-20T08:00:00.000Z',
  updatedAt: '2026-11-22T06:00:00.000Z',
};

const SAMPLE_BUCKET_B: BucketDto = {
  id: '22222222-2222-4222-8222-222222222222',
  userId: 'user-1',
  displayName: 'public-media',
  rustfsBucketName: 'u1a2b3c4-public-media',
  quotaBytes: 5 * GIB,
  usedBytesCached: 512 * MIB,
  objectCountCached: 18,
  usageSyncedAt: '2026-11-22T06:00:00.000Z',
  isPublicRead: true,
  publicAccessBlock: false,
  createdAt: '2026-11-21T08:00:00.000Z',
  updatedAt: '2026-11-22T06:00:00.000Z',
};

const SAMPLE_OVERVIEW: StorageOverviewDto = {
  totalUsedBytes: 2.5 * GIB,
  totalAllocatedQuotaBytes: 15 * GIB,
  totalObjectCount: 160,
  effectiveStorageLimitBytes: 25 * GIB,
  maxBuckets: 20,
  activeBucketCount: 2,
  maxAccessKeys: 10,
  activeAccessKeyCount: 3,
  maxFileSizeBytes: 5 * GIB,
  planCode: 'pro',
  planName: 'Pro',
  isOverQuota: false,
  s3Endpoint: 'https://s3.rustfs.example.com',
  s3Region: 'us-east-1',
  bucketPrefix: 'u1a2b3c4-',
  lastSyncedAt: '2026-11-22T06:00:00.000Z',
};

const SAMPLE_ME = {
  id: 'user-1',
  email: 'tenant@example.com',
  fullName: 'Tenant One',
  role: 'user',
  status: 'active',
  bucketPrefix: 'u1a2b3c4-',
  planId: 'plan-pro',
  customStorageBytes: null,
  isOverQuota: false,
  createdAt: '2026-11-01T00:00:00.000Z',
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function createWrapper() {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  function FullAppWrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <UiProvider>
          <AuthProvider>{children}</AuthProvider>
        </UiProvider>
      </QueryClientProvider>
    );
  }

  return { FullAppWrapper, queryClient };
}

describe('Task 12: Virtualized Object Browser, SideSheet Inspector & Upload Queue Widget', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    replaceMock.mockReset();
    pushMock.mockReset();
    mockBucketParam = 'u1a2b3c4-static-assets';
    setAccessToken('valid-test-jwt', false);
    uploadQueueStore.clearAll();
  });

  afterEach(() => {
    cleanup();
    uploadQueueStore.clearAll();
    clearAccessToken(false);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('virtualizes 48px rows, paginates via ContinuationToken, and navigates folders with Backspace (ignoring focused inputs)', async () => {
    const page1Objects = Array.from({ length: 100 }, (_, i) => ({
      key: `item-${String(i + 1).padStart(3, '0')}.png`,
      sizeBytes: 1024 * (i + 1),
      lastModified: '2026-11-22T06:00:00.000Z',
      etag: `"etag-${i + 1}"`,
    }));

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: [SAMPLE_BUCKET_A, SAMPLE_BUCKET_B],
          nextCursor: null,
        } satisfies PaginatedResponse<BucketDto>);
      }
      if (url.startsWith(`${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}/objects`)) {
        const parsed = new URL(url);
        const prefix = parsed.searchParams.get('prefix') ?? '';
        const cursor = parsed.searchParams.get('cursor');

        if (prefix === 'banners/') {
          return jsonResponse(200, {
            folders: ['banners/2026/'],
            objects: [
              {
                key: 'banners/campaign-hero.webp',
                sizeBytes: 512_000,
                lastModified: '2026-11-22T07:00:00.000Z',
                etag: '"hero-etag"',
              },
            ],
            nextCursor: null,
          } satisfies ListObjectsResponseDto);
        }

        if (cursor === 'cursor-page-2') {
          return jsonResponse(200, {
            folders: [],
            objects: [
              {
                key: 'page-two-item.pdf',
                sizeBytes: 2_048_000,
                lastModified: '2026-11-22T07:10:00.000Z',
                etag: '"p2-etag"',
              },
            ],
            nextCursor: null,
          } satisfies ListObjectsResponseDto);
        }

        return jsonResponse(200, {
          folders: ['banners/'],
          objects: page1Objects,
          nextCursor: 'cursor-page-2',
        } satisfies ListObjectsResponseDto);
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createWrapper();
    const { container } = render(
      <FullAppWrapper>
        <BucketBrowserPage />
      </FullAppWrapper>,
    );

    expect(await screen.findByText('banners/')).toBeDefined();

    // Verify virtualization: 101 items loaded on page 1, only visible + overscan rows mounted in DOM
    const renderedRows = container.querySelectorAll('tr[data-virtual-row="true"]');
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(45);

    // Load next page via ContinuationToken
    const loadMoreBtn = screen.getByRole('button', { name: /Tải thêm/i });
    await act(async () => {
      fireEvent.click(loadMoreBtn);
    });
    expect(await screen.findByText(/102 mục/i)).toBeDefined();

    // Navigate into folder "banners/"
    await act(async () => {
      fireEvent.click(screen.getByText('banners/'));
    });

    expect(await screen.findByText('campaign-hero.webp')).toBeDefined();
    expect(screen.getByText('2026/')).toBeDefined();

    // Pressing Backspace inside an input MUST NOT navigate up
    const tempInput = document.createElement('input');
    document.body.appendChild(tempInput);
    tempInput.focus();
    fireEvent.keyDown(tempInput, { key: 'Backspace', bubbles: true });
    expect(screen.getByText('campaign-hero.webp')).toBeDefined();
    document.body.removeChild(tempInput);

    // Pressing Backspace outside inputs/dialogs navigates up to parent folder (root)
    await act(async () => {
      fireEvent.keyDown(window, { key: 'Backspace' });
    });

    expect(await screen.findByText('banners/')).toBeDefined();
  });

  it('applies selective optimistic UI for creating folders and deleting objects with full rollback on API error', async () => {
    let rejectCreateFolder!: () => void;
    let rejectDeleteObject!: () => void;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: [SAMPLE_BUCKET_A],
          nextCursor: null,
        });
      }
      if (
        url.startsWith(`${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}/objects`) &&
        (!init?.method || init.method === 'GET')
      ) {
        return jsonResponse(200, {
          folders: ['docs/'],
          objects: [
            {
              key: 'keep-me.png',
              sizeBytes: 40_960,
              lastModified: '2026-11-22T06:00:00.000Z',
              etag: '"keep"',
            },
          ],
          nextCursor: null,
        } satisfies ListObjectsResponseDto);
      }
      if (
        url === `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}/objects/folders` &&
        init?.method === 'POST'
      ) {
        return await new Promise<Response>((resolve) => {
          rejectCreateFolder = () =>
            resolve(
              jsonResponse(502, {
                error: {
                  code: 'STORAGE_UNAVAILABLE',
                  message: 'RustFS folder creation failed',
                },
              }),
            );
        });
      }
      if (
        url === `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}/objects/delete` &&
        init?.method === 'POST'
      ) {
        return await new Promise<Response>((resolve) => {
          rejectDeleteObject = () =>
            resolve(
              jsonResponse(502, {
                error: {
                  code: 'STORAGE_UNAVAILABLE',
                  message: 'RustFS object deletion failed',
                },
              }),
            );
        });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createWrapper();
    render(
      <FullAppWrapper>
        <BucketBrowserPage />
      </FullAppWrapper>,
    );

    expect(await screen.findByText('keep-me.png')).toBeDefined();

    // 1. Optimistic folder create -> appears immediately while POST /folders is in-flight
    fireEvent.click(screen.getByRole('button', { name: /Thư mục mới/i }));
    const folderInput = screen.getByLabelText(/Tên thư mục/i);
    fireEvent.change(folderInput, { target: { value: 'optimistic-dir' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Tạo thư mục/i }));
    });

    expect(await screen.findByText('optimistic-dir/')).toBeDefined();

    // Reject POST /folders -> optimistic folder rolls back cleanly
    await act(async () => {
      rejectCreateFolder();
    });

    await waitFor(() => {
      expect(screen.queryByText('optimistic-dir/')).toBeNull();
    });
    expect(screen.getByText(/RustFS folder creation failed/i)).toBeDefined();

    // 2. Optimistic object delete -> disappears immediately while POST /delete is in-flight
    // Also verify checkbox DOM node identity & keyboard focus are preserved across selection toggle!
    const selectAllCheckbox = screen.getByLabelText('Chọn tất cả đối tượng hiển thị');
    const rowCheckbox = screen.getByLabelText('Chọn keep-me.png') as HTMLInputElement;
    rowCheckbox.focus();
    expect(document.activeElement).toBe(rowCheckbox);
    fireEvent.click(rowCheckbox);
    expect(screen.getByLabelText('Chọn keep-me.png')).toBe(rowCheckbox);
    expect(screen.getByLabelText('Chọn tất cả đối tượng hiển thị')).toBe(selectAllCheckbox);
    expect(document.activeElement).toBe(rowCheckbox);
    const bulkDeleteBtn = screen.getByRole('button', { name: /Xóa \(1\)/i });
    await act(async () => {
      fireEvent.click(bulkDeleteBtn);
    });

    await waitFor(() => {
      expect(screen.queryByText('keep-me.png')).toBeNull();
    });

    // Reject POST /delete -> deleted object rolls back cleanly
    await act(async () => {
      rejectDeleteObject();
    });

    expect(await screen.findByText('keep-me.png')).toBeDefined();
    expect(screen.getByText(/RustFS object deletion failed/i)).toBeDefined();
  });

  it('previews image/* and application/pdf in SideSheet via Presigned GET (download: false), copies 15m link, and downloads with download: true', async () => {
    const presignGetCalls: Array<{ key: string; download?: boolean; expiresInSec?: number }> = [];
    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: { writeText: writeTextSpy },
    });

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: [SAMPLE_BUCKET_A],
          nextCursor: null,
        });
      }
      if (url.startsWith(`${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}/objects?`)) {
        return jsonResponse(200, {
          folders: [],
          objects: [
            {
              key: 'photo.png',
              sizeBytes: 120_000,
              lastModified: '2026-11-22T06:00:00.000Z',
              etag: '"img-etag"',
            },
            {
              key: 'guide.pdf',
              sizeBytes: 340_000,
              lastModified: '2026-11-22T06:05:00.000Z',
              etag: '"pdf-etag"',
            },
            {
              key: 'vector.svg',
              sizeBytes: 12_000,
              lastModified: '2026-11-22T06:10:00.000Z',
              etag: '"svg-etag"',
            },
          ],
          nextCursor: null,
        } satisfies ListObjectsResponseDto);
      }
      if (
        url === `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}/objects/presign-get` &&
        init?.method === 'POST'
      ) {
        const body = JSON.parse(String(init.body)) as {
          key: string;
          download?: boolean;
          expiresInSec?: number;
        };
        presignGetCalls.push(body);
        return jsonResponse(200, {
          url: `https://s3.rustfs.example.com/u1a2b3c4-static-assets/${body.key}?dl=${Boolean(
            body.download,
          )}&exp=${body.expiresInSec ?? 900}`,
          expiresInSec: body.expiresInSec ?? 900,
        });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createWrapper();
    render(
      <FullAppWrapper>
        <PortalLayout>
          <BucketBrowserPage />
        </PortalLayout>
      </FullAppWrapper>,
    );

    expect(await screen.findByText('photo.png')).toBeDefined();

    // Open image object in SideSheet Inspector
    await act(async () => {
      fireEvent.click(screen.getByText('photo.png'));
    });

    const previewImg = (await screen.findByAltText('photo.png')) as HTMLImageElement;
    expect(previewImg.src).toContain('photo.png?dl=false&exp=900');
    expect(previewImg.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(presignGetCalls).toContainEqual({
      key: 'photo.png',
      download: false,
      expiresInSec: 900,
    });

    // Copy 15-minute temporary share link
    const copyShareBtn = screen.getByRole('button', { name: /Sao chép Presigned URL/i });
    await act(async () => {
      fireEvent.click(copyShareBtn);
    });
    expect(writeTextSpy).toHaveBeenCalledWith(
      'https://s3.rustfs.example.com/u1a2b3c4-static-assets/photo.png?dl=false&exp=900',
    );

    // Safe attachment download (download: true)
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    const downloadBtn = screen.getByRole('button', { name: /Tải xuống/i });
    await act(async () => {
      fireEvent.click(downloadBtn);
    });

    await waitFor(() => {
      expect(presignGetCalls).toContainEqual({
        key: 'photo.png',
        download: true,
        expiresInSec: 900,
      });
      expect(anchorClickSpy).toHaveBeenCalled();
    });

    // Switch to PDF object -> renders PDF preview iframe
    await act(async () => {
      fireEvent.click(screen.getByText('guide.pdf'));
    });
    const pdfFrame = (await screen.findByTitle(/Xem trước PDF: guide\.pdf/i)) as HTMLIFrameElement;
    expect(pdfFrame.src).toContain('guide.pdf?dl=false&exp=900');
    expect(pdfFrame.getAttribute('referrerpolicy')).toBe('no-referrer');

    // Switch to SVG object -> does NOT render inline <img> preview (binary fallback instead)
    await act(async () => {
      fireEvent.click(screen.getByText('vector.svg'));
    });
    expect(await screen.findByText('image/svg+xml')).toBeDefined();
    expect(screen.queryByAltText('vector.svg')).toBeNull();

    // Verify imageLoadFailed & copiedShare reset cleanly when switching from broken image to another image
    await act(async () => {
      fireEvent.click(screen.getByText('photo.png'));
    });
    const imgNode = await screen.findByAltText('photo.png');
    fireEvent.error(imgNode);
    expect(screen.queryByAltText('photo.png')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByText('guide.pdf'));
    });
    await act(async () => {
      fireEvent.click(screen.getByText('photo.png'));
    });
    expect(await screen.findByAltText('photo.png')).toBeDefined();
    expect(screen.getByRole('button', { name: /Sao chép Presigned URL/i })).toBeDefined();
  });

  it('supports accessible "Tải file lên" button and drag-and-drop into persistent UploadQueueWidget', async () => {
    let listFetchCount = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, SAMPLE_OVERVIEW);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: [SAMPLE_BUCKET_A],
          nextCursor: null,
        });
      }
      if (url.startsWith(`${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}/objects?`)) {
        listFetchCount += 1;
        return jsonResponse(200, {
          folders: [],
          objects: [],
          nextCursor: null,
        } satisfies ListObjectsResponseDto);
      }
      if (
        url === `${API_BASE_URL}/api/buckets/${SAMPLE_BUCKET_A.id}/objects/presign-put` &&
        init?.method === 'POST'
      ) {
        const body = JSON.parse(String(init.body)) as { key: string };
        return jsonResponse(200, {
          url: `https://s3.rustfs.example.com/u1a2b3c4-static-assets/${body.key}`,
          expiresInSec: 900,
        });
      }
      if (url.startsWith('https://s3.rustfs.example.com/')) {
        return new Response(null, { status: 200, headers: { ETag: '"uploaded-etag"' } });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createWrapper();
    render(
      <FullAppWrapper>
        <PortalLayout>
          <BucketBrowserPage />
        </PortalLayout>
      </FullAppWrapper>,
    );

    // Visible keyboard-accessible upload button exists alongside drag-and-drop
    const uploadButton = (await screen.findByRole('button', {
      name: /Tải file lên/i,
    })) as HTMLButtonElement;
    await screen.findByText(/Thư mục trống/i);
    expect(uploadButton.disabled).toBe(false);
    const initialListCount = listFetchCount;

    const fileInput = screen.getByTestId('object-upload-file-input') as HTMLInputElement;
    const sampleFile = new File(['hello rustfs'], 'notes.txt', { type: 'text/plain' });

    await act(async () => {
      fireEvent.change(fileInput, { target: { files: [sampleFile] } });
    });

    await uploadQueueStore.waitForIdle();

    // Floating UploadQueueWidget mounted in PortalLayout displays completed upload & invalidates list
    expect(await screen.findByText('notes.txt')).toBeDefined();
    expect(await screen.findByText('Đã hoàn tất 1/1 tệp')).toBeDefined();
    await waitFor(() => {
      expect(listFetchCount).toBeGreaterThan(initialListCount);
    });

    // Drag-and-drop onto dropzone also enqueues files cleanly
    const dropzone = screen.getByTestId('object-browser-dropzone');
    const droppedFile = new File(['dropped bytes'], 'dropped-banner.png', { type: 'image/png' });
    await act(async () => {
      fireEvent.drop(dropzone, {
        dataTransfer: { files: [droppedFile] },
      });
    });
    await uploadQueueStore.waitForIdle();
    expect(await screen.findByText('dropped-banner.png')).toBeDefined();
    expect(await screen.findByText('Đã hoàn tất 2/2 tệp')).toBeDefined();
  });

  it('redirects /browser to the first bucket when buckets exist and shows M3 create-bucket prompt when empty', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: [SAMPLE_BUCKET_A, SAMPLE_BUCKET_B],
          nextCursor: null,
        });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createWrapper();
    render(
      <FullAppWrapper>
        <ObjectBrowserEntryPage />
      </FullAppWrapper>,
    );

    await waitFor(() => {
      expect(replaceMock).toHaveBeenCalledWith('/buckets/u1a2b3c4-static-assets');
    });

    cleanup();
    replaceMock.mockReset();

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, { data: [], nextCursor: null });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper: EmptyWrapper } = createWrapper();
    render(
      <EmptyWrapper>
        <ObjectBrowserEntryPage />
      </EmptyWrapper>,
    );

    expect(await screen.findByText(/Chưa có Bucket để duyệt đối tượng/i)).toBeDefined();
    expect(screen.getByRole('link', { name: /Đi tới Quản lý Buckets/i })).toBeDefined();
  });

  it('Phase 3 Task 2: renders HLS status badges, triggers manual "Chuyển HLS", and shows Public CDN Preset + HLS/poster URLs for public buckets', async () => {
    mockBucketParam = SAMPLE_BUCKET_B.rustfsBucketName;

    const overviewWithCdn: StorageOverviewDto = {
      ...SAMPLE_OVERVIEW,
      cdnEndpoint: 'https://cdn.rustfs.example.com',
    };

    const publicBucket: BucketDto = {
      ...SAMPLE_BUCKET_B,
      cdnEnabled: true,
    };

    let assets: MediaAssetDto[] = [
      {
        id: 'asset-ready-1',
        userId: 'user-1',
        bucketId: publicBucket.id,
        objectKey: 'clip-ready.mp4',
        kind: 'video',
        sourceSizeBytes: 5 * MIB,
        sourceEtag: '"v1"',
        mimeDetected: 'video/mp4',
        width: 1920,
        height: 1080,
        durationMs: 12_000,
        derivedBucket: 'zeno-media-derived',
        derivedPrefix: 'user-1/b2/asset-ready-1',
        derivedBytes: 2 * MIB,
        hlsStatus: 'ready',
        hlsRenditions: [{ height: 720, width: 1280, bitrateKbps: 2500 }],
        webhookUrl: null,
        supersededAt: null,
        createdAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:05:00.000Z',
        deletedAt: null,
      },
      {
        id: 'asset-proc-2',
        userId: 'user-1',
        bucketId: publicBucket.id,
        objectKey: 'clip-processing.mov',
        kind: 'video',
        sourceSizeBytes: 8 * MIB,
        sourceEtag: '"v2"',
        mimeDetected: 'video/quicktime',
        width: null,
        height: null,
        durationMs: null,
        derivedBucket: null,
        derivedPrefix: null,
        derivedBytes: 0,
        hlsStatus: 'processing',
        hlsRenditions: null,
        webhookUrl: null,
        supersededAt: null,
        createdAt: '2026-11-29T01:00:00.000Z',
        updatedAt: '2026-11-29T01:00:00.000Z',
        deletedAt: null,
      },
      {
        id: 'asset-superseded-old',
        userId: 'user-1',
        bucketId: publicBucket.id,
        objectKey: 'clip-raw.mkv',
        kind: 'video',
        sourceSizeBytes: 4 * MIB,
        sourceEtag: '"old"',
        mimeDetected: 'video/x-matroska',
        width: null,
        height: null,
        durationMs: null,
        derivedBucket: null,
        derivedPrefix: null,
        derivedBytes: 0,
        hlsStatus: 'ready',
        hlsRenditions: null,
        webhookUrl: null,
        supersededAt: '2026-11-29T00:30:00.000Z',
        createdAt: '2026-11-29T00:00:00.000Z',
        updatedAt: '2026-11-29T00:30:00.000Z',
        deletedAt: null,
      },
    ];

    const transcodeCalls: Array<{ key: string }> = [];
    let mediaAssetsFetchCount = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, overviewWithCdn);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: [SAMPLE_BUCKET_A, publicBucket],
          nextCursor: null,
        });
      }
      if (url.startsWith(`${API_BASE_URL}/api/buckets/${publicBucket.id}/objects?`)) {
        return jsonResponse(200, {
          folders: [],
          objects: [
            {
              key: 'hero.webp',
              sizeBytes: 150_000,
              lastModified: '2026-11-29T02:00:00.000Z',
              etag: '"hero-etag"',
            },
            {
              key: 'clip-ready.mp4',
              sizeBytes: 5 * MIB,
              lastModified: '2026-11-29T02:01:00.000Z',
              etag: '"v1"',
            },
            {
              key: 'clip-processing.mov',
              sizeBytes: 8 * MIB,
              lastModified: '2026-11-29T02:02:00.000Z',
              etag: '"v2"',
            },
            {
              key: 'clip-raw.mkv',
              sizeBytes: 4 * MIB,
              lastModified: '2026-11-29T02:03:00.000Z',
              etag: '"v3"',
            },
          ],
          nextCursor: null,
        } satisfies ListObjectsResponseDto);
      }
      if (
        url === `${API_BASE_URL}/api/media/assets?bucketId=${encodeURIComponent(publicBucket.id)}` &&
        method === 'GET'
      ) {
        mediaAssetsFetchCount += 1;
        return jsonResponse(200, assets);
      }
      if (
        url === `${API_BASE_URL}/api/buckets/${publicBucket.id}/objects/transcode` &&
        method === 'POST'
      ) {
        const body = JSON.parse(String(init?.body)) as { key: string };
        transcodeCalls.push(body);
        assets = [
          ...assets,
          {
            id: 'asset-new-pending',
            userId: 'user-1',
            bucketId: publicBucket.id,
            objectKey: body.key,
            kind: 'video',
            sourceSizeBytes: 4 * MIB,
            sourceEtag: '"v3"',
            mimeDetected: 'video/x-matroska',
            width: null,
            height: null,
            durationMs: null,
            derivedBucket: null,
            derivedPrefix: null,
            derivedBytes: 0,
            hlsStatus: 'pending',
            hlsRenditions: null,
            webhookUrl: null,
            supersededAt: null,
            createdAt: '2026-11-29T02:05:00.000Z',
            updatedAt: '2026-11-29T02:05:00.000Z',
            deletedAt: null,
          },
        ];
        return jsonResponse(200, {
          ok: true,
          assetId: 'asset-new-pending',
          jobId: 'job-new-1',
        });
      }
      if (
        url === `${API_BASE_URL}/api/buckets/${publicBucket.id}/objects/presign-get` &&
        method === 'POST'
      ) {
        const body = JSON.parse(String(init?.body)) as { key: string };
        return jsonResponse(200, {
          url: `https://s3.rustfs.example.com/${publicBucket.rustfsBucketName}/${body.key}`,
          expiresInSec: 900,
        });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createWrapper();
    render(
      <FullAppWrapper>
        <PortalLayout>
          <BucketBrowserPage />
        </PortalLayout>
      </FullAppWrapper>,
    );

    expect(await screen.findByText('clip-ready.mp4')).toBeDefined();
    expect(await screen.findByText('HLS sẵn sàng')).toBeDefined();
    expect(screen.getByText('Đang nén')).toBeDefined();

    // Superseded asset must NOT mark clip-raw.mkv as ready; instead "Chuyển HLS" is shown
    const transcodeButton = screen.getByRole('button', {
      name: /Chuyển HLS.*clip-raw\.mkv/i,
    });
    const fetchCountBeforeTranscode = mediaAssetsFetchCount;

    await act(async () => {
      fireEvent.click(transcodeButton);
    });

    await waitFor(() => {
      expect(transcodeCalls).toEqual([{ key: 'clip-raw.mkv' }]);
      expect(mediaAssetsFetchCount).toBeGreaterThan(fetchCountBeforeTranscode);
    });
    expect(await screen.findByText('Chờ xử lý')).toBeDefined();

    // Inspect public image -> shows Preset CDN URLs (/p/thumb, /p/md, /p/lg, /p/orig)
    await act(async () => {
      fireEvent.click(screen.getByText('hero.webp'));
    });

    expect(
      await screen.findByText(
        `https://cdn.rustfs.example.com/p/thumb/${publicBucket.rustfsBucketName}/hero.webp`,
      ),
    ).toBeDefined();
    expect(
      screen.getByText(
        `https://cdn.rustfs.example.com/p/md/${publicBucket.rustfsBucketName}/hero.webp`,
      ),
    ).toBeDefined();
    expect(
      screen.getByText(
        `https://cdn.rustfs.example.com/p/lg/${publicBucket.rustfsBucketName}/hero.webp`,
      ),
    ).toBeDefined();
    expect(
      screen.getByText(
        `https://cdn.rustfs.example.com/p/orig/${publicBucket.rustfsBucketName}/hero.webp`,
      ),
    ).toBeDefined();
    expect(screen.queryByRole('button', { name: /Tạo link CDN có chữ ký/i })).toBeNull();

    // Inspect ready HLS video -> shows /v/<assetId>/hls/master.m3u8 and /v/<assetId>/poster.webp
    await act(async () => {
      fireEvent.click(screen.getByText('clip-ready.mp4'));
    });

    expect(
      await screen.findByText('https://cdn.rustfs.example.com/v/asset-ready-1/hls/master.m3u8'),
    ).toBeDefined();
    expect(
      screen.getByText('https://cdn.rustfs.example.com/v/asset-ready-1/poster.webp'),
    ).toBeDefined();
  });

  it('Phase 3 Task 2: Private bucket hides unsigned /p/ and /v/ URLs and generates signed CDN URLs via POST /api/media/urls/sign', async () => {
    mockBucketParam = SAMPLE_BUCKET_A.rustfsBucketName;

    const overviewWithCdn: StorageOverviewDto = {
      ...SAMPLE_OVERVIEW,
      cdnEndpoint: 'https://cdn.rustfs.example.com',
    };

    const privateBucket: BucketDto = {
      ...SAMPLE_BUCKET_A,
      isPublicRead: false,
      cdnEnabled: true,
    };

    const signCalls: unknown[] = [];

    const readyPrivateVideo: MediaAssetDto = {
      id: 'asset-priv-video-1',
      userId: 'user-1',
      bucketId: privateBucket.id,
      objectKey: 'private-video.mp4',
      kind: 'video',
      sourceSizeBytes: 6 * MIB,
      sourceEtag: '"pv1"',
      mimeDetected: 'video/mp4',
      width: 1280,
      height: 720,
      durationMs: 10_000,
      derivedBucket: 'zeno-media-derived',
      derivedPrefix: 'user-1/b1/asset-priv-video-1',
      derivedBytes: 3 * MIB,
      hlsStatus: 'ready',
      hlsRenditions: [{ height: 720, width: 1280, bitrateKbps: 2500 }],
      webhookUrl: null,
      supersededAt: null,
      createdAt: '2026-11-29T00:00:00.000Z',
      updatedAt: '2026-11-29T00:05:00.000Z',
      deletedAt: null,
    };

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url === `${API_BASE_URL}/api/auth/me`) {
        return jsonResponse(200, SAMPLE_ME);
      }
      if (url === `${API_BASE_URL}/api/buckets/overview`) {
        return jsonResponse(200, overviewWithCdn);
      }
      if (url === `${API_BASE_URL}/api/buckets`) {
        return jsonResponse(200, {
          data: [privateBucket],
          nextCursor: null,
        });
      }
      if (url.startsWith(`${API_BASE_URL}/api/buckets/${privateBucket.id}/objects?`)) {
        return jsonResponse(200, {
          folders: [],
          objects: [
            {
              key: 'secret-photo.png',
              sizeBytes: 220_000,
              lastModified: '2026-11-29T03:00:00.000Z',
              etag: '"sec-img"',
            },
            {
              key: 'private-video.mp4',
              sizeBytes: 6 * MIB,
              lastModified: '2026-11-29T03:05:00.000Z',
              etag: '"pv1"',
            },
          ],
          nextCursor: null,
        } satisfies ListObjectsResponseDto);
      }
      if (
        url === `${API_BASE_URL}/api/media/assets?bucketId=${encodeURIComponent(privateBucket.id)}` &&
        method === 'GET'
      ) {
        return jsonResponse(200, [readyPrivateVideo]);
      }
      if (
        url === `${API_BASE_URL}/api/buckets/${privateBucket.id}/objects/presign-get` &&
        method === 'POST'
      ) {
        const body = JSON.parse(String(init?.body)) as { key: string };
        return jsonResponse(200, {
          url: `https://s3.rustfs.example.com/${privateBucket.rustfsBucketName}/${body.key}`,
          expiresInSec: 900,
        });
      }
      if (url === `${API_BASE_URL}/api/media/urls/sign` && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        signCalls.push(body);
        if (body.type === 'video_hls') {
          return jsonResponse(200, {
            url: 'https://cdn.rustfs.example.com/vs/sig456/1999999999/asset-priv-video-1/hls/master.m3u8',
            expiresAt: '2026-11-29T04:05:00.000Z',
            expiresInSec: 3600,
          } satisfies MediaSignedUrlResponseDto);
        }
        return jsonResponse(200, {
          url: `https://cdn.rustfs.example.com/s/sig123/1999999999/ops/${privateBucket.rustfsBucketName}/secret-photo.png`,
          expiresAt: '2026-11-29T04:05:00.000Z',
          expiresInSec: 3600,
        } satisfies MediaSignedUrlResponseDto);
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const { FullAppWrapper } = createWrapper();
    const { container } = render(
      <FullAppWrapper>
        <PortalLayout>
          <BucketBrowserPage />
        </PortalLayout>
      </FullAppWrapper>,
    );

    expect(await screen.findByText('secret-photo.png')).toBeDefined();

    // Open private image in SideSheet Inspector
    await act(async () => {
      fireEvent.click(screen.getByText('secret-photo.png'));
    });

    const signImageBtn = await screen.findByRole('button', {
      name: /Tạo link CDN có chữ ký/i,
    });
    expect(container.textContent).not.toContain('/p/thumb/');
    expect(container.textContent).not.toContain('/p/md/');
    expect(container.textContent).not.toContain('/p/lg/');
    expect(container.textContent).not.toContain('/p/orig/');

    await act(async () => {
      fireEvent.click(signImageBtn);
    });

    expect(
      await screen.findByText(
        `https://cdn.rustfs.example.com/s/sig123/1999999999/ops/${privateBucket.rustfsBucketName}/secret-photo.png`,
      ),
    ).toBeDefined();
    expect(signCalls[0]).toMatchObject({
      type: 'image',
      bucketId: privateBucket.id,
      key: 'secret-photo.png',
    });

    // Changing signedImagePreset clears previously generated signedCdnResult
    const presetSelect = screen.getByLabelText(/Biến đổi ảnh/i);
    await act(async () => {
      fireEvent.click(presetSelect);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('option', { name: /Thumbnail 200x200 WebP/i }));
    });
    expect(
      screen.queryByText(
        `https://cdn.rustfs.example.com/s/sig123/1999999999/ops/${privateBucket.rustfsBucketName}/secret-photo.png`,
      ),
    ).toBeNull();

    // Switch to private ready HLS video -> must NOT expose unsigned /v/... URL
    await act(async () => {
      fireEvent.click(screen.getByText('private-video.mp4'));
    });

    const signVideoBtn = await screen.findByRole('button', {
      name: /Tạo link CDN có chữ ký/i,
    });
    expect(container.textContent).not.toContain('/v/asset-priv-video-1/');

    await act(async () => {
      fireEvent.click(signVideoBtn);
    });

    expect(
      await screen.findByText(
        'https://cdn.rustfs.example.com/vs/sig456/1999999999/asset-priv-video-1/hls/master.m3u8',
      ),
    ).toBeDefined();
    expect(signCalls[1]).toEqual({
      type: 'video_hls',
      assetId: 'asset-priv-video-1',
      expiresInSec: 3600,
    });
  });
});
