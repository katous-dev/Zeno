import {
  GetBucketCorsCommand,
  GetBucketLifecycleConfigurationCommand,
  GetPublicAccessBlockCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { AwsClient } from 'aws4fetch';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type EnvConfig, loadEnv } from '../../../config/env';
import {
  type IamPolicyDocument,
  buildServiceAccountSessionPolicy,
  buildSuspendDenyPolicy,
  buildTenantIamPolicy,
} from '../policy-builder';
import { RustfsAdminService } from '../rustfs-admin.client';
import { RustfsS3Service } from '../rustfs-s3.client';
import { StorageDomainError, mapStorageError } from '../storage.errors';

const ENDPOINT = process.env.RUSTFS_INTERNAL_ENDPOINT ?? 'http://127.0.0.1:9000';
const ROOT_ACCESS_KEY = process.env.RUSTFS_ACCESS_KEY ?? 'rustfsadmin';
const ROOT_SECRET_KEY = process.env.RUSTFS_SECRET_KEY ?? 'rustfsadmin';
const REGION = process.env.RUSTFS_REGION ?? 'us-east-1';

const BACKEND_ADMIN_USER = 'svc_backend_smoke';
const BACKEND_ADMIN_SECRET = 'svc_backend_smoke_secret_2026';
const BACKEND_ADMIN_POLICY = 'backend-admin-smoke-policy';

const ROLLBACK_USER = 'svc_rollback_smoke';
const ROLLBACK_SECRET = 'svc_rollback_smoke_secret_2026';
const ROLLBACK_POLICY = 'rollback-no-lifecycle-smoke-policy';

const TENANT_IAM_USER = 'u_00000001';
const TENANT_IAM_SECRET = 'tenant_iam_secret_u00000001';
const TENANT_POLICY_NAME = 'tenant-u_00000001';
const TENANT_PREFIX = 'u00000001-';
const TENANT_BUCKET = 'u00000001-smoke';
const ROLLBACK_BUCKET = 'u00000001-rollback';
const OTHER_TENANT_BUCKET = 'u99999999-isolated';

const SA_RW_ACCESS_KEY = 'AKSMOKERW0000001';
const SA_RW_SECRET_KEY = 'SKSMOKERW0000000000000001';
const SA_WO_ACCESS_KEY = 'AKSMOKEWO0000002';
const SA_WO_SECRET_KEY = 'SKSMOKEWO0000000000000002';

describe('RustFS 1.0.4 live integration smoke test', () => {
  let rootAws: AwsClient;
  let rootAdmin: RustfsAdminService;
  let adminService: RustfsAdminService;
  let s3Service: RustfsS3Service;
  let inspectS3: S3Client;

  function makeEnv(accessKey: string, secretKey: string): EnvConfig {
    return loadEnv({
      ...process.env,
      NODE_ENV: 'test',
      APP_URL: 'http://localhost:3000',
      RUSTFS_INTERNAL_ENDPOINT: ENDPOINT,
      RUSTFS_PUBLIC_ENDPOINT: ENDPOINT,
      RUSTFS_REGION: REGION,
      RUSTFS_ACCESS_KEY: accessKey,
      RUSTFS_SECRET_KEY: secretKey,
    });
  }

  async function adminCleanup(method: string, path: string): Promise<void> {
    try {
      await rootAws.fetch(`${ENDPOINT}${path}`, { method });
    } catch {
      // Best-effort cleanup
    }
  }

  beforeAll(async () => {
    rootAws = new AwsClient({
      accessKeyId: ROOT_ACCESS_KEY,
      secretAccessKey: ROOT_SECRET_KEY,
      service: 's3',
      region: REGION,
    });

    const rootEnv = makeEnv(ROOT_ACCESS_KEY, ROOT_SECRET_KEY);
    rootAdmin = new RustfsAdminService(rootEnv);

    // Bootstrap dedicated least-privilege Backend Admin IAM user + explicit policy
    const backendAdminPolicyDoc: IamPolicyDocument = {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: [
            'admin:CreateUser',
            'admin:DeleteUser',
            'admin:ListUsers',
            'admin:EnableUser',
            'admin:DisableUser',
            'admin:GetUser',
            'admin:CreatePolicy',
            'admin:DeletePolicy',
            'admin:GetPolicy',
            'admin:ListUserPolicies',
            'admin:AttachUserOrGroupPolicy',
            'admin:CreateServiceAccount',
            'admin:UpdateServiceAccount',
            'admin:RemoveServiceAccount',
            'admin:ListServiceAccounts',
            'admin:SetBucketQuota',
            'admin:ServerInfo',
            'admin:DataUsageInfo',
          ],
          Resource: ['arn:aws:s3:::*'],
        },
        {
          Effect: 'Allow',
          Action: ['s3:*'],
          Resource: ['arn:aws:s3:::*', 'arn:aws:s3:::*/*'],
        },
      ],
    };

    await rootAdmin.upsertIamUser(BACKEND_ADMIN_USER, BACKEND_ADMIN_SECRET);
    await rootAdmin.attachUserPolicy(
      BACKEND_ADMIN_USER,
      BACKEND_ADMIN_POLICY,
      backendAdminPolicyDoc,
    );

    const backendAdminEnv = makeEnv(BACKEND_ADMIN_USER, BACKEND_ADMIN_SECRET);
    adminService = new RustfsAdminService(backendAdminEnv);
    s3Service = new RustfsS3Service(backendAdminEnv);

    inspectS3 = new S3Client({
      endpoint: ENDPOINT,
      region: REGION,
      forcePathStyle: true,
      credentials: {
        accessKeyId: BACKEND_ADMIN_USER,
        secretAccessKey: BACKEND_ADMIN_SECRET,
      },
    });

    // Clean any stale bucket from aborted prior runs, then create isolated foreign bucket
    for (const stale of [TENANT_BUCKET, ROLLBACK_BUCKET, OTHER_TENANT_BUCKET]) {
      try {
        await s3Service.emptyBucketAll(stale);
        await s3Service.deleteBucket(stale);
      } catch {
        // Ignore if not found
      }
    }
    await s3Service.createBucketWithDefaults(OTHER_TENANT_BUCKET);
  }, 30_000);

  afterAll(async () => {
    for (const b of [TENANT_BUCKET, ROLLBACK_BUCKET, OTHER_TENANT_BUCKET]) {
      try {
        await s3Service.emptyBucketAll(b);
        await s3Service.deleteBucket(b);
      } catch {
        // Ignore
      }
    }

    for (const ak of [SA_RW_ACCESS_KEY, SA_WO_ACCESS_KEY]) {
      await adminCleanup('DELETE', `/rustfs/admin/v3/delete-service-account?accessKey=${ak}`);
    }
    for (const u of [TENANT_IAM_USER, ROLLBACK_USER, BACKEND_ADMIN_USER]) {
      await adminCleanup('DELETE', `/rustfs/admin/v3/remove-user?accessKey=${u}`);
    }
    for (const p of [TENANT_POLICY_NAME, ROLLBACK_POLICY, BACKEND_ADMIN_POLICY]) {
      await adminCleanup('DELETE', `/rustfs/admin/v3/remove-canned-policy?name=${p}`);
    }

    inspectS3?.destroy();
    await s3Service?.onModuleDestroy();
  }, 30_000);

  it('verifies cluster health via dedicated least-privilege backend admin credential', async () => {
    const health = await adminService.checkClusterHealth();
    expect(health).toEqual({ healthy: true });
  });

  it('performs compensating DeleteBucket rollback when post-create configuration fails on live RustFS', async () => {
    // Provision an IAM user that can CreateBucket, DeleteBucket, PutBucketPublicAccessBlock, and PutBucketCors,
    // but lacks s3:PutLifecycleConfiguration so step 3 fails over the real wire on RustFS 1.0.4.
    const partialPolicy: IamPolicyDocument = {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: [
            's3:CreateBucket',
            's3:DeleteBucket',
            's3:PutBucketPublicAccessBlock',
            's3:PutBucketCors',
          ],
          Resource: [`arn:aws:s3:::${ROLLBACK_BUCKET}`, `arn:aws:s3:::${ROLLBACK_BUCKET}/*`],
        },
      ],
    };

    await adminService.upsertIamUser(ROLLBACK_USER, ROLLBACK_SECRET);
    await adminService.attachUserPolicy(ROLLBACK_USER, ROLLBACK_POLICY, partialPolicy);

    const limitedS3 = new RustfsS3Service(makeEnv(ROLLBACK_USER, ROLLBACK_SECRET));
    try {
      await expect(limitedS3.createBucketWithDefaults(ROLLBACK_BUCKET)).rejects.toBeInstanceOf(
        StorageDomainError,
      );

      // Bucket must have been deleted by compensating rollback
      await expect(s3Service.isBucketEmpty(ROLLBACK_BUCKET)).rejects.toMatchObject({
        code: 'OBJECT_NOT_FOUND',
      });
    } finally {
      await limitedS3.onModuleDestroy();
    }
  });

  it('executes full IAM user + policy + bucket defaults + hard quota + targetUser service account + multipart lifecycle', async () => {
    // 1. Create tenant IAM user + attach prefix-scoped policy using dedicated least-privilege adminService
    await adminService.upsertIamUser(TENANT_IAM_USER, TENANT_IAM_SECRET);
    await adminService.attachUserPolicy(
      TENANT_IAM_USER,
      TENANT_POLICY_NAME,
      buildTenantIamPolicy(TENANT_PREFIX),
    );
    await adminService.setIamUserStatus(TENANT_IAM_USER, true);

    // 2. Create bucket with mandatory defaults via dedicated least-privilege s3Service
    await s3Service.createBucketWithDefaults(TENANT_BUCKET);

    const pab = await inspectS3.send(new GetPublicAccessBlockCommand({ Bucket: TENANT_BUCKET }));
    expect(pab.PublicAccessBlockConfiguration).toMatchObject({
      BlockPublicAcls: true,
      IgnorePublicAcls: true,
      BlockPublicPolicy: true,
      RestrictPublicBuckets: true,
    });

    const cors = await inspectS3.send(new GetBucketCorsCommand({ Bucket: TENANT_BUCKET }));
    expect(cors.CORSRules?.[0]?.ExposeHeaders).toContain('ETag');
    expect(cors.CORSRules?.[0]?.AllowedOrigins).toEqual(['http://localhost:3000']);

    const lifecycle = await inspectS3.send(
      new GetBucketLifecycleConfigurationCommand({ Bucket: TENANT_BUCKET }),
    );
    expect(lifecycle.Rules?.[0]?.AbortIncompleteMultipartUpload?.DaysAfterInitiation).toBe(1);

    // 3. Apply 1,024-byte Hard Bucket Quota via dedicated least-privilege adminService
    await adminService.setBucketHardQuota(TENANT_BUCKET, 1024);

    // 4. Verify RustFS 1.0.4 GHSA-5354 cross-user targetUser boundary maps cleanly to StorageDomainError,
    //    then mint derived read_write & write_only service accounts with inline session policy + expiresAt
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    const rwSessionPolicy = buildServiceAccountSessionPolicy(
      TENANT_PREFIX,
      'read_write',
      TENANT_BUCKET,
    );
    const woSessionPolicy = buildServiceAccountSessionPolicy(
      TENANT_PREFIX,
      'write_only',
      TENANT_BUCKET,
    );

    await expect(
      adminService.createServiceAccount({
        targetUser: TENANT_IAM_USER,
        accessKey: SA_RW_ACCESS_KEY,
        secretKey: SA_RW_SECRET_KEY,
        policyDoc: rwSessionPolicy,
        expiresAt,
        name: 'smoke-rw-key',
      }),
    ).rejects.toMatchObject({
      name: 'StorageDomainError',
      code: 'FORBIDDEN',
    });

    await rootAdmin.createServiceAccount({
      targetUser: TENANT_IAM_USER,
      accessKey: SA_RW_ACCESS_KEY,
      secretKey: SA_RW_SECRET_KEY,
      policyDoc: rwSessionPolicy,
      expiresAt,
      name: 'smoke-rw-key',
    });

    await rootAdmin.createServiceAccount({
      targetUser: TENANT_IAM_USER,
      accessKey: SA_WO_ACCESS_KEY,
      secretKey: SA_WO_SECRET_KEY,
      policyDoc: woSessionPolicy,
      expiresAt,
      name: 'smoke-wo-key',
    });

    const tenantRwS3 = new S3Client({
      endpoint: ENDPOINT,
      region: REGION,
      forcePathStyle: true,
      credentials: {
        accessKeyId: SA_RW_ACCESS_KEY,
        secretAccessKey: SA_RW_SECRET_KEY,
      },
    });
    const tenantWoS3 = new S3Client({
      endpoint: ENDPOINT,
      region: REGION,
      forcePathStyle: true,
      credentials: {
        accessKeyId: SA_WO_ACCESS_KEY,
        secretAccessKey: SA_WO_SECRET_KEY,
      },
    });

    try {
      // 5. Upload 512B object below quota -> 200 OK
      const putOk = await tenantRwS3.send(
        new PutObjectCommand({
          Bucket: TENANT_BUCKET,
          Key: 'reports/Báo cáo Q4.txt',
          Body: Buffer.alloc(512, 'a'),
          ContentType: 'text/plain',
        }),
      );
      expect(putOk.$metadata.httpStatusCode).toBe(200);

      // 6. Upload 2,048B object exceeding 1,024B hard quota -> rejected as StorageDomainError(QUOTA_EXCEEDED)
      let quotaDomainErr: StorageDomainError | undefined;
      try {
        await tenantRwS3.send(
          new PutObjectCommand({
            Bucket: TENANT_BUCKET,
            Key: 'reports/too-large.bin',
            Body: Buffer.alloc(2048, 'b'),
          }),
        );
      } catch (rawErr) {
        quotaDomainErr = mapStorageError(rawErr);
      }
      expect(quotaDomainErr).toBeInstanceOf(StorageDomainError);
      expect(quotaDomainErr?.code).toBe('QUOTA_EXCEEDED');

      // 7. Tenant isolation: ListBuckets with write_only SA fails with AccessDenied,
      //    cross-tenant bucket is never exposed or readable, and suspended tenant Explicit Deny blocks ListBuckets
      let woListErr: StorageDomainError | undefined;
      try {
        await tenantWoS3.send(new ListBucketsCommand({}));
      } catch (rawErr) {
        woListErr = mapStorageError(rawErr);
      }
      expect(woListErr?.code).toBe('FORBIDDEN');

      let crossTenantErr: StorageDomainError | undefined;
      try {
        await tenantRwS3.send(new ListObjectsV2Command({ Bucket: OTHER_TENANT_BUCKET }));
      } catch (rawErr) {
        crossTenantErr = mapStorageError(rawErr);
      }
      expect(crossTenantErr?.code).toBe('FORBIDDEN');

      const rwBuckets = await tenantRwS3.send(new ListBucketsCommand({}));
      expect(rwBuckets.Buckets?.map((b) => b.Name)).not.toContain(OTHER_TENANT_BUCKET);

      // Test tenant suspension Explicit Deny immediately blocks ListBuckets even on read_write SA
      await adminService.attachUserPolicy(
        TENANT_IAM_USER,
        TENANT_POLICY_NAME,
        buildSuspendDenyPolicy(TENANT_PREFIX),
      );
      let suspendedListErr: StorageDomainError | undefined;
      try {
        await tenantRwS3.send(new ListBucketsCommand({}));
      } catch (rawErr) {
        suspendedListErr = mapStorageError(rawErr);
      }
      expect(suspendedListErr?.code).toBe('FORBIDDEN');

      // Restore tenant policy
      await adminService.attachUserPolicy(
        TENANT_IAM_USER,
        TENANT_POLICY_NAME,
        buildTenantIamPolicy(TENANT_PREFIX),
      );

      // 8. Verify Presigned GET with Content-Disposition attachment & Multipart exact Content-Length signing
      const signedGet = await s3Service.signGetObject(TENANT_BUCKET, 'reports/Báo cáo Q4.txt', {
        download: true,
        expiresInSec: 300,
      });
      const getRes = await fetch(signedGet.url);
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get('content-disposition')).toContain(
        encodeURIComponent('Báo cáo Q4.txt'),
      );

      // Raise quota to 16 KiB to exercise Multipart + Virtual Folder + Usage
      await adminService.setBucketHardQuota(TENANT_BUCKET, 16 * 1024);
      await s3Service.putZeroByteFolder(TENANT_BUCKET, 'banners');

      const { uploadId } = await s3Service.initMultipart({
        bucketName: TENANT_BUCKET,
        key: 'banners/hero.bin',
        contentType: 'application/octet-stream',
      });
      const signedPart = await s3Service.signUploadPart(
        TENANT_BUCKET,
        'banners/hero.bin',
        uploadId,
        1,
        1024,
      );

      // Mismatched Content-Length must be rejected by RustFS SigV4 verification
      const badPart = await fetch(signedPart.url, {
        method: 'PUT',
        body: Buffer.alloc(512, 1),
      });
      expect(badPart.status).toBe(403);

      // Exact Content-Length succeeds and returns ETag
      const okPart = await fetch(signedPart.url, {
        method: 'PUT',
        body: Buffer.alloc(1024, 1),
      });
      expect(okPart.status).toBe(200);
      const partEtag = okPart.headers.get('etag');
      expect(partEtag).toBeTruthy();

      await s3Service.completeMultipart({
        bucketName: TENANT_BUCKET,
        key: 'banners/hero.bin',
        uploadId,
        parts: [{ partNumber: 1, etag: partEtag as string }],
      });

      // Verify virtual folder listing & public-read toggle over live HTTP
      const rootPage = await s3Service.listObjectsPage({ bucketName: TENANT_BUCKET });
      expect(rootPage.folders).toContain('banners/');

      const bannersPage = await s3Service.listObjectsPage({
        bucketName: TENANT_BUCKET,
        prefix: 'banners/',
      });
      expect(bannersPage.objects.map((o) => o.key)).toEqual(['banners/hero.bin']);

      await s3Service.setPublicReadPolicy(TENANT_BUCKET, true);
      const anonOk = await fetch(`${ENDPOINT}/${TENANT_BUCKET}/banners/hero.bin`);
      expect(anonOk.status).toBe(200);

      await s3Service.setPublicReadPolicy(TENANT_BUCKET, false);
      const anonBlocked = await fetch(`${ENDPOINT}/${TENANT_BUCKET}/banners/hero.bin`);
      expect(anonBlocked.status).toBe(403);

      // 9. Verify getBucketUsage reports non-zero bytes & object count (poll for scanner convergence)
      let usage = await adminService.getBucketUsage(TENANT_BUCKET);
      const usageDeadline = Date.now() + 8_000;
      while (usage.usedBytes < 1536 && Date.now() < usageDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        usage = await adminService.getBucketUsage(TENANT_BUCKET);
      }
      expect(usage.usedBytes).toBeGreaterThanOrEqual(1536);
      expect(usage.objectCount).toBeGreaterThanOrEqual(2);

      // Verify deleteByKeysOrPrefix removes virtual folder subtree cleanly
      const delFolder = await s3Service.deleteByKeysOrPrefix(TENANT_BUCKET, {
        folderPrefix: 'banners',
      });
      expect(delFolder.deletedCount).toBe(2);

      // 10. Non-empty deleteBucket must throw BUCKET_NOT_EMPTY
      await expect(s3Service.deleteBucket(TENANT_BUCKET)).rejects.toMatchObject({
        code: 'BUCKET_NOT_EMPTY',
      });

      // Leave one dangling multipart upload to prove emptyBucketAll aborts dangling MPUs too
      await s3Service.initMultipart({
        bucketName: TENANT_BUCKET,
        key: 'dangling.bin',
        contentType: 'application/octet-stream',
      });
      expect(await s3Service.isBucketEmpty(TENANT_BUCKET)).toBe(false);

      // 11. Revoke service accounts via dedicated least-privilege adminService, empty bucket, and delete bucket
      await adminService.deleteServiceAccount(SA_RW_ACCESS_KEY);
      await adminService.deleteServiceAccount(SA_WO_ACCESS_KEY);
      // Idempotent second delete must not throw
      await adminService.deleteServiceAccount(SA_RW_ACCESS_KEY);

      await s3Service.emptyBucketAll(TENANT_BUCKET);
      expect(await s3Service.isBucketEmpty(TENANT_BUCKET)).toBe(true);
      await s3Service.deleteBucket(TENANT_BUCKET);
    } finally {
      tenantRwS3.destroy();
      tenantWoS3.destroy();
    }
  }, 30_000);
});
