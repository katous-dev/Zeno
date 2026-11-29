import type {
  InitMultipartResponseDto,
  PresignUrlResponseDto,
  SignPartResponseDto,
} from '@rustfs-cloud/shared';
import { useSyncExternalStore } from 'react';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { completePutObject } from '@/lib/media-api';
import { inferContentType, sanitizeUploadKey } from './mime-utils';

export const SINGLE_PUT_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB

export type UploadJobStatus = 'queued' | 'uploading' | 'completed' | 'failed' | 'cancelled';

export interface UploadJob {
  id: string;
  bucketId: string;
  key: string;
  fileName: string;
  sizeBytes: number;
  contentType: string;
  isMultipart: boolean;
  uploadId: string | null;
  status: UploadJobStatus;
  progress: number;
  partsDone: number;
  totalParts: number;
  error: string | null;
  createdAt: number;
}

export interface UploadQueueSnapshot {
  jobs: UploadJob[];
  collapsed: boolean;
  activeCount: number;
}

export interface UploadQueueOptions {
  maxConcurrentFiles?: number;
  maxConcurrentPartsPerFile?: number;
  maxRetries?: number;
  baseRetryDelayMs?: number;
}

export interface EnqueueFilesParams {
  bucketId: string;
  prefix?: string;
  files: File[] | FileList;
}

interface InternalJobEntry {
  job: UploadJob;
  file: File;
  abortController: AbortController;
  cancelled: boolean;
  abortSent: boolean;
  abortPromise: Promise<void> | null;
  runPromise: Promise<void> | null;
}

function normalizeQuotedEtag(rawEtag: string): string {
  const trimmed = rawEtag.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed;
  }
  const stripped = trimmed.replace(/^"+|"+$/g, '');
  return `"${stripped}"`;
}

function isAbortError(err: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) {
    return true;
  }
  return err instanceof Error && err.name === 'AbortError';
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(new DOMException('The operation was aborted.', 'AbortError'));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function formatUploadError(err: unknown): string {
  if (err instanceof ApiClientError) {
    return err.message;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return 'Tải tệp lên thất bại. Vui lòng thử lại.';
}

export class UploadQueueManager {
  private readonly maxConcurrentFiles: number;
  private readonly maxConcurrentPartsPerFile: number;
  private readonly maxRetries: number;
  private readonly baseRetryDelayMs: number;

  private readonly entries = new Map<string, InternalJobEntry>();
  private jobOrder: string[] = [];
  private activeFileIds = new Set<string>();
  private collapsed = false;
  private seq = 0;

  private snapshot: UploadQueueSnapshot = {
    jobs: [],
    collapsed: false,
    activeCount: 0,
  };

  private readonly listeners = new Set<() => void>();
  private readonly completedListeners = new Set<(job: UploadJob) => void>();
  private readonly idleWaiters = new Set<() => void>();

  constructor(options: UploadQueueOptions = {}) {
    this.maxConcurrentFiles = Math.max(1, options.maxConcurrentFiles ?? 2);
    this.maxConcurrentPartsPerFile = Math.max(1, options.maxConcurrentPartsPerFile ?? 4);
    this.maxRetries = Math.max(0, options.maxRetries ?? 3);
    this.baseRetryDelayMs = Math.max(1, options.baseRetryDelayMs ?? 400);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  onJobCompleted = (listener: (job: UploadJob) => void): (() => void) => {
    this.completedListeners.add(listener);
    return () => {
      this.completedListeners.delete(listener);
    };
  };

  getSnapshot = (): UploadQueueSnapshot => {
    return this.snapshot;
  };

  toggleCollapsed = (): void => {
    this.collapsed = !this.collapsed;
    this.emitChange();
  };

  setCollapsed = (collapsed: boolean): void => {
    if (this.collapsed === collapsed) {
      return;
    }
    this.collapsed = collapsed;
    this.emitChange();
  };

  dismissFinished = (): void => {
    const remainingOrder: string[] = [];
    for (const id of this.jobOrder) {
      const entry = this.entries.get(id);
      if (!entry) {
        continue;
      }
      if (entry.job.status === 'queued' || entry.job.status === 'uploading') {
        remainingOrder.push(id);
      } else {
        this.entries.delete(id);
      }
    }
    this.jobOrder = remainingOrder;
    this.emitChange();
  };

  clearAll = (): void => {
    for (const entry of this.entries.values()) {
      entry.cancelled = true;
      entry.abortController.abort();
    }
    this.entries.clear();
    this.jobOrder = [];
    this.activeFileIds.clear();
    this.collapsed = false;
    this.emitChange();
    this.checkIdle();
  };

  enqueueFiles = ({ bucketId, prefix = '', files }: EnqueueFilesParams): UploadJob[] => {
    const list = Array.from(files);
    if (list.length === 0) {
      return [];
    }

    this.collapsed = false;
    const created: UploadJob[] = [];

    for (const file of list) {
      this.seq += 1;
      const id = `upload-${Date.now()}-${this.seq}`;
      const key = sanitizeUploadKey(prefix, file.name);
      const contentType = inferContentType(key, file.type);
      const isMultipart = file.size > SINGLE_PUT_MAX_BYTES;

      const job: UploadJob = {
        id,
        bucketId,
        key,
        fileName: file.name,
        sizeBytes: file.size,
        contentType,
        isMultipart,
        uploadId: null,
        status: 'queued',
        progress: 0,
        partsDone: 0,
        totalParts: isMultipart ? Math.max(2, Math.ceil(file.size / (8 * 1024 * 1024))) : 1,
        error: null,
        createdAt: Date.now(),
      };

      const entry: InternalJobEntry = {
        job,
        file,
        abortController: new AbortController(),
        cancelled: false,
        abortSent: false,
        abortPromise: null,
        runPromise: null,
      };

      this.entries.set(id, entry);
      this.jobOrder.unshift(id);
      created.push({ ...job });
    }

    this.emitChange();
    this.pump();
    return created;
  };

  cancelJob = async (jobId: string): Promise<void> => {
    const entry = this.entries.get(jobId);
    if (!entry) {
      return;
    }
    if (
      entry.job.status === 'completed' ||
      entry.job.status === 'failed' ||
      entry.job.status === 'cancelled'
    ) {
      if (entry.abortPromise) {
        await entry.abortPromise;
      }
      return;
    }

    entry.cancelled = true;
    entry.job = {
      ...entry.job,
      status: 'cancelled',
      error: null,
    };
    entry.abortController.abort();
    this.emitChange();

    if (entry.job.uploadId) {
      await this.sendAbortMultipartOnce(entry, entry.job.uploadId);
    }

    this.pump();
    this.checkIdle();
  };

  waitForIdle = (): Promise<void> => {
    if (this.isIdle()) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.add(resolve);
    });
  };

  private isIdle(): boolean {
    if (this.activeFileIds.size > 0) {
      return false;
    }
    for (const id of this.jobOrder) {
      const entry = this.entries.get(id);
      if (entry && (entry.job.status === 'queued' || entry.job.status === 'uploading')) {
        return false;
      }
    }
    return true;
  }

  private checkIdle(): void {
    if (!this.isIdle()) {
      return;
    }
    for (const resolve of this.idleWaiters) {
      resolve();
    }
    this.idleWaiters.clear();
  }

  private emitChange(): void {
    const jobs: UploadJob[] = [];
    let activeCount = 0;

    for (const id of this.jobOrder) {
      const entry = this.entries.get(id);
      if (!entry) {
        continue;
      }
      const copy = { ...entry.job };
      jobs.push(copy);
      if (copy.status === 'queued' || copy.status === 'uploading') {
        activeCount += 1;
      }
    }

    this.snapshot = {
      jobs,
      collapsed: this.collapsed,
      activeCount,
    };

    for (const listener of this.listeners) {
      listener();
    }
  }

  private pump(): void {
    if (this.activeFileIds.size >= this.maxConcurrentFiles) {
      return;
    }

    // Start queued jobs in FIFO order (oldest queued at end of jobOrder since newest unshifted)
    for (let i = this.jobOrder.length - 1; i >= 0; i--) {
      if (this.activeFileIds.size >= this.maxConcurrentFiles) {
        break;
      }
      const id = this.jobOrder[i];
      if (!id) {
        continue;
      }
      const entry = this.entries.get(id);
      if (!entry || entry.cancelled || entry.job.status !== 'queued') {
        continue;
      }

      this.activeFileIds.add(id);
      entry.job = {
        ...entry.job,
        status: 'uploading',
      };
      this.emitChange();

      entry.runPromise = this.runJob(entry).finally(() => {
        this.activeFileIds.delete(id);
        this.emitChange();
        this.pump();
        this.checkIdle();
      });
    }
  }

  private async sendAbortMultipartOnce(
    entry: InternalJobEntry,
    uploadId: string,
  ): Promise<void> {
    if (entry.abortSent) {
      if (entry.abortPromise) {
        await entry.abortPromise;
      }
      return;
    }
    entry.abortSent = true;
    entry.abortPromise = apiFetch<{ ok: true }>(
      `/api/buckets/${entry.job.bucketId}/objects/multipart/abort`,
      {
        method: 'POST',
        body: JSON.stringify({ uploadId }),
      },
    )
      .then(() => undefined)
      .catch(() => {
        // Best-effort abort; bucket lifecycle rule cleans incomplete MPU after 24h
      });
    await entry.abortPromise;
  }

  private async runJob(entry: InternalJobEntry): Promise<void> {
    try {
      if (entry.job.isMultipart) {
        await this.runMultipartUpload(entry);
      } else {
        await this.runSinglePutUpload(entry);
      }
    } catch (err) {
      if (entry.cancelled) {
        if (entry.job.uploadId) {
          await this.sendAbortMultipartOnce(entry, entry.job.uploadId);
        }
        if (this.entries.has(entry.job.id)) {
          entry.job = {
            ...entry.job,
            status: 'cancelled',
          };
        }
        return;
      }

      if (entry.job.uploadId) {
        await this.sendAbortMultipartOnce(entry, entry.job.uploadId);
      }

      if (this.entries.has(entry.job.id)) {
        entry.job = {
          ...entry.job,
          status: 'failed',
          error: formatUploadError(err),
        };
      }
    }
  }

  private async runSinglePutUpload(entry: InternalJobEntry): Promise<void> {
    const { signal } = entry.abortController;
    const { bucketId, key, contentType } = entry.job;
    const sizeBytes = entry.file.size;

    if (sizeBytes <= 0) {
      throw new Error(
        'Không hỗ trợ tải lên tệp rỗng (0 byte). Hãy dùng "Thư mục mới" để tạo thư mục ảo.',
      );
    }

    const signed = await apiFetch<PresignUrlResponseDto>(
      `/api/buckets/${bucketId}/objects/presign-put`,
      {
        method: 'POST',
        body: JSON.stringify({
          key,
          contentType,
          sizeBytes,
        }),
        signal,
      },
    );

    if (entry.cancelled || signal.aborted) {
      return;
    }

    await this.executeWithRetries(signal, async () => {
      // Data Plane S3 Presigned PUT: NEVER send Authorization or credentials
      const response = await fetch(signed.url, {
        method: 'PUT',
        headers: {
          'Content-Type': contentType,
        },
        body: entry.file,
        signal,
      });

      if (!response.ok) {
        throw new Error(`Tải tệp lên RustFS thất bại (HTTP ${response.status})`);
      }
    });

    if (entry.cancelled || signal.aborted) {
      return;
    }

    try {
      await completePutObject(bucketId, { key }, { signal });
    } catch {
      // Non-blocking: S3 PUT already succeeded; transient /complete-put errors must not fail the job
    }

    if (entry.cancelled || signal.aborted) {
      return;
    }

    entry.job = {
      ...entry.job,
      status: 'completed',
      progress: 100,
      partsDone: 1,
      totalParts: 1,
      error: null,
    };
    this.emitChange();
    this.notifyCompleted(entry.job);
  }

  private async runMultipartUpload(entry: InternalJobEntry): Promise<void> {
    const { signal } = entry.abortController;
    const { bucketId, key, contentType } = entry.job;
    const declaredSize = entry.file.size;

    const initRes = await apiFetch<InitMultipartResponseDto>(
      `/api/buckets/${bucketId}/objects/multipart/init`,
      {
        method: 'POST',
        body: JSON.stringify({
          key,
          contentType,
          declaredSize,
        }),
        signal,
      },
    );

    entry.job = {
      ...entry.job,
      uploadId: initRes.uploadId,
      totalParts: initRes.maxParts,
      partsDone: 0,
    };
    this.emitChange();

    if (entry.cancelled || signal.aborted) {
      await this.sendAbortMultipartOnce(entry, initRes.uploadId);
      return;
    }

    const { uploadId, partSize, maxParts } = initRes;
    const completedParts: Array<{ partNumber: number; etag: string }> = [];
    let uploadedBytes = 0;
    let nextPartNumber = 1;
    let fatalError: unknown = null;

    const workerCount = Math.min(maxParts, this.maxConcurrentPartsPerFile);

    const runPartWorker = async (): Promise<void> => {
      while (!entry.cancelled && !signal.aborted && fatalError === null) {
        const partNumber = nextPartNumber;
        if (partNumber > maxParts) {
          return;
        }
        nextPartNumber += 1;

        try {
          const { url: partUrl } = await apiFetch<SignPartResponseDto>(
            `/api/buckets/${bucketId}/objects/multipart/sign-part`,
            {
              method: 'POST',
              body: JSON.stringify({ uploadId, partNumber }),
              signal,
            },
          );

          const start = (partNumber - 1) * partSize;
          const end = Math.min(declaredSize, start + partSize);
          const partBlob = entry.file.slice(start, end);
          const partByteLength = end - start;

          const etag = await this.executeWithRetries(signal, async () => {
            // Data Plane S3 UploadPart: NO Authorization, NO credentials, NO Content-Type!
            const res = await fetch(partUrl, {
              method: 'PUT',
              body: partBlob,
              signal,
            });

            if (!res.ok) {
              throw new Error(`Part ${partNumber} upload failed with status ${res.status}`);
            }

            const rawEtag = res.headers.get('ETag') ?? res.headers.get('etag');
            if (!rawEtag) {
              throw new Error(`Part ${partNumber} missing ETag response header`);
            }
            return normalizeQuotedEtag(rawEtag);
          });

          if (entry.cancelled || signal.aborted) {
            return;
          }

          completedParts.push({ partNumber, etag });
          uploadedBytes += partByteLength;
          const partsDone = completedParts.length;
          const progress = Math.min(99, Math.round((uploadedBytes / declaredSize) * 100));

          entry.job = {
            ...entry.job,
            partsDone,
            progress,
          };
          this.emitChange();
        } catch (err) {
          if (fatalError === null && !entry.cancelled && !isAbortError(err, signal)) {
            fatalError = err;
            entry.abortController.abort();
          }
          return;
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, () => runPartWorker()));

    if (entry.cancelled) {
      await this.sendAbortMultipartOnce(entry, uploadId);
      return;
    }

    if (fatalError !== null) {
      throw fatalError;
    }

    if (signal.aborted) {
      await this.sendAbortMultipartOnce(entry, uploadId);
      return;
    }

    completedParts.sort((a, b) => a.partNumber - b.partNumber);

    await apiFetch<{ ok: true; key: string; etag: string | null }>(
      `/api/buckets/${bucketId}/objects/multipart/complete`,
      {
        method: 'POST',
        body: JSON.stringify({
          uploadId,
          parts: completedParts,
        }),
        signal,
      },
    );

    entry.job = {
      ...entry.job,
      status: 'completed',
      progress: 100,
      partsDone: maxParts,
      totalParts: maxParts,
      error: null,
    };
    this.emitChange();
    this.notifyCompleted(entry.job);
  }

  private async executeWithRetries<T>(
    signal: AbortSignal,
    operation: () => Promise<T>,
  ): Promise<T> {
    let attempt = 0;
    while (true) {
      if (signal.aborted) {
        throw new DOMException('The operation was aborted.', 'AbortError');
      }
      try {
        return await operation();
      } catch (err) {
        if (isAbortError(err, signal) || attempt >= this.maxRetries) {
          throw err;
        }
        const delayMs = this.baseRetryDelayMs * 2 ** attempt;
        attempt += 1;
        await abortableDelay(delayMs, signal);
      }
    }
  }

  private notifyCompleted(job: UploadJob): void {
    const snapshotJob = { ...job };
    for (const listener of this.completedListeners) {
      listener(snapshotJob);
    }
  }
}

export const uploadQueueStore = new UploadQueueManager();

export function useUploadQueue(
  store: UploadQueueManager = uploadQueueStore,
): UploadQueueSnapshot {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
