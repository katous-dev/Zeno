'use client';

import type { StorageOverviewDto } from '@rustfs-cloud/shared';
import { useQuery } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { AppShell } from '@/components/app-shell';
import { UploadQueueWidget } from '@/features/objects/upload-queue-widget';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { PortalSlotProvider } from '@/lib/portal-slot-context';

export default function AdminLayout({ children }: { children: ReactNode }) {
  const { user, isAuthenticated } = useAuth();
  const [sideSheet, setSideSheet] = useState<ReactNode>(null);
  const isSuperAdmin = isAuthenticated && user?.role === 'super_admin';

  const overviewQuery = useQuery({
    queryKey: ['/api/buckets/overview'],
    queryFn: () => apiFetch<StorageOverviewDto>('/api/buckets/overview'),
    enabled: isSuperAdmin,
  });

  const overview = overviewQuery.data;

  return (
    <PortalSlotProvider setSideSheet={setSideSheet}>
      <AppShell
        requireAuth={true}
        requireAdmin={true}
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
