import { describe, expect, it } from 'vitest';
import {
  buildContentDispositionAttachment,
  buildPublicReadBucketPolicy,
  buildServiceAccountSessionPolicy,
  buildSuspendDenyPolicy,
  buildTenantIamPolicy,
  resolvePreviewResponseHeaders,
} from '../policy-builder';

describe('policy-builder', () => {
  it('never includes s3:ListAllMyBuckets and scopes strictly to bucketPrefix*', () => {
    const doc = buildTenantIamPolicy('u9f8a2b1c-');
    const actions = doc.Statement.flatMap((s) => s.Action);

    expect(actions).not.toContain('s3:ListAllMyBuckets');
    expect(actions).not.toContain('s3:CreateBucket');
    expect(actions).not.toContain('s3:DeleteBucket');
    expect(actions).not.toContain('s3:*');
    expect(doc.Statement[0]?.Resource).toEqual(['arn:aws:s3:::u9f8a2b1c-*']);
    expect(doc.Statement[1]?.Resource).toEqual(['arn:aws:s3:::u9f8a2b1c-*/*']);
  });

  it('rejects malformed bucket prefixes to prevent wildcard ARN injection', () => {
    expect(() => buildTenantIamPolicy('')).toThrow();
    expect(() => buildTenantIamPolicy('*')).toThrow();
    expect(() => buildTenantIamPolicy('u1234-')).toThrow();
    expect(() => buildTenantIamPolicy('U9F8A2B1C-')).toThrow();
  });

  it('builds an explicit deny policy covering bucket and object ARNs on tenant suspension', () => {
    const doc = buildSuspendDenyPolicy('u9f8a2b1c-');

    expect(doc.Statement).toHaveLength(1);
    expect(doc.Statement[0]).toEqual({
      Effect: 'Deny',
      Action: ['s3:*'],
      Resource: ['arn:aws:s3:::u9f8a2b1c-*', 'arn:aws:s3:::u9f8a2b1c-*/*'],
    });
  });

  it('builds scoped session policies for read_only, write_only, and single-bucket read_write', () => {
    const readOnly = buildServiceAccountSessionPolicy('u9f8a2b1c-', 'read_only');
    const readActions = readOnly.Statement.flatMap((s) => s.Action);
    expect(readActions).toEqual(['s3:ListBucket', 's3:GetBucketLocation', 's3:GetObject']);

    const writeOnly = buildServiceAccountSessionPolicy('u9f8a2b1c-', 'write_only');
    const writeActions = writeOnly.Statement.flatMap((s) => s.Action);
    expect(writeActions).toEqual([
      's3:PutObject',
      's3:AbortMultipartUpload',
      's3:ListMultipartUploadParts',
    ]);
    expect(writeActions).not.toContain('s3:ListBucket');
    expect(writeActions).not.toContain('s3:GetObject');

    const singleBucket = buildServiceAccountSessionPolicy(
      'u9f8a2b1c-',
      'read_write',
      'u9f8a2b1c-assets',
    );
    expect(singleBucket.Statement[0]?.Resource).toEqual(['arn:aws:s3:::u9f8a2b1c-assets']);
    expect(singleBucket.Statement[1]?.Resource).toEqual(['arn:aws:s3:::u9f8a2b1c-assets/*']);

    expect(() =>
      buildServiceAccountSessionPolicy('u9f8a2b1c-', 'read_write', 'u00000000-other'),
    ).toThrow();
  });

  it('builds anonymous public read bucket policy strictly for s3:GetObject on bucket/*', () => {
    const doc = buildPublicReadBucketPolicy('u9f8a2b1c-public');
    expect(doc.Statement).toEqual([
      {
        Effect: 'Allow',
        Principal: { AWS: ['*'] },
        Action: ['s3:GetObject'],
        Resource: ['arn:aws:s3:::u9f8a2b1c-public/*'],
      },
    ]);
  });

  it('sanitizes CRLF, quotes, backslashes, and encodes Vietnamese UTF-8 filenames in Content-Disposition', () => {
    const header = buildContentDispositionAttachment('Báo cáo "Q4"\r\n2026\\.pdf');
    expect(header).not.toMatch(/[\r\n"]/);
    expect(header).toContain("filename*=UTF-8''");
    expect(header).toContain(encodeURIComponent('Báo cáo Q42026.pdf'));
  });

  it('extracts basename from nested S3 object keys in Content-Disposition', () => {
    const header = buildContentDispositionAttachment('finance/2026/Hóa đơn tháng 11.pdf');
    expect(header).not.toMatch(/[\r\n"\\]/);
    expect(header).toContain(encodeURIComponent('Hóa đơn tháng 11.pdf'));
    expect(header).not.toContain('finance');
  });

  it('resolves safe inline ResponseContentType for allowlisted types and forces attachment for active/unknown types', () => {
    expect(resolvePreviewResponseHeaders('docs/report.PDF')).toEqual({
      contentType: 'application/pdf',
      forceAttachment: false,
    });
    expect(resolvePreviewResponseHeaders('img/photo.webp')).toEqual({
      contentType: 'image/webp',
      forceAttachment: false,
    });
    expect(resolvePreviewResponseHeaders('data/summary.json')).toEqual({
      contentType: 'application/json',
      forceAttachment: false,
    });

    for (const unsafeKey of [
      'evil.html',
      'evil.HTM',
      'vector.svg',
      'hack.pdf.html',
      'scripts/app.js',
      'feed.xml',
      'readme-without-ext',
    ]) {
      expect(resolvePreviewResponseHeaders(unsafeKey)).toEqual({
        contentType: 'application/octet-stream',
        forceAttachment: true,
      });
    }
  });
});
