import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutPublicAccessBlockCommand,
} from '@aws-sdk/client-s3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../../../config/env';
import { RedisService } from '../../redis/redis.service';
import { RustfsS3Service } from '../rustfs-s3.client';
import { StorageDomainError } from '../storage.errors';

const mockPipeline = {
  lpush: vi.fn(),
  ltrim: vi.fn(),
  exec: vi.fn(),
};

const mockRedisClient = {
  get: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
  eval: vi.fn(),
  ping: vi.fn(),
  pipeline: vi.fn(() => mockPipeline),
  quit: vi.fn().mockResolvedValue('OK'),
  status: 'ready',
};

vi.mock('ioredis', () => ({
  default: vi.fn(() => mockRedisClient),
}));

function createTestEnv(overrides: Record<string, string> = {}) {
  return loadEnv({
    ...process.env,
    NODE_ENV: 'test',
    APP_URL: 'http://localhost:3000',
    RUSTFS_INTERNAL_ENDPOINT: 'http://127.0.0.1:9000',
    RUSTFS_PUBLIC_ENDPOINT: 'http://127.0.0.1:9000',
    RUSTFS_REGION: 'us-east-1',
    RUSTFS_ACCESS_KEY: 'rustfsadmin',
    RUSTFS_SECRET_KEY: 'rustfsadmin',
    MEDIA_DERIVED_BUCKET: 'zeno-media-derived',
    ...overrides,
  });
}

function getInternalSend(s3: RustfsS3Service) {
  return (s3 as unknown as { internalClient: { send: (cmd: unknown) => Promise<unknown> } })
    .internalClient;
}

describe('RustfsS3Service media infrastructure extensions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('ensureDerivedBucketExists', () => {
    it('skips CreateBucket and configuration commands when HeadBucket succeeds', async () => {
      const s3 = new RustfsS3Service(createTestEnv());
      try {
        const sendSpy = vi.spyOn(getInternalSend(s3), 'send').mockResolvedValue({});

        await s3.ensureDerivedBucketExists();

        expect(sendSpy).toHaveBeenCalledTimes(1);
        const cmd = sendSpy.mock.calls[0]?.[0];
        expect(cmd).toBeInstanceOf(HeadBucketCommand);
        expect((cmd as HeadBucketCommand).input.Bucket).toBe('zeno-media-derived');
      } finally {
        await s3.onModuleDestroy();
      }
    });

    it('creates derived bucket with strict PublicAccessBlock and 1-day MPU lifecycle when HeadBucket throws 404', async () => {
      const s3 = new RustfsS3Service(createTestEnv());
      try {
        const sentCommands: unknown[] = [];
        vi.spyOn(getInternalSend(s3), 'send').mockImplementation(async (cmd) => {
          sentCommands.push(cmd);
          if (cmd instanceof HeadBucketCommand) {
            throw Object.assign(new Error('Not Found'), {
              name: 'NotFound',
              $metadata: { httpStatusCode: 404 },
            });
          }
          return {};
        });

        await s3.ensureDerivedBucketExists();

        expect(sentCommands).toHaveLength(4);
        expect(sentCommands[0]).toBeInstanceOf(HeadBucketCommand);
        expect(sentCommands[1]).toBeInstanceOf(CreateBucketCommand);
        expect((sentCommands[1] as CreateBucketCommand).input.Bucket).toBe('zeno-media-derived');

        expect(sentCommands[2]).toBeInstanceOf(PutPublicAccessBlockCommand);
        expect((sentCommands[2] as PutPublicAccessBlockCommand).input).toEqual({
          Bucket: 'zeno-media-derived',
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: true,
            RestrictPublicBuckets: true,
          },
        });

        expect(sentCommands[3]).toBeInstanceOf(PutBucketLifecycleConfigurationCommand);
        expect((sentCommands[3] as PutBucketLifecycleConfigurationCommand).input).toEqual({
          Bucket: 'zeno-media-derived',
          LifecycleConfiguration: {
            Rules: [
              {
                ID: 'abort-incomplete-mpu-1d',
                Status: 'Enabled',
                Filter: { Prefix: '' },
                AbortIncompleteMultipartUpload: { DaysAfterInitiation: 1 },
              },
            ],
          },
        });
      } finally {
        await s3.onModuleDestroy();
      }
    });

    it('rethrows mapped StorageDomainError without creating bucket when HeadBucket fails with non-404 error', async () => {
      const s3 = new RustfsS3Service(createTestEnv());
      try {
        const sendSpy = vi.spyOn(getInternalSend(s3), 'send').mockRejectedValue({
          Code: 'AccessDenied',
          message: 'Access Denied',
          $metadata: { httpStatusCode: 403 },
        });

        await expect(s3.ensureDerivedBucketExists()).rejects.toMatchObject({
          name: 'StorageDomainError',
          code: 'FORBIDDEN',
        });
        expect(sendSpy).toHaveBeenCalledTimes(1);
      } finally {
        await s3.onModuleDestroy();
      }
    });

    it('performs compensating DeleteBucket rollback when post-create configuration fails', async () => {
      const s3 = new RustfsS3Service(createTestEnv());
      try {
        const sentCommands: unknown[] = [];
        vi.spyOn(getInternalSend(s3), 'send').mockImplementation(async (cmd) => {
          sentCommands.push(cmd);
          if (cmd instanceof HeadBucketCommand) {
            throw { Code: 'NoSuchBucket', message: 'The specified bucket does not exist' };
          }
          if (cmd instanceof PutBucketLifecycleConfigurationCommand) {
            throw { Code: 'AccessDenied', message: 'Access Denied' };
          }
          return {};
        });

        await expect(s3.ensureDerivedBucketExists()).rejects.toMatchObject({
          name: 'StorageDomainError',
          code: 'FORBIDDEN',
        });

        expect(sentCommands.some((cmd) => cmd instanceof DeleteBucketCommand)).toBe(true);
      } finally {
        await s3.onModuleDestroy();
      }
    });
  });

  describe('syncBucketCors', () => {
    it('always places APP_URL first, merges uploadCorsOrigins, and deduplicates repeats', async () => {
      const s3 = new RustfsS3Service(createTestEnv({ APP_URL: 'https://studio.example.com' }));
      try {
        const sendSpy = vi.spyOn(getInternalSend(s3), 'send').mockResolvedValue({});

        await s3.syncBucketCors('u00000001-media', [
          'https://app.example.com',
          'https://studio.example.com',
          'https://app.example.com',
          'https://admin.example.com:8443',
        ]);

        expect(sendSpy).toHaveBeenCalledTimes(1);
        const cmd = sendSpy.mock.calls[0]?.[0];
        expect(cmd).toBeInstanceOf(PutBucketCorsCommand);
        expect((cmd as PutBucketCorsCommand).input).toEqual({
          Bucket: 'u00000001-media',
          CORSConfiguration: {
            CORSRules: [
              {
                AllowedOrigins: [
                  'https://studio.example.com',
                  'https://app.example.com',
                  'https://admin.example.com:8443',
                ],
                AllowedMethods: ['GET', 'PUT', 'HEAD'],
                AllowedHeaders: ['*'],
                ExposeHeaders: ['ETag'],
              },
            ],
          },
        });
      } finally {
        await s3.onModuleDestroy();
      }
    });

    it('rejects wildcard * in uploadCorsOrigins before calling S3', async () => {
      const s3 = new RustfsS3Service(createTestEnv());
      try {
        const sendSpy = vi.spyOn(getInternalSend(s3), 'send').mockResolvedValue({});

        await expect(s3.syncBucketCors('u00000001-media', ['*'])).rejects.toThrow();
        await expect(
          s3.syncBucketCors('u00000001-media', ['https://*.example.com']),
        ).rejects.toThrow();
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        await s3.onModuleDestroy();
      }
    });
  });

  describe('headObject', () => {
    it('returns normalized sizeBytes, unquoted etag, and contentType', async () => {
      const s3 = new RustfsS3Service(createTestEnv());
      try {
        const sendSpy = vi.spyOn(getInternalSend(s3), 'send').mockResolvedValue({
          ContentLength: 2048,
          ETag: '"d41d8cd98f00b204e9800998ecf8427e"',
          ContentType: 'video/mp4',
        });

        const result = await s3.headObject('u00000001-media', 'videos/intro.mp4');

        expect(sendSpy).toHaveBeenCalledTimes(1);
        const cmd = sendSpy.mock.calls[0]?.[0];
        expect(cmd).toBeInstanceOf(HeadObjectCommand);
        expect((cmd as HeadObjectCommand).input).toEqual({
          Bucket: 'u00000001-media',
          Key: 'videos/intro.mp4',
        });
        expect(result).toEqual({
          sizeBytes: 2048,
          etag: 'd41d8cd98f00b204e9800998ecf8427e',
          contentType: 'video/mp4',
        });
      } finally {
        await s3.onModuleDestroy();
      }
    });

    it('maps 404 / NotFound to StorageDomainError(OBJECT_NOT_FOUND)', async () => {
      const s3 = new RustfsS3Service(createTestEnv());
      try {
        vi.spyOn(getInternalSend(s3), 'send').mockRejectedValue({
          name: 'NotFound',
          message: 'Not Found',
          $metadata: { httpStatusCode: 404 },
        });

        let caught: unknown;
        try {
          await s3.headObject('u00000001-media', 'missing/file.png');
        } catch (err) {
          caught = err;
        }

        expect(caught).toBeInstanceOf(StorageDomainError);
        expect((caught as StorageDomainError).code).toBe('OBJECT_NOT_FOUND');
      } finally {
        await s3.onModuleDestroy();
      }
    });

    it('rejects invalid object keys via objectKeySchema without calling S3', async () => {
      const s3 = new RustfsS3Service(createTestEnv());
      try {
        const sendSpy = vi.spyOn(getInternalSend(s3), 'send');
        await expect(s3.headObject('u00000001-media', '../secret.txt')).rejects.toThrow();
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        await s3.onModuleDestroy();
      }
    });
  });

  describe('deleteObjectsByPrefix', () => {
    it('rejects empty or whitespace prefix without calling S3', async () => {
      const s3 = new RustfsS3Service(createTestEnv());
      try {
        const sendSpy = vi.spyOn(getInternalSend(s3), 'send');

        await expect(s3.deleteObjectsByPrefix('zeno-media-derived', '')).rejects.toThrow();
        await expect(s3.deleteObjectsByPrefix('zeno-media-derived', '   ')).rejects.toThrow();
        expect(sendSpy).not.toHaveBeenCalled();
      } finally {
        await s3.onModuleDestroy();
      }
    });

    it('paginates through multiple ListObjectsV2 pages and returns total deleted count', async () => {
      const s3 = new RustfsS3Service(createTestEnv());
      try {
        const listTokens: Array<string | undefined> = [];
        const deletedBatches: string[][] = [];

        vi.spyOn(getInternalSend(s3), 'send').mockImplementation(async (cmd) => {
          if (cmd instanceof ListObjectsV2Command) {
            listTokens.push(cmd.input.ContinuationToken);
            expect(cmd.input.Bucket).toBe('zeno-media-derived');
            expect(cmd.input.Prefix).toBe('u1/b1/asset-123/');
            expect(cmd.input.MaxKeys).toBe(1000);

            if (!cmd.input.ContinuationToken) {
              return {
                Contents: [
                  { Key: 'u1/b1/asset-123/master.m3u8' },
                  { Key: 'u1/b1/asset-123/360p/index.m3u8' },
                ],
                IsTruncated: true,
                NextContinuationToken: 'page-2-token',
              };
            }

            return {
              Contents: [{ Key: 'u1/b1/asset-123/360p/seg-000.ts' }],
              IsTruncated: false,
            };
          }

          if (cmd instanceof DeleteObjectsCommand) {
            const keys = (cmd.input.Delete?.Objects ?? [])
              .map((obj) => obj.Key)
              .filter((k): k is string => typeof k === 'string');
            deletedBatches.push(keys);
            return { Deleted: keys.map((Key) => ({ Key })), Errors: [] };
          }

          return {};
        });

        const totalDeleted = await s3.deleteObjectsByPrefix(
          'zeno-media-derived',
          'u1/b1/asset-123/',
        );

        expect(totalDeleted).toBe(3);
        expect(listTokens).toEqual([undefined, 'page-2-token']);
        expect(deletedBatches).toEqual([
          ['u1/b1/asset-123/master.m3u8', 'u1/b1/asset-123/360p/index.m3u8'],
          ['u1/b1/asset-123/360p/seg-000.ts'],
        ]);
      } finally {
        await s3.onModuleDestroy();
      }
    });
  });
});

describe('RedisService media cache & notify helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockPipeline.lpush.mockReturnThis();
    mockPipeline.ltrim.mockReturnThis();
    mockPipeline.exec.mockResolvedValue([
      [null, 1],
      [null, 'OK'],
    ]);
    mockRedisClient.set.mockResolvedValue('OK');
    mockRedisClient.del.mockResolvedValue(1);
    mockRedisClient.quit.mockResolvedValue('OK');
  });

  it('lpushAndTrim pushes job id and trims list to maxLen (default 1000)', async () => {
    const redis = new RedisService(createTestEnv());
    try {
      await redis.lpushAndTrim('media:jobs:notify', 'job-uuid-1');
      expect(mockRedisClient.pipeline).toHaveBeenCalledTimes(1);
      expect(mockPipeline.lpush).toHaveBeenCalledWith('media:jobs:notify', 'job-uuid-1');
      expect(mockPipeline.ltrim).toHaveBeenCalledWith('media:jobs:notify', 0, 999);
      expect(mockPipeline.exec).toHaveBeenCalledTimes(1);

      await redis.lpushAndTrim('media:jobs:notify', 'job-uuid-2', 250);
      expect(mockPipeline.lpush).toHaveBeenLastCalledWith('media:jobs:notify', 'job-uuid-2');
      expect(mockPipeline.ltrim).toHaveBeenLastCalledWith('media:jobs:notify', 0, 249);
    } finally {
      await redis.onModuleDestroy();
    }
  });

  it('setBucketMediaMetaCache stores payload under media:meta:bucket:<name> with TTL', async () => {
    const redis = new RedisService(createTestEnv());
    try {
      const payload = JSON.stringify({ isPublicRead: true, cdnEnabled: true });
      await redis.setBucketMediaMetaCache('u00000001-media', payload);
      expect(mockRedisClient.set).toHaveBeenCalledWith(
        'media:meta:bucket:u00000001-media',
        payload,
        'EX',
        30,
      );

      await redis.setBucketMediaMetaCache('u00000001-media', payload, 60);
      expect(mockRedisClient.set).toHaveBeenLastCalledWith(
        'media:meta:bucket:u00000001-media',
        payload,
        'EX',
        60,
      );
    } finally {
      await redis.onModuleDestroy();
    }
  });

  it('invalidateBucketMediaMetaCache deletes media:meta:bucket:<name>', async () => {
    const redis = new RedisService(createTestEnv());
    try {
      await redis.invalidateBucketMediaMetaCache('u00000001-media');
      expect(mockRedisClient.del).toHaveBeenCalledWith('media:meta:bucket:u00000001-media');
    } finally {
      await redis.onModuleDestroy();
    }
  });
});
