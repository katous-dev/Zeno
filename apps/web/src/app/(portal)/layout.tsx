'use client';

import type { StorageOverviewDto } from '@rustfs-cloud/shared';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { AppShell } from '@/components/app-shell';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';

export default function PortalLayout({ children }: { children: ReactNode }) {
  const { isAuthenticated } = useAuth();

  const overviewQuery = useQuery({
    queryKey: ['/api/buckets/overview'],
    queryFn: () => apiFetch<StorageOverviewDto>('/api/buckets/overview'),
    enabled: isAuthenticated,
  });

  const overview = overviewQuery.data;

  return (
    <AppShell
      requireAuth={true}
      quotaUsedBytes={overview?.totalUsedBytes}
      quotaLimitBytes={overview?.effectiveStorageLimitBytes}
      planName={overview ? `${overview.planName} Plan` : undefined}
      bucketCount={overview?.activeBucketCount}
    >
      {children}
    </AppShell>
  );
}
