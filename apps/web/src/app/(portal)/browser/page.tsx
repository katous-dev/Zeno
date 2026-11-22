'use client';

import type { BucketDto, PaginatedResponse } from '@rustfs-cloud/shared';
import { useQuery } from '@tanstack/react-query';
import { FolderOpen, Plus } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { SkeletonRow } from '@/components/skeleton-row';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';

export default function ObjectBrowserEntryPage() {
  const router = useRouter();
  const { isAuthenticated, isLoading: authLoading } = useAuth();

  const bucketsQuery = useQuery({
    queryKey: ['/api/buckets'],
    queryFn: () => apiFetch<PaginatedResponse<BucketDto>>('/api/buckets'),
    enabled: isAuthenticated,
  });

  const firstBucket = bucketsQuery.data?.data[0] ?? null;

  useEffect(() => {
    if (firstBucket) {
      router.replace(`/buckets/${firstBucket.rustfsBucketName}`);
    }
  }, [firstBucket, router]);

  if (authLoading || bucketsQuery.isLoading || firstBucket) {
    return (
      <div className="max-w-6xl mx-auto md-card overflow-hidden">
        <SkeletonRow count={5} columns={5} />
      </div>
    );
  }

  return (
    <div className="max-w-xl mx-auto md-card p-8 text-center space-y-4">
      <div
        className="w-12 h-12 rounded-2xl mx-auto flex items-center justify-center"
        style={{
          backgroundColor: 'var(--md-primary-container)',
          color: 'var(--md-on-primary-container)',
        }}
      >
        <FolderOpen className="w-6 h-6" aria-hidden="true" />
      </div>
      <div className="space-y-1">
        <h1 className="text-base font-semibold">Chưa có Bucket để duyệt đối tượng</h1>
        <p className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
          Hãy tạo một Bucket trước để tải tệp lên và sử dụng Object Browser.
        </p>
      </div>
      <div>
        <Link
          href="/buckets"
          className="md-btn-primary min-h-10 px-4 py-2 text-xs inline-flex items-center gap-1.5"
        >
          <Plus className="w-4 h-4" aria-hidden="true" />
          <span>Đi tới Quản lý Buckets</span>
        </Link>
      </div>
    </div>
  );
}
