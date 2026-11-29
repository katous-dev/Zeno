import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_BASE_URL, clearAccessToken, setAccessToken } from '@/lib/api-client';
import { UploadQueueManager } from '../upload-queue-store';

const MIB = 1024 * 1024;
const BUCKET_ID = '11111111-1111-4111-8111-111111111111';

function createSizedFile(name: string, sizeBytes: number, type = 'application/octet-stream'): File {
  const file = new File(['x'], name, { type });
  Object.defineProperty(file, 'size', { value: sizeBytes, configurable: true });
  file.slice = (start = 0, end = sizeBytes) => {
    const length = Math.max(0, Math.min(sizeBytes, end) - Math.max(0, start));
    const chunk = new Blob(['x']);
    Object.defineProperty(chunk, 'size', { value: length, configurable: true });
    return chunk;
  };
  return file;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Task 12: UploadQueueManager (S3 Presigned PUT & Multipart Concurrency)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    setAccessToken('valid-test-jwt', false);
  });

  afterEach(() => {
    clearAccessToken(false);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('caps concurrency at 2 files and 4 parts per file, retries a transient part failure up to 3 times, and calls abortMultipart on cancel', async () => {
    const partSize = 5 * MIB; // 25 MiB -> 5 parts per file, exercising max 4 concurrent parts/file
    let initSeq = 0;
    const uploadIdByKey = new Map<string, string>();
    const keyByUploadId = new Map<string, string>();

    let activeFiles = 0;
    let peakActiveFiles = 0;
    const startedUploads = new Set<string>();

    const activePartsPerUpload = new Map<string, number>();
    const peakPartsPerUpload = new Map<string, number>();
    const completedPayloads = new Map<
      string,
      { uploadId: string; parts: Array<{ partNumber: number; etag: string }> }
    >();
    const abortedUploadIds: string[] = [];
    const dataPlaneAuthHeaders: Array<string | null> = [];
    const dataPlaneContentTypeHeaders: Array<string | null> = [];
    const dataPlaneCredentials: Array<RequestCredentials | undefined> = [];

    let file1Part2FailedOnce = false;
    const file3StartedDeferred = createDeferred<string>();
    const file3InFlightSignals: AbortSignal[] = [];
    const pendingFile1And2Puts: Array<() => void> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);

      // Control Plane: init multipart
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/multipart/init`) {
        const body = JSON.parse(String(init?.body)) as {
          key: string;
          contentType: string;
          declaredSize: number;
        };
        initSeq += 1;
        const uploadId = `mpu-${initSeq}`;
        uploadIdByKey.set(body.key, uploadId);
        keyByUploadId.set(uploadId, body.key);
        activeFiles += 1;
        startedUploads.add(uploadId);
        peakActiveFiles = Math.max(peakActiveFiles, activeFiles);

        return jsonResponse(200, {
          uploadId,
          partSize,
          maxParts: Math.ceil(body.declaredSize / partSize),
        });
      }

      // Control Plane: sign part
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/multipart/sign-part`) {
        const body = JSON.parse(String(init?.body)) as {
          uploadId: string;
          partNumber: number;
        };
        return jsonResponse(200, {
          url: `https://s3.rustfs.example.com/u1a2b3c4-static/${encodeURIComponent(
            keyByUploadId.get(body.uploadId) ?? 'unknown',
          )}?uploadId=${body.uploadId}&partNumber=${body.partNumber}`,
          expectedContentLength: partSize,
        });
      }

      // Control Plane: complete multipart
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/multipart/complete`) {
        const body = JSON.parse(String(init?.body)) as {
          uploadId: string;
          parts: Array<{ partNumber: number; etag: string }>;
        };
        completedPayloads.set(body.uploadId, body);
        if (startedUploads.delete(body.uploadId)) {
          activeFiles = Math.max(0, activeFiles - 1);
        }
        return jsonResponse(200, {
          ok: true,
          key: keyByUploadId.get(body.uploadId),
          etag: '"final-mpu-etag"',
        });
      }

      // Control Plane: abort multipart
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/multipart/abort`) {
        const body = JSON.parse(String(init?.body)) as { uploadId: string };
        abortedUploadIds.push(body.uploadId);
        if (startedUploads.delete(body.uploadId)) {
          activeFiles = Math.max(0, activeFiles - 1);
        }
        return jsonResponse(200, { ok: true });
      }

      // Data Plane: S3 Presigned UploadPart PUT
      if (url.startsWith('https://s3.rustfs.example.com/')) {
        const parsed = new URL(url);
        const uploadId = parsed.searchParams.get('uploadId') ?? '';
        const partNumber = Number(parsed.searchParams.get('partNumber') ?? '0');
        const headers = new Headers(init?.headers);
        dataPlaneAuthHeaders.push(headers.get('Authorization'));
        dataPlaneContentTypeHeaders.push(headers.get('Content-Type'));
        dataPlaneCredentials.push(init?.credentials);

        const currentActiveParts = (activePartsPerUpload.get(uploadId) ?? 0) + 1;
        activePartsPerUpload.set(uploadId, currentActiveParts);
        peakPartsPerUpload.set(
          uploadId,
          Math.max(peakPartsPerUpload.get(uploadId) ?? 0, currentActiveParts),
        );

        const decrementPart = () => {
          activePartsPerUpload.set(
            uploadId,
            Math.max(0, (activePartsPerUpload.get(uploadId) ?? 1) - 1),
          );
        };

        // File 3: hold parts in-flight until cancelled via AbortController
        if (keyByUploadId.get(uploadId) === 'uploads/file-3.bin') {
          if (init?.signal) {
            file3InFlightSignals.push(init.signal);
          }
          if (file3InFlightSignals.length >= 2) {
            file3StartedDeferred.resolve(uploadId);
          }
          return await new Promise<Response>((_res, rej) => {
            const onAbort = () => {
              decrementPart();
              const abortErr = new DOMException('The operation was aborted.', 'AbortError');
              rej(abortErr);
            };
            if (init?.signal?.aborted) {
              onAbort();
              return;
            }
            init?.signal?.addEventListener('abort', onAbort, { once: true });
          });
        }

        // Gate initial wave of File 1 & File 2 parts briefly so all 4 concurrent part slots fill up
        await new Promise<void>((resolve) => {
          pendingFile1And2Puts.push(resolve);
          setTimeout(resolve, 15);
        });

        // Fail File 1 Part 2 once transiently
        if (
          keyByUploadId.get(uploadId) === 'uploads/file-1.bin' &&
          partNumber === 2 &&
          !file1Part2FailedOnce
        ) {
          file1Part2FailedOnce = true;
          decrementPart();
          return new Response('Transient upstream error', { status: 503 });
        }

        decrementPart();
        // Return unquoted etag on part 2 and quoted on others to verify quoted normalization
        const etagHeader =
          partNumber === 2 ? `etag-${uploadId}-p${partNumber}` : `"etag-${uploadId}-p${partNumber}"`;
        return new Response(null, {
          status: 200,
          headers: { ETag: etagHeader },
        });
      }

      return jsonResponse(404, {});
    }) as typeof fetch;

    const queue = new UploadQueueManager({
      maxConcurrentFiles: 2,
      maxConcurrentPartsPerFile: 4,
      maxRetries: 3,
      baseRetryDelayMs: 5,
    });

    const jobs = queue.enqueueFiles({
      bucketId: BUCKET_ID,
      prefix: 'uploads/',
      files: [
        createSizedFile('file-1.bin', 25 * MIB, 'application/octet-stream'),
        createSizedFile('file-2.bin', 25 * MIB, 'application/octet-stream'),
        createSizedFile('file-3.bin', 25 * MIB, 'application/octet-stream'),
      ],
    });

    expect(jobs).toHaveLength(3);

    // Wait until file-3 enters active multipart upload (after file-1 or file-2 finishes freeing a slot)
    const file3UploadId = await file3StartedDeferred.promise;

    // Cancel file-3 mid-flight
    await queue.cancelJob(jobs[2]?.id ?? '');

    // Wait for all remaining jobs (file-1 and file-2) to finish
    await queue.waitForIdle();

    // 1. Concurrency caps respected
    expect(peakActiveFiles).toBe(2);
    const file1UploadId = uploadIdByKey.get('uploads/file-1.bin') ?? '';
    const file2UploadId = uploadIdByKey.get('uploads/file-2.bin') ?? '';
    expect(peakPartsPerUpload.get(file1UploadId)).toBe(4);
    expect(peakPartsPerUpload.get(file2UploadId)).toBe(4);

    // 2. Data Plane requests NEVER attach Authorization, credentials: 'include', or Content-Type on UploadPart
    expect(dataPlaneAuthHeaders.every((h) => h === null)).toBe(true);
    expect(dataPlaneContentTypeHeaders.every((h) => h === null)).toBe(true);
    expect(dataPlaneCredentials.every((c) => c === undefined)).toBe(true);

    // 3. File 1 Part 2 retried and completed with sorted, quoted ETag array
    expect(file1Part2FailedOnce).toBe(true);
    const file1Complete = completedPayloads.get(file1UploadId);
    expect(file1Complete).toBeDefined();
    expect(file1Complete?.parts).toEqual([
      { partNumber: 1, etag: `"etag-${file1UploadId}-p1"` },
      { partNumber: 2, etag: `"etag-${file1UploadId}-p2"` },
      { partNumber: 3, etag: `"etag-${file1UploadId}-p3"` },
      { partNumber: 4, etag: `"etag-${file1UploadId}-p4"` },
      { partNumber: 5, etag: `"etag-${file1UploadId}-p5"` },
    ]);

    // 4. File 3 cancel aborted active AbortSignals and called POST /multipart/abort
    expect(file3InFlightSignals.length).toBeGreaterThan(0);
    expect(file3InFlightSignals.every((s) => s.aborted)).toBe(true);
    expect(abortedUploadIds).toContain(file3UploadId);

    const snapshot = queue.getSnapshot();
    const job1State = snapshot.jobs.find((j) => j.id === jobs[0]?.id);
    const job2State = snapshot.jobs.find((j) => j.id === jobs[1]?.id);
    const job3State = snapshot.jobs.find((j) => j.id === jobs[2]?.id);
    expect(job1State?.status).toBe('completed');
    expect(job1State?.progress).toBe(100);
    expect(job2State?.status).toBe('completed');
    expect(job3State?.status).toBe('cancelled');
  });

  it('uses single Presigned PUT for files <= 10 MiB with Content-Type header and without Authorization or credentials', async () => {
    const putRequests: Array<{
      url: string;
      contentType: string | null;
      auth: string | null;
      credentials: RequestCredentials | undefined;
    }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/presign-put`) {
        const body = JSON.parse(String(init?.body)) as {
          key: string;
          contentType: string;
          sizeBytes: number;
        };
        return jsonResponse(200, {
          url: `https://s3.rustfs.example.com/u1a2b3c4-static/${body.key}?X-Amz-Signature=sig`,
          expiresInSec: 900,
        });
      }
      if (url.startsWith('https://s3.rustfs.example.com/')) {
        const headers = new Headers(init?.headers);
        putRequests.push({
          url,
          contentType: headers.get('Content-Type'),
          auth: headers.get('Authorization'),
          credentials: init?.credentials,
        });
        return new Response(null, { status: 200, headers: { ETag: '"single-etag"' } });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const completedJobIds: string[] = [];
    const queue = new UploadQueueManager({ baseRetryDelayMs: 5 });
    const unsub = queue.onJobCompleted((job) => completedJobIds.push(job.id));

    const [smallJob, boundaryJob] = queue.enqueueFiles({
      bucketId: BUCKET_ID,
      prefix: 'images/',
      files: [
        createSizedFile('hero.png', 2 * MIB, 'image/png'),
        createSizedFile('exact-10mb.bin', 10 * MIB, ''),
      ],
    });

    await queue.waitForIdle();
    unsub();

    expect(putRequests).toHaveLength(2);
    expect(putRequests[0]).toMatchObject({
      contentType: 'image/png',
      auth: null,
      credentials: undefined,
    });
    expect(putRequests[1]).toMatchObject({
      contentType: 'application/octet-stream',
      auth: null,
      credentials: undefined,
    });
    expect(completedJobIds).toEqual(
      expect.arrayContaining([smallJob?.id ?? '', boundaryJob?.id ?? '']),
    );
  });

  it('marks job failed and aborts multipart session when a part exhausts all 3 retry attempts', async () => {
    let part1Attempts = 0;
    const abortedUploadIds: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/multipart/init`) {
        return jsonResponse(200, {
          uploadId: 'mpu-fail-1',
          partSize: 8 * MIB,
          maxParts: 2,
        });
      }
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/multipart/sign-part`) {
        const body = JSON.parse(String(init?.body)) as { partNumber: number };
        return jsonResponse(200, {
          url: `https://s3.rustfs.example.com/u1a2b3c4-static/fail.bin?partNumber=${body.partNumber}`,
          expectedContentLength: 8 * MIB,
        });
      }
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/multipart/abort`) {
        const body = JSON.parse(String(init?.body)) as { uploadId: string };
        abortedUploadIds.push(body.uploadId);
        return jsonResponse(200, { ok: true });
      }
      if (url.startsWith('https://s3.rustfs.example.com/')) {
        const parsed = new URL(url);
        if (parsed.searchParams.get('partNumber') === '1') {
          part1Attempts += 1;
          return new Response('Upstream error', { status: 502 });
        }
        return new Response(null, { status: 200, headers: { ETag: '"etag-p2"' } });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const queue = new UploadQueueManager({ maxRetries: 3, baseRetryDelayMs: 5 });
    const [job] = queue.enqueueFiles({
      bucketId: BUCKET_ID,
      prefix: '',
      files: [createSizedFile('fail.bin', 15 * MIB, 'application/octet-stream')],
    });

    await queue.waitForIdle();

    // 1 initial attempt + 3 retries = 4 total attempts
    expect(part1Attempts).toBe(4);
    expect(abortedUploadIds).toContain('mpu-fail-1');
    const finalJob = queue.getSnapshot().jobs.find((j) => j.id === job?.id);
    expect(finalJob?.status).toBe('failed');
  });

  it('fails a 0-byte File immediately without calling /presign-put or S3', async () => {
    const fetchSpy = vi.fn(async () => jsonResponse(200, {}));
    globalThis.fetch = fetchSpy as typeof fetch;

    const queue = new UploadQueueManager({ maxRetries: 3, baseRetryDelayMs: 5 });
    const emptyFile = new File([], 'empty.txt', { type: 'text/plain' });
    expect(emptyFile.size).toBe(0);

    const [job] = queue.enqueueFiles({
      bucketId: BUCKET_ID,
      prefix: 'docs/',
      files: [emptyFile],
    });

    await queue.waitForIdle();

    expect(fetchSpy).not.toHaveBeenCalled();
    const finalJob = queue.getSnapshot().jobs.find((j) => j.id === job?.id);
    expect(finalJob?.status).toBe('failed');
    expect(finalJob?.error).toMatch(/0\s*byte|rỗng/i);
  });

  it('calls POST /complete-put with { key } after single-PUT S3 upload succeeds', async () => {
    const callSequence: string[] = [];
    const completePutCalls: Array<{
      body: unknown;
      auth: string | null;
    }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/presign-put`) {
        callSequence.push('presign-put');
        const body = JSON.parse(String(init?.body)) as { key: string };
        return jsonResponse(200, {
          url: `https://s3.rustfs.example.com/u1a2b3c4-static/${body.key}?X-Amz-Signature=sig`,
          expiresInSec: 900,
        });
      }
      if (url.startsWith('https://s3.rustfs.example.com/')) {
        callSequence.push('s3-put');
        return new Response(null, { status: 200, headers: { ETag: '"single-etag"' } });
      }
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/complete-put`) {
        callSequence.push('complete-put');
        const headers = new Headers(init?.headers);
        completePutCalls.push({
          body: init?.body ? JSON.parse(String(init.body)) : null,
          auth: headers.get('Authorization'),
        });
        return jsonResponse(200, {
          ok: true,
          key: 'videos/clip.mp4',
          sizeBytes: 2 * MIB,
          etag: '"single-etag"',
          assetId: 'asset-123',
          jobId: 'job-456',
        });
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const queue = new UploadQueueManager({ baseRetryDelayMs: 5 });
    const [job] = queue.enqueueFiles({
      bucketId: BUCKET_ID,
      prefix: 'videos/',
      files: [createSizedFile('clip.mp4', 2 * MIB, 'video/mp4')],
    });

    await queue.waitForIdle();

    expect(callSequence).toEqual(['presign-put', 's3-put', 'complete-put']);
    expect(completePutCalls).toEqual([
      {
        body: { key: 'videos/clip.mp4' },
        auth: 'Bearer valid-test-jwt',
      },
    ]);
    const finalJob = queue.getSnapshot().jobs.find((j) => j.id === job?.id);
    expect(finalJob?.status).toBe('completed');
    expect(finalJob?.progress).toBe(100);
    expect(finalJob?.error).toBeNull();
  });

  it('completes single-PUT upload cleanly if POST /complete-put returns 500 or network error', async () => {
    let mode: 'http-500' | 'network-error' = 'http-500';
    let completePutAttempts = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/presign-put`) {
        const body = JSON.parse(String(init?.body)) as { key: string };
        return jsonResponse(200, {
          url: `https://s3.rustfs.example.com/u1a2b3c4-static/${body.key}?X-Amz-Signature=sig`,
          expiresInSec: 900,
        });
      }
      if (url.startsWith('https://s3.rustfs.example.com/')) {
        return new Response(null, { status: 200, headers: { ETag: '"single-etag"' } });
      }
      if (url === `${API_BASE_URL}/api/buckets/${BUCKET_ID}/objects/complete-put`) {
        completePutAttempts += 1;
        if (mode === 'http-500') {
          return jsonResponse(500, {
            error: { code: 'INTERNAL_ERROR', message: 'Transient media hook failure' },
          });
        }
        throw new TypeError('Network failure');
      }
      return jsonResponse(404, {});
    }) as typeof fetch;

    const completedKeys: string[] = [];
    const queue = new UploadQueueManager({ baseRetryDelayMs: 5 });
    const unsub = queue.onJobCompleted((completed) => completedKeys.push(completed.key));

    const [job500] = queue.enqueueFiles({
      bucketId: BUCKET_ID,
      prefix: 'images/',
      files: [createSizedFile('photo-500.png', 1 * MIB, 'image/png')],
    });
    await queue.waitForIdle();

    mode = 'network-error';
    const [jobNetwork] = queue.enqueueFiles({
      bucketId: BUCKET_ID,
      prefix: 'images/',
      files: [createSizedFile('photo-net.png', 1 * MIB, 'image/png')],
    });
    await queue.waitForIdle();
    unsub();

    expect(completePutAttempts).toBe(2);
    const snapshot = queue.getSnapshot();
    const state500 = snapshot.jobs.find((j) => j.id === job500?.id);
    const stateNet = snapshot.jobs.find((j) => j.id === jobNetwork?.id);
    expect(state500?.status).toBe('completed');
    expect(state500?.error).toBeNull();
    expect(stateNet?.status).toBe('completed');
    expect(stateNet?.error).toBeNull();
    expect(completedKeys).toEqual(['images/photo-500.png', 'images/photo-net.png']);
  });
});
