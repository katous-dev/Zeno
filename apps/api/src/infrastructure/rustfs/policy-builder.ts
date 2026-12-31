import type { AccessKeyScope } from '@rustfs-cloud/shared';

export interface IamPolicyStatement {
  Sid?: string;
  Effect: 'Allow' | 'Deny';
  Principal?: { AWS: string[] } | '*';
  Action: string[];
  Resource: string[];
}

export interface IamPolicyDocument {
  Version: '2012-10-17';
  Statement: IamPolicyStatement[];
}

const TENANT_BUCKET_PREFIX_REGEX = /^u[0-9a-f]{8}-$/;
const SAFE_BUCKET_NAME_REGEX = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;

const BUCKET_READ_ACTIONS = ['s3:ListBucket', 's3:GetBucketLocation'];
const OBJECT_READ_ACTIONS = ['s3:GetObject'];
const OBJECT_WRITE_ONLY_ACTIONS = [
  's3:PutObject',
  's3:AbortMultipartUpload',
  's3:ListMultipartUploadParts',
];
const OBJECT_READ_WRITE_ACTIONS = [
  's3:GetObject',
  's3:PutObject',
  's3:DeleteObject',
  's3:AbortMultipartUpload',
  's3:ListMultipartUploadParts',
];

function assertValidBucketPrefix(bucketPrefix: string): void {
  if (!TENANT_BUCKET_PREFIX_REGEX.test(bucketPrefix)) {
    throw new Error(`Invalid tenant bucket prefix "${bucketPrefix}": expected u<8hex>-`);
  }
}

export function buildTenantIamPolicy(bucketPrefix: string): IamPolicyDocument {
  assertValidBucketPrefix(bucketPrefix);

  return {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Action: [...BUCKET_READ_ACTIONS],
        Resource: [`arn:aws:s3:::${bucketPrefix}*`],
      },
      {
        Effect: 'Allow',
        Action: [...OBJECT_READ_WRITE_ACTIONS],
        Resource: [`arn:aws:s3:::${bucketPrefix}*/*`],
      },
    ],
  };
}

export function buildSuspendDenyPolicy(bucketPrefix: string): IamPolicyDocument {
  assertValidBucketPrefix(bucketPrefix);

  return {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Deny',
        Action: ['s3:*'],
        Resource: [`arn:aws:s3:::${bucketPrefix}*`, `arn:aws:s3:::${bucketPrefix}*/*`],
      },
    ],
  };
}

export function buildServiceAccountSessionPolicy(
  bucketPrefix: string,
  scope: AccessKeyScope,
  rustfsBucketName?: string,
): IamPolicyDocument {
  assertValidBucketPrefix(bucketPrefix);

  if (rustfsBucketName !== undefined) {
    if (
      !rustfsBucketName.startsWith(bucketPrefix) ||
      rustfsBucketName.length <= bucketPrefix.length ||
      !SAFE_BUCKET_NAME_REGEX.test(rustfsBucketName)
    ) {
      throw new Error(
        `Bucket "${rustfsBucketName}" does not belong to tenant prefix "${bucketPrefix}"`,
      );
    }
  }

  const bucketArn = rustfsBucketName
    ? `arn:aws:s3:::${rustfsBucketName}`
    : `arn:aws:s3:::${bucketPrefix}*`;
  const objectArn = rustfsBucketName
    ? `arn:aws:s3:::${rustfsBucketName}/*`
    : `arn:aws:s3:::${bucketPrefix}*/*`;

  if (scope === 'read_only') {
    return {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: [...BUCKET_READ_ACTIONS],
          Resource: [bucketArn],
        },
        {
          Effect: 'Allow',
          Action: [...OBJECT_READ_ACTIONS],
          Resource: [objectArn],
        },
      ],
    };
  }

  if (scope === 'write_only') {
    return {
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: [...OBJECT_WRITE_ONLY_ACTIONS],
          Resource: [objectArn],
        },
      ],
    };
  }

  return {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Action: [...BUCKET_READ_ACTIONS],
        Resource: [bucketArn],
      },
      {
        Effect: 'Allow',
        Action: [...OBJECT_READ_WRITE_ACTIONS],
        Resource: [objectArn],
      },
    ],
  };
}

export function buildPublicReadBucketPolicy(bucketName: string): IamPolicyDocument {
  if (!SAFE_BUCKET_NAME_REGEX.test(bucketName)) {
    throw new Error(`Invalid bucket name "${bucketName}"`);
  }

  return {
    Version: '2012-10-17',
    Statement: [
      {
        Effect: 'Allow',
        Principal: { AWS: ['*'] },
        Action: ['s3:GetObject'],
        Resource: [`arn:aws:s3:::${bucketName}/*`],
      },
    ],
  };
}

function encodeRfc5987Value(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function toAsciiTokenFallback(value: string): string {
  const transliterated = value
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');

  return transliterated.length > 0 ? transliterated : 'download';
}

export function buildContentDispositionAttachment(rawFilename: string): string {
  const segments = rawFilename.split('/').filter((segment) => segment.length > 0);
  const baseSegment = segments.length > 0 ? (segments[segments.length - 1] ?? '') : rawFilename;

  let cleaned = '';
  for (let i = 0; i < baseSegment.length; i++) {
    const ch = baseSegment[i];
    const code = baseSegment.charCodeAt(i);
    if (ch === undefined || code <= 0x1f || code === 0x7f || ch === '"' || ch === '\\') {
      continue;
    }
    cleaned += ch;
  }

  const utf8Name = cleaned.trim().length > 0 ? cleaned.trim() : 'download';
  const asciiToken = toAsciiTokenFallback(utf8Name);
  const encodedUtf8 = encodeRfc5987Value(utf8Name);

  return `attachment; filename=${asciiToken}; filename*=UTF-8''${encodedUtf8}`;
}

export interface PreviewResponseHeaders {
  contentType: string;
  forceAttachment: boolean;
}

const SAFE_INLINE_PREVIEW_MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  json: 'application/json',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
};

export function resolvePreviewResponseHeaders(rawKey: string): PreviewResponseHeaders {
  const segments = rawKey.split('/').filter((segment) => segment.length > 0);
  const baseSegment = segments.length > 0 ? (segments[segments.length - 1] ?? '') : rawKey;
  const dotIdx = baseSegment.lastIndexOf('.');
  if (dotIdx >= 0 && dotIdx < baseSegment.length - 1) {
    const ext = baseSegment.slice(dotIdx + 1).toLowerCase();
    const safeMime = SAFE_INLINE_PREVIEW_MIME_BY_EXT[ext];
    if (safeMime) {
      return {
        contentType: safeMime,
        forceAttachment: false,
      };
    }
  }

  return {
    contentType: 'application/octet-stream',
    forceAttachment: true,
  };
}
