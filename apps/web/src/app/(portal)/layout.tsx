'use client';

import type { StorageOverviewDto } from '@rustfs-cloud/shared';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { AppShell } from '@/components/app-shell';
import { UploadQueueWidget } from '@/features/objects/upload-queue-widget';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { PortalSlotProvider } from '@/lib/portal-slot-context';

export default function PortalLayout({ children }: { children: ReactNode }) {
  const { isAuthenticated } = useAuth();
  const [sideSheet, setSideSheet] = useState<ReactNode>(null);

  const overviewQuery = useQuery({
    queryKey: ['/api/buckets/overview'],
    queryFn: () => apiFetch<StorageOverviewDto>('/api/buckets/overview'),
    enabled: isAuthenticated,
  });

  const overview = overviewQuery.data;

  return (
    <PortalSlotProvider setSideSheet={setSideSheet}>
      <AppShell
        requireAuth={true}
        sideSheet={sideSheet}
        quotaUsedBytes={overview?.totalUsedBytes}
        quotaLimitBytes={overview?.effectiveStorageLimitBytes}
        planName={overview ? `${overview.planName} Plan` : undefined}
        bucketCount={overview?.activeBucketCount}
      >
        {children}
      </AppShell>
      <UploadQueueWidget />
    </PortalSlotProvider>
  );
}
