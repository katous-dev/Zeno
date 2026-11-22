import { Inject, Injectable } from '@nestjs/common';
import { AwsClient } from 'aws4fetch';
import { ENV_CONFIG, type EnvConfig } from '../../config/env';
import type { IamPolicyDocument } from './policy-builder';
import { StorageDomainError, mapStorageError } from './storage.errors';

export interface CreateServiceAccountParams {
  targetUser: string;
  accessKey: string;
  secretKey: string;
  policyDoc: IamPolicyDocument;
  expiresAt?: Date;
  name: string;
}

interface DataUsageBucketEntry {
  size?: number;
  objects_count?: number;
}

interface DataUsageInfoResponse {
  buckets_usage?: Record<string, DataUsageBucketEntry>;
  bucket_sizes?: Record<string, number>;
}

interface AdminInfoResponse {
  info?: {
    mode?: string;
  };
}

function extractXmlTag(body: string, tagName: string): string | undefined {
  const match = new RegExp(`<${tagName}>([^<]+)</${tagName}>`, 'i').exec(body);
  return match?.[1]?.trim();
}

@Injectable()
export class RustfsAdminService {
  private readonly awsClient: AwsClient;
  private readonly baseUrl: string;

  constructor(@Inject(ENV_CONFIG) env: EnvConfig) {
    this.baseUrl = env.RUSTFS_INTERNAL_ENDPOINT.replace(/\/+$/, '');
    this.awsClient = new AwsClient({
      accessKeyId: env.RUSTFS_ACCESS_KEY,
      secretAccessKey: env.RUSTFS_SECRET_KEY,
      service: 's3',
      region: env.RUSTFS_REGION,
    });
  }

  private async requestAdmin(
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    pathAndQuery: string,
    jsonBody?: unknown,
  ): Promise<{ status: number; text: string }> {
    let response: Response;
    try {
      response = await this.awsClient.fetch(`${this.baseUrl}${pathAndQuery}`, {
        method,
        signal: AbortSignal.timeout(10_000),
        ...(jsonBody !== undefined
          ? {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(jsonBody),
            }
          : {}),
      });
    } catch (networkErr) {
      throw mapStorageError(networkErr, 'RustFS Admin API is unreachable');
    }

    const text = await response.text();
    return { status: response.status, text };
  }

  private throwAdminHttpError(
    status: number,
    responseText: string,
    fallbackMessage: string,
  ): never {
    const xmlCode = extractXmlTag(responseText, 'Code');
    const xmlMessage = extractXmlTag(responseText, 'Message');

    throw mapStorageError(
      {
        Code: xmlCode,
        message: xmlMessage ?? fallbackMessage,
        $metadata: { httpStatusCode: status },
      },
      fallbackMessage,
    );
  }

  async upsertIamUser(iamUser: string, secretKey: string): Promise<void> {
    const { status, text } = await this.requestAdmin(
      'PUT',
      `/rustfs/admin/v3/add-user?accessKey=${encodeURIComponent(iamUser)}`,
      {
        secretKey,
        status: 'enabled',
      },
    );

    if (status < 200 || status >= 300) {
      this.throwAdminHttpError(status, text, `Failed to provision IAM user "${iamUser}"`);
    }
  }

  async setIamUserStatus(iamUser: string, enabled: boolean): Promise<void> {
    const statusParam = enabled ? 'enabled' : 'disabled';
    const { status, text } = await this.requestAdmin(
      'PUT',
      `/rustfs/admin/v3/set-user-status?accessKey=${encodeURIComponent(iamUser)}&status=${statusParam}`,
    );

    if (status < 200 || status >= 300) {
      this.throwAdminHttpError(status, text, `Failed to update status for IAM user "${iamUser}"`);
    }
  }

  async attachUserPolicy(
    iamUser: string,
    policyName: string,
    policyDoc: IamPolicyDocument,
  ): Promise<void> {
    const putPolicy = await this.requestAdmin(
      'PUT',
      `/rustfs/admin/v3/add-canned-policy?name=${encodeURIComponent(policyName)}`,
      policyDoc,
    );

    if (putPolicy.status < 200 || putPolicy.status >= 300) {
      this.throwAdminHttpError(
        putPolicy.status,
        putPolicy.text,
        `Failed to upsert IAM policy "${policyName}"`,
      );
    }

    const attach = await this.requestAdmin(
      'PUT',
      `/rustfs/admin/v3/set-user-or-group-policy?policyName=${encodeURIComponent(policyName)}&userOrGroup=${encodeURIComponent(iamUser)}&isGroup=false`,
    );

    if (attach.status < 200 || attach.status >= 300) {
      this.throwAdminHttpError(
        attach.status,
        attach.text,
        `Failed to attach IAM policy "${policyName}" to "${iamUser}"`,
      );
    }
  }

  async createServiceAccount(params: CreateServiceAccountParams): Promise<void> {
    const { status, text } = await this.requestAdmin(
      'PUT',
      '/rustfs/admin/v3/add-service-account',
      {
        targetUser: params.targetUser,
        accessKey: params.accessKey,
        secretKey: params.secretKey,
        name: params.name,
        policy: JSON.stringify(params.policyDoc),
        ...(params.expiresAt ? { expiration: params.expiresAt.toISOString() } : {}),
      },
    );

    if (status < 200 || status >= 300) {
      this.throwAdminHttpError(
        status,
        text,
        `Failed to create service account for "${params.targetUser}"`,
      );
    }
  }

  async deleteServiceAccount(accessKeyId: string): Promise<void> {
    const { status, text } = await this.requestAdmin(
      'DELETE',
      `/rustfs/admin/v3/delete-service-account?accessKey=${encodeURIComponent(accessKeyId)}`,
    );

    if (status >= 200 && status < 300) {
      return;
    }

    if (status === 404 || /service account not exist/i.test(text)) {
      return;
    }

    this.throwAdminHttpError(status, text, `Failed to delete service account "${accessKeyId}"`);
  }

  async setBucketHardQuota(bucketName: string, quotaBytes: number): Promise<void> {
    if (!Number.isInteger(quotaBytes) || quotaBytes <= 0) {
      throw new StorageDomainError(
        'STORAGE_UNAVAILABLE',
        `Invalid bucket hard quota: ${quotaBytes}`,
      );
    }

    const { status, text } = await this.requestAdmin(
      'PUT',
      `/rustfs/admin/v3/quota/${encodeURIComponent(bucketName)}`,
      {
        quota: quotaBytes,
        quota_type: 'HARD',
      },
    );

    if (status < 200 || status >= 300) {
      this.throwAdminHttpError(status, text, `Failed to set hard quota on bucket "${bucketName}"`);
    }

    // RustFS 1.0.4 returns 503 "Bucket quota check temporarily unavailable" on newly created
    // buckets until the usage scanner registers buckets_usage[bucketName] (~0.5-1.5s).
    await this.waitForBucketQuotaTrackerReady(bucketName);
  }

  private async waitForBucketQuotaTrackerReady(bucketName: string): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const { status, text } = await this.requestAdmin('GET', '/rustfs/admin/v3/datausageinfo');
      if (status >= 200 && status < 300) {
        try {
          const parsed = JSON.parse(text) as DataUsageInfoResponse & {
            usage_snapshot_converged?: boolean;
          };
          if (
            parsed.buckets_usage?.[bucketName] !== undefined &&
            parsed.usage_snapshot_converged !== false
          ) {
            return;
          }
        } catch {
          // Retry until deadline
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  async getBucketUsage(bucketName: string): Promise<{ usedBytes: number; objectCount: number }> {
    const { status, text } = await this.requestAdmin('GET', '/rustfs/admin/v3/datausageinfo');

    if (status < 200 || status >= 300) {
      this.throwAdminHttpError(
        status,
        text,
        `Failed to read bucket usage for "${bucketName}"`,
      );
    }

    try {
      const parsed = JSON.parse(text) as DataUsageInfoResponse;
      const entry = parsed.buckets_usage?.[bucketName];
      const usedBytes = Number(entry?.size ?? parsed.bucket_sizes?.[bucketName] ?? 0);
      const objectCount = Number(entry?.objects_count ?? 0);

      return {
        usedBytes: Number.isFinite(usedBytes) && usedBytes >= 0 ? usedBytes : 0,
        objectCount: Number.isFinite(objectCount) && objectCount >= 0 ? objectCount : 0,
      };
    } catch (parseErr) {
      throw new StorageDomainError(
        'STORAGE_UNAVAILABLE',
        'Invalid JSON returned by RustFS datausageinfo endpoint',
        undefined,
        parseErr,
      );
    }
  }

  async checkClusterHealth(): Promise<{ healthy: boolean }> {
    try {
      const { status, text } = await this.requestAdmin('GET', '/rustfs/admin/v3/info');
      if (status < 200 || status >= 300) {
        return { healthy: false };
      }
      const parsed = JSON.parse(text) as AdminInfoResponse;
      return { healthy: parsed.info?.mode === 'online' };
    } catch {
      return { healthy: false };
    }
  }
}
