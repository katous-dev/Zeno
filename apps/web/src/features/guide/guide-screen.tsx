'use client';

import type { BucketDto, PaginatedResponse, StorageOverviewDto } from '@rustfs-cloud/shared';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowRight,
  BookOpen,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Database,
  KeyRound,
  PlugZap,
  ShieldCheck,
  Terminal,
} from 'lucide-react';
import Link from 'next/link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { CopyField } from '@/components/copy-field';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';

type SdkTabId = 'nodejs' | 'python' | 'laravel' | 'go' | 'awscli';

interface SdkTabSpec {
  id: SdkTabId;
  label: string;
  installCmd?: string;
  buildCode: (ctx: { endpoint: string; region: string; bucket: string }) => string;
}

const NODEJS_SDK_TAB: SdkTabSpec = {
  id: 'nodejs',
  label: 'Node.js / TypeScript',
  installCmd: 'pnpm add @aws-sdk/client-s3 @aws-sdk/s3-request-presigner',
  buildCode: ({ endpoint, region, bucket }) => `import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

export const s3 = new S3Client({
  region: process.env.S3_REGION ?? '${region}',
  endpoint: process.env.S3_ENDPOINT ?? '${endpoint}',
  forcePathStyle: true, // Bắt buộc bật Path-Style cho Zeno / RustFS
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
  },
});

const BUCKET = process.env.S3_BUCKET ?? '${bucket}';

// 1. Upload file từ Backend lên Zeno
export async function uploadToZeno(key: string, body: Buffer, contentType: string) {
  await s3.send(
    new PutObjectCommand({
      Bucket: BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );
  // Nếu Bucket đang bật Public Read, dùng thẳng URL này cho thẻ <img> / <video>:
  return \`\${process.env.S3_ENDPOINT ?? '${endpoint}'}/\${BUCKET}/\${key}\`;
}

// 2. Tạo link xem/tải tạm thời (15 phút) cho Bucket Private
export async function getSignedDownloadUrl(key: string) {
  return getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: BUCKET, Key: key }),
    { expiresIn: 900 },
  );
}`,
};

const SDK_TABS: readonly SdkTabSpec[] = [
  NODEJS_SDK_TAB,
  {
    id: 'python',
    label: 'Python (boto3)',
    installCmd: 'pip install boto3',
    buildCode: ({ endpoint, region, bucket }) => `import os
import boto3
from botocore.config import Config

s3 = boto3.client(
    "s3",
    endpoint_url=os.environ.get("S3_ENDPOINT", "${endpoint}"),
    aws_access_key_id=os.environ["S3_ACCESS_KEY_ID"],
    aws_secret_access_key=os.environ["S3_SECRET_ACCESS_KEY"],
    region_name=os.environ.get("S3_REGION", "${region}"),
    config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
)

BUCKET = os.environ.get("S3_BUCKET", "${bucket}")

# Upload file lên Zeno
s3.upload_file("./avatar.png", BUCKET, "avatars/user-01.png", ExtraArgs={"ContentType": "image/png"})

# Tạo Presigned URL có hạn 15 phút cho Bucket Private
url = s3.generate_presigned_url(
    "get_object",
    Params={"Bucket": BUCKET, "Key": "avatars/user-01.png"},
    ExpiresIn=900,
)`,
  },
  {
    id: 'laravel',
    label: 'PHP / Laravel',
    installCmd: 'composer require league/flysystem-aws-s3-v3 "^3.0"',
    buildCode: ({ endpoint, region, bucket }) => `# Khai báo trực tiếp trong file .env của dự án Laravel (config/filesystems.php hỗ trợ sẵn):
FILESYSTEM_DISK=s3
AWS_ACCESS_KEY_ID=your_access_key_id
AWS_SECRET_ACCESS_KEY=your_secret_access_key
AWS_DEFAULT_REGION=${region}
AWS_BUCKET=${bucket}
AWS_ENDPOINT=${endpoint}
AWS_URL=${endpoint}/${bucket}
AWS_USE_PATH_STYLE_ENDPOINT=true

# Sử dụng trong Controller Laravel:
# use Illuminate\\Support\\Facades\\Storage;
# $path = Storage::disk('s3')->putFile('uploads', $request->file('image'));
# $publicUrl = Storage::disk('s3')->url($path);`,
  },
  {
    id: 'go',
    label: 'Go (AWS SDK v2)',
    installCmd: 'go get github.com/aws/aws-sdk-go-v2/service/s3 github.com/aws/aws-sdk-go-v2/credentials',
    buildCode: ({ endpoint, region, bucket }) => `package storage

import (
	"context"
	"os"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

func NewZenoClient() *s3.Client {
	return s3.New(s3.Options{
		Region:       "${region}",
		BaseEndpoint: aws.String("${endpoint}"),
		UsePathStyle: true, // Bắt buộc cho Zeno / RustFS
		Credentials: credentials.NewStaticCredentialsProvider(
			os.Getenv("S3_ACCESS_KEY_ID"),
			os.Getenv("S3_SECRET_ACCESS_KEY"),
			"",
		),
	})
}

// Bucket mẫu: "${bucket}"
var _ = context.Background`,
  },
  {
    id: 'awscli',
    label: 'AWS CLI',
    buildCode: ({ endpoint, region, bucket }) => `# Cấu hình profile "zeno" 1 lần trên máy:
aws configure set aws_access_key_id <ACCESS_KEY_ID> --profile zeno
aws configure set aws_secret_access_key <SECRET_ACCESS_KEY> --profile zeno
aws configure set default.region ${region} --profile zeno
aws configure set default.s3.addressing_style path --profile zeno

# Tải file lên & kiểm tra danh sách đối tượng trong bucket:
aws --profile zeno --endpoint-url ${endpoint} s3 cp ./banner.png s3://${bucket}/banner.png
aws --profile zeno --endpoint-url ${endpoint} s3 ls s3://${bucket}/`,
  },
];

function CopyCodeBlockButton({ value, ariaLabel }: { value: string; ariaLabel: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  async function handleCopy() {
    try {
      await navigator.clipboard?.writeText(value);
      setCopied(true);
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      // Ignore clipboard failure in restricted contexts
    }
  }

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
      aria-label={ariaLabel}
      className="md-btn-tonal min-h-9 px-3 py-1.5 text-xs inline-flex items-center gap-1.5"
    >
      {copied ? (
        <Check className="w-3.5 h-3.5" style={{ color: 'var(--md-success)' }} aria-hidden="true" />
      ) : (
        <Copy className="w-3.5 h-3.5" aria-hidden="true" />
      )}
      <span>{copied ? 'Đã sao chép' : 'Sao chép code'}</span>
    </button>
  );
}

export function GuideScreen() {
  const { user, isAuthenticated } = useAuth();
  const [activeTab, setActiveTab] = useState<SdkTabId>('nodejs');
  const [selectedBucketName, setSelectedBucketName] = useState<string>('');

  const overviewQuery = useQuery({
    queryKey: ['/api/buckets/overview'],
    queryFn: () => apiFetch<StorageOverviewDto>('/api/buckets/overview'),
    enabled: isAuthenticated,
  });

  const bucketsQuery = useQuery({
    queryKey: ['/api/buckets'],
    queryFn: () => apiFetch<PaginatedResponse<BucketDto>>('/api/buckets'),
    enabled: isAuthenticated,
  });

  const overview = overviewQuery.data;
  const buckets = bucketsQuery.data?.data ?? [];

  const s3Endpoint =
    overview?.s3Endpoint || process.env.NEXT_PUBLIC_S3_ENDPOINT || 'http://localhost:9000';
  const s3Region = overview?.s3Region || 'us-east-1';
  const bucketPrefix = user?.bucketPrefix || overview?.bucketPrefix || 'u1a2b3c4-';

  const effectiveBucketName = useMemo(() => {
    if (selectedBucketName && buckets.some((b) => b.rustfsBucketName === selectedBucketName)) {
      return selectedBucketName;
    }
    return buckets[0]?.rustfsBucketName ?? `${bucketPrefix}media`;
  }, [selectedBucketName, buckets, bucketPrefix]);

  const envBlock = useMemo(
    () =>
      `S3_ENDPOINT=${s3Endpoint}
S3_REGION=${s3Region}
S3_BUCKET=${effectiveBucketName}
S3_ACCESS_KEY_ID=your_access_key_id
S3_SECRET_ACCESS_KEY=your_secret_access_key`,
    [s3Endpoint, s3Region, effectiveBucketName],
  );

  const currentTabSpec = SDK_TABS.find((t) => t.id === activeTab) ?? NODEJS_SDK_TAB;
  const currentCode = useMemo(
    () =>
      currentTabSpec.buildCode({
        endpoint: s3Endpoint,
        region: s3Region,
        bucket: effectiveBucketName,
      }),
    [currentTabSpec, s3Endpoint, s3Region, effectiveBucketName],
  );

  return (
    <div className="space-y-6 max-w-6xl mx-auto min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="inline-flex items-center gap-1.5 text-xs font-medium px-2.5 py-1 rounded-full chip-primary mb-2">
            <BookOpen className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Tài liệu tích hợp S3</span>
          </div>
          <h1 className="text-xl font-semibold tracking-tight">
            Hướng dẫn kết nối Zeno với các Project khác
          </h1>
          <p className="text-xs mt-1 max-w-3xl" style={{ color: 'var(--md-on-surface-variant)' }}>
            Zeno tương thích chuẩn Amazon S3 (`SigV4` + `Path-Style`). Mọi đoạn cấu hình bên dưới đã
            được điền tự động theo Endpoint và tiền tố Bucket của tài khoản bạn.
          </p>
        </div>

        {buckets.length > 0 && (
          <div className="flex items-center gap-2">
            <label htmlFor="guide-bucket-select" className="text-xs font-medium whitespace-nowrap">
              Chọn Bucket mẫu:
            </label>
            <select
              id="guide-bucket-select"
              value={effectiveBucketName}
              onChange={(e) => setSelectedBucketName(e.target.value)}
              className="md-input min-h-10 px-3 py-2 text-xs font-mono-tech"
            >
              {buckets.map((bucket) => (
                <option key={bucket.id} value={bucket.rustfsBucketName}>
                  {bucket.rustfsBucketName} ({bucket.isPublicRead ? 'Public' : 'Private'})
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* 3-Step Quickstart */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="md-card p-5 space-y-2.5 flex flex-col justify-between">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="w-6 h-6 rounded-full text-xs font-semibold inline-flex items-center justify-center chip-primary">
                1
              </span>
              <h2 className="text-sm font-semibold flex items-center gap-1.5">
                <Database className="w-4 h-4" style={{ color: 'var(--md-primary)' }} aria-hidden="true" />
                <span>Tạo Bucket riêng cho dự án</span>
              </h2>
            </div>
            <p className="text-xs leading-relaxed" style={{ color: 'var(--md-on-surface-variant)' }}>
              Tạo bucket và sao chép tên đầy đủ có tiền tố{' '}
              <code className="font-mono-tech">{bucketPrefix}</code>. Bật{' '}
              <strong>Public Read</strong> nếu muốn nhúng thẳng link ảnh/video lên web công khai.
            </p>
          </div>
          <Link
            href="/buckets"
            className="text-xs font-medium inline-flex items-center gap-1 hover:underline pt-1"
            style={{ color: 'var(--md-primary)' }}
          >
            <span>Đi tới Quản lý Buckets</span>
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </Link>
        </div>

        <div className="md-card p-5 space-y-2.5 flex flex-col justify-between">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="w-6 h-6 rounded-full text-xs font-semibold inline-flex items-center justify-center chip-primary">
                2
              </span>
              <h2 className="text-sm font-semibold flex items-center gap-1.5">
                <KeyRound className="w-4 h-4" style={{ color: 'var(--md-primary)' }} aria-hidden="true" />
                <span>Cấp Access Key theo Bucket</span>
              </h2>
            </div>
            <p className="text-xs leading-relaxed" style={{ color: 'var(--md-on-surface-variant)' }}>
              Tạo Service Account với quyền <code className="font-mono-tech">read_write</code> hoặc{' '}
              <code className="font-mono-tech">read_only</code> giới hạn trong đúng bucket đó để cô
              lập rủi ro giữa các dự án.
            </p>
          </div>
          <Link
            href="/access-keys"
            className="text-xs font-medium inline-flex items-center gap-1 hover:underline pt-1"
            style={{ color: 'var(--md-primary)' }}
          >
            <span>Đi tới Access Keys</span>
            <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
          </Link>
        </div>

        <div className="md-card p-5 space-y-2.5 flex flex-col justify-between">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="w-6 h-6 rounded-full text-xs font-semibold inline-flex items-center justify-center chip-primary">
                3
              </span>
              <h2 className="text-sm font-semibold flex items-center gap-1.5">
                <PlugZap className="w-4 h-4" style={{ color: 'var(--md-primary)' }} aria-hidden="true" />
                <span>Bật chế độ Path-Style</span>
              </h2>
            </div>
            <p className="text-xs leading-relaxed" style={{ color: 'var(--md-on-surface-variant)' }}>
              Trong mọi S3 SDK, luôn bật{' '}
              <code className="font-mono-tech">forcePathStyle: true</code> (hoặc{' '}
              <code className="font-mono-tech">addressing_style = path</code>) để gọi đúng định dạng{' '}
              <code className="font-mono-tech">&lt;endpoint&gt;/&lt;bucket&gt;/&lt;key&gt;</code>.
            </p>
          </div>
          <div className="pt-1">
            <CopyField value={s3Endpoint} label="S3 Endpoint" className="w-full" />
          </div>
        </div>
      </div>

      {/* .env Configuration Card */}
      <section aria-label="Biến môi trường mẫu" className="md-card p-5 space-y-3 min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Terminal className="w-4 h-4 shrink-0" style={{ color: 'var(--md-primary)' }} aria-hidden="true" />
            <h2 className="text-sm font-semibold">Biến môi trường (.env) đặt bên Project của bạn</h2>
          </div>
          <CopyCodeBlockButton value={envBlock} ariaLabel="Sao chép cấu hình .env" />
        </div>

        <pre
          className="p-4 rounded-2xl text-xs font-mono-tech overflow-x-auto leading-relaxed"
          style={{
            backgroundColor: 'var(--md-surface-low)',
            border: '1px solid var(--md-outline-variant)',
          }}
        >
          <code>{envBlock}</code>
        </pre>
      </section>

      {/* Multi-language SDK Tabs */}
      <section aria-label="Mã nguồn tích hợp SDK" className="md-card overflow-hidden min-w-0">
        <div
          className="p-4 flex flex-wrap items-center justify-between gap-3"
          style={{
            backgroundColor: 'var(--md-surface-low)',
            borderBottom: '1px solid var(--md-outline-variant)',
          }}
        >
          <div className="flex items-center gap-2">
            <Code2 className="w-4 h-4 shrink-0" style={{ color: 'var(--md-primary)' }} aria-hidden="true" />
            <h2 className="text-sm font-semibold">Code mẫu kết nối theo ngôn ngữ</h2>
          </div>

          <div role="tablist" aria-label="Chọn ngôn ngữ SDK" className="flex flex-wrap gap-1.5">
            {SDK_TABS.map((tab) => {
              const selected = tab.id === activeTab;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setActiveTab(tab.id)}
                  className={`min-h-9 px-3.5 py-1.5 rounded-full text-xs font-medium transition-colors ${
                    selected ? 'md-btn-primary' : 'md-btn-outlined'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </div>

        <div role="tabpanel" className="p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {currentTabSpec.installCmd ? (
              <div className="text-xs flex items-center gap-2 min-w-0">
                <span style={{ color: 'var(--md-on-surface-variant)' }}>Cài đặt:</span>
                <code
                  className="font-mono-tech px-2.5 py-1 rounded-lg text-[11px] truncate"
                  style={{ backgroundColor: 'var(--md-surface-low)' }}
                >
                  {currentTabSpec.installCmd}
                </code>
              </div>
            ) : (
              <span className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
                Sử dụng công cụ dòng lệnh AWS CLI v2
              </span>
            )}

            <CopyCodeBlockButton value={currentCode} ariaLabel="Sao chép mã nguồn SDK" />
          </div>

          <pre
            className="p-4 rounded-2xl text-xs font-mono-tech overflow-x-auto leading-relaxed"
            style={{
              backgroundColor: 'var(--md-surface-low)',
              border: '1px solid var(--md-outline-variant)',
            }}
          >
            <code>{currentCode}</code>
          </pre>
        </div>
      </section>

      {/* Common Gotchas / Best Practices */}
      <section aria-label="Lưu ý quan trọng khi kết nối" className="md-card p-5 space-y-3.5">
        <div className="flex items-center gap-2">
          <ShieldCheck
            className="w-4 h-4 shrink-0"
            style={{ color: 'var(--md-success)' }}
            aria-hidden="true"
          />
          <h2 className="text-sm font-semibold">Lưu ý quan trọng để tránh lỗi kết nối</h2>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
          <div
            className="p-3.5 rounded-2xl space-y-1"
            style={{ backgroundColor: 'var(--md-surface-low)' }}
          >
            <div className="font-semibold flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--md-primary)' }} aria-hidden="true" />
              <span>Chạy nhiều ứng dụng Docker trên cùng máy Local</span>
            </div>
            <p style={{ color: 'var(--md-on-surface-variant)' }}>
              Nếu project kia chạy trong Docker container trên máy Local, đừng dùng{' '}
              <code className="font-mono-tech">localhost:9000</code> mà hãy đổi thành{' '}
              <code className="font-mono-tech">http://host.docker.internal:9000</code>. Khi lên VPS
              có tên miền thì dùng chung <code className="font-mono-tech">https://s3.&lt;domain&gt;</code>.
            </p>
          </div>

          <div
            className="p-3.5 rounded-2xl space-y-1"
            style={{ backgroundColor: 'var(--md-surface-low)' }}
          >
            <div className="font-semibold flex items-center gap-1.5">
              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--md-primary)' }} aria-hidden="true" />
              <span>Khi nào dùng Public Read vs Private Bucket?</span>
            </div>
            <p style={{ color: 'var(--md-on-surface-variant)' }}>
              Ảnh sản phẩm, banner, avatar nên để <strong>Public Read</strong> để trình duyệt tải
              trực tiếp cực nhanh. Hồ sơ nội bộ, hóa đơn, backup nên để <strong>Private</strong> và
              cấp link tạm thời qua <code className="font-mono-tech">getSignedUrl</code>.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
