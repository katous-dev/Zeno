import type {
  BucketDto,
  ListObjectsResponseDto,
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
});
