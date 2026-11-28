import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteBucketCommand,
  DeleteBucketPolicyCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutBucketCorsCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketPolicyCommand,
  PutObjectCommand,
  PutPublicAccessBlockCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { folderPrefixSchema, objectKeySchema } from '@rustfs-cloud/shared';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import {
  buildContentDispositionAttachment,
  buildPublicReadBucketPolicy,
  resolvePreviewResponseHeaders,
} from './policy-builder';
import { StorageDomainError, mapStorageError } from './storage.errors';

export interface ObjectSummaryItem {
  key: string;
  sizeBytes: number;
  lastModified: string | null;
  etag: string | null;
}

export interface ListObjectsPageParams {
  bucketName: string;
  prefix?: string;
  continuationToken?: string;
  maxKeys?: number;
  delimiter?: string;
}

export interface ListObjectsPageResult {
  folders: string[];
  objects: ObjectSummaryItem[];
  nextCursor: string | null;
}

export interface SignPutObjectParams {
  bucketName: string;
  key: string;
  contentType: string;
  sizeBytes: number;
  expiresInSec?: number;
}

export interface InitMultipartParams {
  bucketName: string;
  key: string;
  contentType: string;
}

export interface CompleteMultipartParams {
  bucketName: string;
  key: string;
  uploadId: string;
  parts: Array<{ partNumber: number; etag: string }>;
}

const DEFAULT_PRESIGN_EXPIRES_SEC = 900;
const DEFAULT_UPLOAD_PART_EXPIRES_SEC = 3600;
const S3_DELETE_BATCH_LIMIT = 1000;

@Injectable()
export class RustfsS3Service implements OnModuleDestroy {
  private readonly internalClient: S3Client;
  private readonly publicSignerClient: S3Client;
  private readonly appUrl: string;

  constructor(@Inject(ENV_CONFIG) env: EnvConfig) {
    this.appUrl = env.APP_URL;

    const sharedCredentials = {
      accessKeyId: env.RUSTFS_ACCESS_KEY,
      secretAccessKey: env.RUSTFS_SECRET_KEY,
    };

    this.internalClient = new S3Client({
      endpoint: env.RUSTFS_INTERNAL_ENDPOINT,
      region: env.RUSTFS_REGION,
      forcePathStyle: true,
      maxAttempts: 6,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: sharedCredentials,
    });

    this.publicSignerClient = new S3Client({
      endpoint: env.RUSTFS_PUBLIC_ENDPOINT,
      region: env.RUSTFS_REGION,
      forcePathStyle: true,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      credentials: sharedCredentials,
    });
  }

  async createBucketWithDefaults(bucketName: string): Promise<void> {
    try {
      await this.internalClient.send(new CreateBucketCommand({ Bucket: bucketName }));
    } catch (err) {
      throw mapStorageError(err, `Failed to create bucket "${bucketName}"`);
    }

    try {
      await this.internalClient.send(
        new PutPublicAccessBlockCommand({
          Bucket: bucketName,
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: true,
            RestrictPublicBuckets: true,
          },
        }),
      );

      await this.internalClient.send(
        new PutBucketCorsCommand({
          Bucket: bucketName,
          CORSConfiguration: {
            CORSRules: [
              {
                AllowedOrigins: [this.appUrl],
                AllowedMethods: ['GET', 'PUT', 'HEAD'],
                AllowedHeaders: ['*'],
                ExposeHeaders: ['ETag'],
              },
            ],
          },
        }),
      );

      await this.internalClient.send(
        new PutBucketLifecycleConfigurationCommand({
          Bucket: bucketName,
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
        }),
      );
    } catch (configErr) {
      try {
        await this.internalClient.send(new DeleteBucketCommand({ Bucket: bucketName }));
      } catch {
        // Best-effort compensating rollback; preserve original configuration error
      }
      throw mapStorageError(
        configErr,
        `Failed to apply mandatory defaults to bucket "${bucketName}"`,
      );
    }
  }

  async deleteBucket(bucketName: string): Promise<void> {
    try {
      await this.internalClient.send(new DeleteBucketCommand({ Bucket: bucketName }));
    } catch (err) {
      throw mapStorageError(err, `Failed to delete bucket "${bucketName}"`);
    }
  }

  async isBucketEmpty(bucketName: string): Promise<boolean> {
    try {
      const [objectsRes, uploadsRes] = await Promise.all([
        this.internalClient.send(
          new ListObjectsV2Command({
            Bucket: bucketName,
            MaxKeys: 1,
          }),
        ),
        this.internalClient.send(
          new ListMultipartUploadsCommand({
            Bucket: bucketName,
            MaxUploads: 1,
          }),
        ),
      ]);

      return (objectsRes.Contents?.length ?? 0) === 0 && (uploadsRes.Uploads?.length ?? 0) === 0;
    } catch (err) {
      throw mapStorageError(err, `Failed to check whether bucket "${bucketName}" is empty`);
    }
  }

  private async sendDeleteObjectsBatch(
    bucketName: string,
    keys: string[],
    fallbackMessage: string,
  ): Promise<void> {
    const delRes = await this.internalClient.send(
      new DeleteObjectsCommand({
        Bucket: bucketName,
        Delete: {
          Objects: keys.map((Key) => ({ Key })),
          Quiet: true,
        },
      }),
    );

    if (delRes.Errors && delRes.Errors.length > 0) {
      const firstErr = delRes.Errors[0];
      throw mapStorageError(
        {
          Code: firstErr?.Code,
          message: firstErr?.Message ?? fallbackMessage,
        },
        fallbackMessage,
      );
    }
  }

  async emptyBucketAll(bucketName: string): Promise<void> {
    try {
      let continuationToken: string | undefined;
      do {
        const listed = await this.internalClient.send(
          new ListObjectsV2Command({
            Bucket: bucketName,
            MaxKeys: S3_DELETE_BATCH_LIMIT,
            ContinuationToken: continuationToken,
          }),
        );

        const keys = (listed.Contents ?? [])
          .map((item) => item.Key)
          .filter((key): key is string => typeof key === 'string' && key.length > 0);

        if (keys.length > 0) {
          await this.sendDeleteObjectsBatch(
            bucketName,
            keys,
            `Failed to empty bucket "${bucketName}"`,
          );
        }

        continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
      } while (continuationToken);

      let keyMarker: string | undefined;
      let uploadIdMarker: string | undefined;
      let mpuTruncated = false;
      do {
        const mpListed = await this.internalClient.send(
          new ListMultipartUploadsCommand({
            Bucket: bucketName,
            KeyMarker: keyMarker,
            UploadIdMarker: uploadIdMarker,
          }),
        );

        const uploads = mpListed.Uploads ?? [];
        await Promise.all(
          uploads.map((u) => {
            if (!u.Key || !u.UploadId) {
              return Promise.resolve();
            }
            return this.internalClient.send(
              new AbortMultipartUploadCommand({
                Bucket: bucketName,
                Key: u.Key,
                UploadId: u.UploadId,
              }),
            );
          }),
        );

        mpuTruncated = Boolean(mpListed.IsTruncated);
        keyMarker = mpuTruncated ? mpListed.NextKeyMarker : undefined;
        uploadIdMarker = mpuTruncated ? mpListed.NextUploadIdMarker : undefined;
      } while (mpuTruncated && keyMarker);
    } catch (err) {
      throw mapStorageError(err, `Failed to empty bucket "${bucketName}"`);
    }
  }

  async setPublicReadPolicy(bucketName: string, enabled: boolean): Promise<void> {
    try {
      if (enabled) {
        await this.internalClient.send(
          new PutPublicAccessBlockCommand({
            Bucket: bucketName,
            PublicAccessBlockConfiguration: {
              BlockPublicAcls: false,
              IgnorePublicAcls: false,
              BlockPublicPolicy: false,
              RestrictPublicBuckets: false,
            },
          }),
        );

        await this.internalClient.send(
          new PutBucketPolicyCommand({
            Bucket: bucketName,
            Policy: JSON.stringify(buildPublicReadBucketPolicy(bucketName)),
          }),
        );
        return;
      }

      try {
        await this.internalClient.send(new DeleteBucketPolicyCommand({ Bucket: bucketName }));
      } catch (policyErr) {
        const code = (policyErr as { Code?: string; name?: string })?.Code ?? (policyErr as { name?: string })?.name;
        if (code !== 'NoSuchBucketPolicy') {
          throw policyErr;
        }
      }

      await this.internalClient.send(
        new PutPublicAccessBlockCommand({
          Bucket: bucketName,
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: true,
            RestrictPublicBuckets: true,
          },
        }),
      );
    } catch (err) {
      throw mapStorageError(err, `Failed to update public access policy on "${bucketName}"`);
    }
  }

  async listObjectsPage(params: ListObjectsPageParams): Promise<ListObjectsPageResult> {
    try {
      const response = await this.internalClient.send(
        new ListObjectsV2Command({
          Bucket: params.bucketName,
          Prefix: params.prefix,
          Delimiter: params.delimiter ?? '/',
          ContinuationToken: params.continuationToken,
          MaxKeys: params.maxKeys ?? 100,
        }),
      );

      const folders = (response.CommonPrefixes ?? [])
        .map((cp) => cp.Prefix)
        .filter((prefix): prefix is string => typeof prefix === 'string' && prefix.length > 0);

      const objects: ObjectSummaryItem[] = [];
      for (const item of response.Contents ?? []) {
        if (!item.Key) {
          continue;
        }
        if (params.prefix && item.Key === params.prefix && (item.Size ?? 0) === 0) {
          continue;
        }
        objects.push({
          key: item.Key,
          sizeBytes: item.Size ?? 0,
          lastModified: item.LastModified ? item.LastModified.toISOString() : null,
          etag: item.ETag ?? null,
        });
      }

      return {
        folders,
        objects,
        nextCursor: response.IsTruncated ? (response.NextContinuationToken ?? null) : null,
      };
    } catch (err) {
      throw mapStorageError(err, `Failed to list objects in bucket "${params.bucketName}"`);
    }
  }

  async putZeroByteFolder(bucketName: string, prefix: string): Promise<void> {
    const normalizedPrefix = folderPrefixSchema.parse(prefix);
    try {
      await this.internalClient.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Key: normalizedPrefix,
          Body: Buffer.alloc(0),
          ContentLength: 0,
          ContentType: 'application/x-directory',
        }),
      );
    } catch (err) {
      throw mapStorageError(err, `Failed to create folder "${normalizedPrefix}"`);
    }
  }

  async deleteByKeysOrPrefix(
    bucketName: string,
    target: { keys?: string[]; folderPrefix?: string },
  ): Promise<{ deletedCount: number }> {
    const validatedKeys =
      target.keys && target.keys.length > 0
        ? target.keys.map((k) => objectKeySchema.parse(k))
        : undefined;
    const normalizedPrefix = target.folderPrefix
      ? folderPrefixSchema.parse(target.folderPrefix)
      : undefined;

    try {
      let deletedCount = 0;

      if (validatedKeys) {
        for (let i = 0; i < validatedKeys.length; i += S3_DELETE_BATCH_LIMIT) {
          const chunk = validatedKeys.slice(i, i + S3_DELETE_BATCH_LIMIT);
          await this.sendDeleteObjectsBatch(
            bucketName,
            chunk,
            `Failed to delete objects from bucket "${bucketName}"`,
          );
          deletedCount += chunk.length;
        }
        return { deletedCount };
      }

      if (normalizedPrefix) {
        let continuationToken: string | undefined;
        do {
          const listed = await this.internalClient.send(
            new ListObjectsV2Command({
              Bucket: bucketName,
              Prefix: normalizedPrefix,
              MaxKeys: S3_DELETE_BATCH_LIMIT,
              ContinuationToken: continuationToken,
            }),
          );

          const batchKeys = (listed.Contents ?? [])
            .map((obj) => obj.Key)
            .filter((k): k is string => typeof k === 'string' && k.length > 0);

          if (batchKeys.length > 0) {
            await this.sendDeleteObjectsBatch(
              bucketName,
              batchKeys,
              `Failed to delete objects from bucket "${bucketName}"`,
            );
            deletedCount += batchKeys.length;
          }

          continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
        } while (continuationToken);
      }

      return { deletedCount };
    } catch (err) {
      if (err instanceof StorageDomainError) {
        throw err;
      }
      throw mapStorageError(err, `Failed to delete objects from bucket "${bucketName}"`);
    }
  }

  async signPutObject(params: SignPutObjectParams): Promise<{ url: string; expiresInSec: number }> {
    const safeKey = objectKeySchema.parse(params.key);
    const expiresInSec = params.expiresInSec ?? DEFAULT_PRESIGN_EXPIRES_SEC;

    try {
      const url = await getSignedUrl(
        this.publicSignerClient,
        new PutObjectCommand({
          Bucket: params.bucketName,
          Key: safeKey,
          ContentType: params.contentType,
          ContentLength: params.sizeBytes,
        }),
        {
          expiresIn: expiresInSec,
          signableHeaders: new Set(['content-length', 'content-type']),
        },
      );

      return { url, expiresInSec };
    } catch (err) {
      throw mapStorageError(err, 'Failed to sign PUT URL');
    }
  }

  async signGetObject(
    bucketName: string,
    key: string,
    opts: { download?: boolean; expiresInSec?: number } = {},
  ): Promise<{ url: string; expiresInSec: number }> {
    const safeKey = objectKeySchema.parse(key);
    const expiresInSec = opts.expiresInSec ?? DEFAULT_PRESIGN_EXPIRES_SEC;

    try {
      const previewHeaders = opts.download ? null : resolvePreviewResponseHeaders(safeKey);
      const url = await getSignedUrl(
        this.publicSignerClient,
        new GetObjectCommand({
          Bucket: bucketName,
          Key: safeKey,
          ...(opts.download
            ? { ResponseContentDisposition: buildContentDispositionAttachment(safeKey) }
            : {
                ResponseContentType: previewHeaders?.contentType,
                ResponseContentDisposition: previewHeaders?.forceAttachment
                  ? buildContentDispositionAttachment(safeKey)
                  : 'inline',
              }),
        }),
        { expiresIn: expiresInSec },
      );

      return { url, expiresInSec };
    } catch (err) {
      throw mapStorageError(err, 'Failed to sign GET URL');
    }
  }

  async initMultipart(params: InitMultipartParams): Promise<{ uploadId: string }> {
    const safeKey = objectKeySchema.parse(params.key);

    try {
      const res = await this.internalClient.send(
        new CreateMultipartUploadCommand({
          Bucket: params.bucketName,
          Key: safeKey,
          ContentType: params.contentType,
        }),
      );

      if (!res.UploadId) {
        throw new StorageDomainError(
          'STORAGE_UNAVAILABLE',
          'RustFS did not return an UploadId for multipart upload',
        );
      }

      return { uploadId: res.UploadId };
    } catch (err) {
      throw mapStorageError(err, 'Failed to initiate multipart upload');
    }
  }

  async signUploadPart(
    bucketName: string,
    key: string,
    uploadId: string,
    partNumber: number,
    expectedContentLength: number,
  ): Promise<{ url: string; expiresInSec: number }> {
    const safeKey = objectKeySchema.parse(key);

    try {
      const url = await getSignedUrl(
        this.publicSignerClient,
        new UploadPartCommand({
          Bucket: bucketName,
          Key: safeKey,
          UploadId: uploadId,
          PartNumber: partNumber,
          ContentLength: expectedContentLength,
        }),
        {
          expiresIn: DEFAULT_UPLOAD_PART_EXPIRES_SEC,
          signableHeaders: new Set(['content-length']),
        },
      );

      return { url, expiresInSec: DEFAULT_UPLOAD_PART_EXPIRES_SEC };
    } catch (err) {
      throw mapStorageError(err, `Failed to sign multipart upload part ${partNumber}`);
    }
  }

  async completeMultipart(params: CompleteMultipartParams): Promise<{ etag: string | null }> {
    const safeKey = objectKeySchema.parse(params.key);
    const orderedParts = [...params.parts]
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((part) => ({
        PartNumber: part.partNumber,
        ETag: part.etag,
      }));

    try {
      const res = await this.internalClient.send(
        new CompleteMultipartUploadCommand({
          Bucket: params.bucketName,
          Key: safeKey,
          UploadId: params.uploadId,
          MultipartUpload: { Parts: orderedParts },
        }),
      );

      return { etag: res.ETag ?? null };
    } catch (err) {
      throw mapStorageError(err, 'Failed to complete multipart upload');
    }
  }

  async abortMultipart(bucketName: string, key: string, uploadId: string): Promise<void> {
    const safeKey = objectKeySchema.parse(key);

    try {
      await this.internalClient.send(
        new AbortMultipartUploadCommand({
          Bucket: bucketName,
          Key: safeKey,
          UploadId: uploadId,
        }),
      );
    } catch (err) {
      const mapped = mapStorageError(err, 'Failed to abort multipart upload');
      if (mapped.code === 'OBJECT_NOT_FOUND') {
        return;
      }
      throw mapped;
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.internalClient.destroy();
    this.publicSignerClient.destroy();
  }
}
