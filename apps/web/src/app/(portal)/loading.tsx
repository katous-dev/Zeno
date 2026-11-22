import { SkeletonRow } from '@/components/skeleton-row';

export default function PortalRouteLoading() {
  return (
    <div className="space-y-5 max-w-6xl mx-auto min-w-0" aria-busy="true">
      <div
        className="h-7 w-48 rounded-full animate-pulse"
        style={{ backgroundColor: 'var(--md-surface-container)' }}
      />
      <div className="md-card overflow-hidden">
        <SkeletonRow count={5} columns={5} />
      </div>
    </div>
  );
}
