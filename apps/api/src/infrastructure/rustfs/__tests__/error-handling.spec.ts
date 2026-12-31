import { DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../../../config/env';
import { RustfsAdminService } from '../rustfs-admin.client';
import { RustfsS3Service } from '../rustfs-s3.client';
import { StorageDomainError } from '../storage.errors';

function createTestEnv() {
  return loadEnv({
    ...process.env,
    NODE_ENV: 'test',
    APP_URL: 'http://localhost:3000',
    RUSTFS_INTERNAL_ENDPOINT: 'http://127.0.0.1:9000',
    RUSTFS_PUBLIC_ENDPOINT: 'http://127.0.0.1:9000',
    RUSTFS_REGION: 'us-east-1',
    RUSTFS_ACCESS_KEY: 'rustfsadmin',
    RUSTFS_SECRET_KEY: 'rustfsadmin',
  });
}

describe('RustFS adapter error isolation (mid-stream & partial batch failures)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('maps mid-body response.text() timeout/socket errors in RustfsAdminService to StorageDomainError(STORAGE_UNAVAILABLE)', async () => {
    const admin = new RustfsAdminService(createTestEnv());
    const awsClient = (admin as unknown as { awsClient: { fetch: typeof fetch } }).awsClient;

    vi.spyOn(awsClient, 'fetch').mockResolvedValue({
      status: 200,
      text: () =>
        Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    } as unknown as Response);

    await expect(admin.upsertIamUser('u_00000001', 'secret')).rejects.toMatchObject({
      name: 'StorageDomainError',
      code: 'STORAGE_UNAVAILABLE',
      message: 'RustFS Admin API is unreachable',
    });
  });

  it('throws mapped StorageDomainError when DeleteObjects returns partial Errors in emptyBucketAll', async () => {
    const s3 = new RustfsS3Service(createTestEnv());
    try {
      const internalClient = (
        s3 as unknown as { internalClient: { send: (cmd: unknown) => Promise<unknown> } }
      ).internalClient;

      vi.spyOn(internalClient, 'send').mockImplementation(async (cmd) => {
        if (cmd instanceof ListObjectsV2Command) {
          return {
            Contents: [{ Key: 'locked.bin', Size: 10 }],
            IsTruncated: false,
          };
        }
        if (cmd instanceof DeleteObjectsCommand) {
          return {
            Deleted: [],
            Errors: [{ Key: 'locked.bin', Code: 'AccessDenied', Message: 'Access Denied' }],
          };
        }
        return {};
      });

      let caught: unknown;
      try {
        await s3.emptyBucketAll('u00000001-bucket');
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(StorageDomainError);
      expect((caught as StorageDomainError).code).toBe('FORBIDDEN');
    } finally {
      await s3.onModuleDestroy();
    }
  });

  it('throws mapped StorageDomainError when DeleteObjects returns partial Errors in deleteByKeysOrPrefix (keys & folderPrefix)', async () => {
    const s3 = new RustfsS3Service(createTestEnv());
    try {
      const internalClient = (
        s3 as unknown as { internalClient: { send: (cmd: unknown) => Promise<unknown> } }
      ).internalClient;

      const sendSpy = vi.spyOn(internalClient, 'send');

      // Case A: explicit keys batch
      sendSpy.mockImplementationOnce(async () => ({
        Deleted: [{ Key: 'ok.txt' }],
        Errors: [
          { Key: 'fail.txt', Code: 'InternalError', Message: 'We encountered an internal error' },
        ],
      }));

      await expect(
        s3.deleteByKeysOrPrefix('u00000001-bucket', { keys: ['ok.txt', 'fail.txt'] }),
      ).rejects.toMatchObject({
        name: 'StorageDomainError',
        code: 'STORAGE_UNAVAILABLE',
      });

      // Case B: folderPrefix batch
      sendSpy.mockImplementation(async (cmd) => {
        if (cmd instanceof ListObjectsV2Command) {
          return {
            Contents: [{ Key: 'banners/hero.png', Size: 120 }],
            IsTruncated: false,
          };
        }
        if (cmd instanceof DeleteObjectsCommand) {
          return {
            Deleted: [],
            Errors: [{ Key: 'banners/hero.png', Code: 'AccessDenied', Message: 'Access Denied' }],
          };
        }
        return {};
      });

      await expect(
        s3.deleteByKeysOrPrefix('u00000001-bucket', { folderPrefix: 'banners' }),
      ).rejects.toMatchObject({
        name: 'StorageDomainError',
        code: 'FORBIDDEN',
      });
    } finally {
      await s3.onModuleDestroy();
    }
  });
});
