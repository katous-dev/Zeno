'use client';

import { useParams } from 'next/navigation';
import { Suspense } from 'react';
import { SkeletonRow } from '@/components/skeleton-row';
import { BucketBrowserScreen } from '@/features/objects/object-table';

function BucketBrowserRouteContent() {
  const params = useParams<{ bucketName?: string | string[] }>();
  const rawName = Array.isArray(params?.bucketName)
    ? params.bucketName[0]
    : params?.bucketName;
  const bucketName = rawName ? decodeURIComponent(rawName) : '';

  return <BucketBrowserScreen bucketName={bucketName} />;
}

export default function BucketBrowserPage() {
  return (
    <Suspense
      fallback={
        <div className="md-card overflow-hidden">
          <SkeletonRow count={5} columns={5} />
        </div>
      }
    >
      <BucketBrowserRouteContent />
    </Suspense>
  );
}
