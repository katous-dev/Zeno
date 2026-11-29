'use client';

import type {
  AccessKeyDto,
  AdminSystemStatsDto,
  AuditLogDto,
  BucketDto,
  MediaApiKeyDto,
  PaginatedResponse,
  PlanDto,
  StorageOverviewDto,
  TenantSummaryDto,
} from '@rustfs-cloud/shared';
import { useQueryClient } from '@tanstack/react-query';
import {
  BookOpen,
  Boxes,
  Clapperboard,
  Database,
  FolderOpen,
  KeyRound,
  LayoutDashboard,
  ScrollText,
  Server,
  Users,
  X,
} from 'lucide-react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';
import { listMediaKeys } from '@/lib/media-api';
import { QuotaBar } from './quota-bar';
import { SkeletonRow } from './skeleton-row';
import { TopBar } from './top-bar';

export function isAdminPathname(pathname: string | null): boolean {
  if (!pathname) {
    return false;
  }
  return (
    pathname === '/system' ||
    pathname.startsWith('/system/') ||
    pathname === '/tenants' ||
    pathname.startsWith('/tenants/') ||
    pathname === '/audit-logs' ||
    pathname.startsWith('/audit-logs/')
  );
}

export interface AppShellProps {
  children: ReactNode;
  sideSheet?: ReactNode;
  quotaUsedBytes?: number;
  quotaLimitBytes?: number;
  planName?: string;
  bucketCount?: number;
  requireAuth?: boolean;
  requireAdmin?: boolean;
}

interface NavItem {
  href: string;
  label: string;
  icon: typeof LayoutDashboard;
  badge?: number;
}

export function AppShell({
  children,
  sideSheet,
  quotaUsedBytes,
  quotaLimitBytes,
  planName,
  bucketCount,
  requireAuth = true,
  requireAdmin = false,
}: AppShellProps) {
  const pathname = usePathname();
  const router = useRouter();
  const queryClient = useQueryClient();
  const { user, isLoading } = useAuth();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const effectiveRequireAdmin = requireAdmin || isAdminPathname(pathname);

  const prefetchForHref = useCallback(
    (href: string) => {
      router.prefetch?.(href);
      if (!user) {
        return;
      }

      if (href === '/overview' || href === '/buckets' || href === '/browser' || href === '/guide') {
        void queryClient.prefetchQuery({
          queryKey: ['/api/buckets'],
          queryFn: () => apiFetch<PaginatedResponse<BucketDto>>('/api/buckets'),
          staleTime: 30_000,
        });
        void queryClient.prefetchQuery({
          queryKey: ['/api/buckets/overview'],
          queryFn: () => apiFetch<StorageOverviewDto>('/api/buckets/overview'),
          staleTime: 30_000,
        });
        return;
      }

      if (href === '/access-keys') {
        void queryClient.prefetchQuery({
          queryKey: ['/api/access-keys'],
          queryFn: () => apiFetch<PaginatedResponse<AccessKeyDto>>('/api/access-keys'),
          staleTime: 30_000,
        });
        void queryClient.prefetchQuery({
          queryKey: ['/api/buckets'],
          queryFn: () => apiFetch<PaginatedResponse<BucketDto>>('/api/buckets'),
          staleTime: 30_000,
        });
        return;
      }

      if (href === '/media-keys') {
        void queryClient.prefetchQuery<MediaApiKeyDto[]>({
          queryKey: ['/api/media/keys'],
          queryFn: () => listMediaKeys(),
          staleTime: 30_000,
        });
        void queryClient.prefetchQuery({
          queryKey: ['/api/buckets'],
          queryFn: () => apiFetch<PaginatedResponse<BucketDto>>('/api/buckets'),
          staleTime: 30_000,
        });
        return;
      }

      if (user.role !== 'super_admin') {
        return;
      }

      if (href === '/system') {
        void queryClient.prefetchQuery({
          queryKey: ['/api/admin/system'],
          queryFn: () => apiFetch<AdminSystemStatsDto>('/api/admin/system'),
          staleTime: 15_000,
        });
        return;
      }

      if (href === '/tenants') {
        void queryClient.prefetchQuery({
          queryKey: ['/api/admin/plans'],
          queryFn: () => apiFetch<PlanDto[]>('/api/admin/plans'),
          staleTime: 30_000,
        });
        void queryClient.prefetchInfiniteQuery({
          queryKey: ['/api/admin/tenants', '', 10],
          initialPageParam: undefined as string | undefined,
          queryFn: () =>
            apiFetch<PaginatedResponse<TenantSummaryDto>>('/api/admin/tenants?limit=10'),
          getNextPageParam: (lastPage: PaginatedResponse<TenantSummaryDto>) =>
            lastPage.nextCursor ?? undefined,
          staleTime: 30_000,
        });
        return;
      }

      if (href === '/audit-logs') {
        void queryClient.prefetchInfiniteQuery({
          queryKey: ['/api/admin/audit-logs', '', 10],
          initialPageParam: undefined as string | undefined,
          queryFn: () =>
            apiFetch<PaginatedResponse<AuditLogDto>>('/api/admin/audit-logs?limit=10'),
          getNextPageParam: (lastPage: PaginatedResponse<AuditLogDto>) =>
            lastPage.nextCursor ?? undefined,
          staleTime: 15_000,
        });
      }
    },
    [router, queryClient, user],
  );

  useEffect(() => {
    if (isLoading || !requireAuth) {
      return;
    }
    if (!user) {
      router.replace('/login');
      return;
    }
    if (effectiveRequireAdmin && user.role !== 'super_admin') {
      router.replace('/overview');
    }
  }, [isLoading, requireAuth, effectiveRequireAdmin, user, router]);

  if (requireAuth && (isLoading || !user || (effectiveRequireAdmin && user.role !== 'super_admin'))) {
    return (
      <div
        className="min-h-dvh w-full flex flex-col p-6 gap-4"
        style={{ backgroundColor: 'var(--md-surface)' }}
      >
        <div className="md-card overflow-hidden">
          <SkeletonRow count={4} columns={4} />
        </div>
      </div>
    );
  }

  const userNavItems: NavItem[] = [
    { href: '/overview', label: 'Overview', icon: LayoutDashboard },
    { href: '/buckets', label: 'Buckets', icon: Database, badge: bucketCount },
    { href: '/browser', label: 'Object Browser', icon: FolderOpen },
    { href: '/access-keys', label: 'Access Keys', icon: KeyRound },
    { href: '/media-keys', label: 'Media Keys', icon: Clapperboard },
    { href: '/guide', label: 'Hướng dẫn kết nối', icon: BookOpen },
  ];

  const adminNavItems: NavItem[] = [
    { href: '/system', label: 'Cluster Overview', icon: Server },
    { href: '/tenants', label: 'Tenants', icon: Users },
    { href: '/audit-logs', label: 'Audit Logs', icon: ScrollText },
  ];

  function isActiveRoute(href: string): boolean {
    if (!pathname) {
      return false;
    }
    if (href === '/buckets') {
      return pathname === '/buckets';
    }
    if (href === '/browser') {
      return pathname === '/browser' || pathname.startsWith('/buckets/');
    }
    return pathname === href || pathname.startsWith(`${href}/`);
  }

  return (
    <div className="flex h-dvh w-full overflow-hidden">
      {mobileNavOpen && (
        <button
          type="button"
          tabIndex={-1}
          aria-label="Close navigation backdrop"
          onClick={() => setMobileNavOpen(false)}
          className="fixed inset-0 z-30 lg:hidden border-0 p-0 cursor-default"
          style={{ background: 'var(--md-scrim)' }}
        />
      )}

      <aside
        aria-label="Primary navigation"
        className={`fixed lg:static inset-y-0 left-0 z-40 w-64 h-dvh shrink-0 flex flex-col justify-between p-3 overflow-hidden transition-transform duration-200 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        }`}
        style={{
          backgroundColor: 'var(--md-surface-low)',
          borderRight: '1px solid var(--md-outline-variant)',
        }}
      >
        <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
          <div className="flex items-center justify-between px-3 py-2.5 mb-3 shrink-0">
            <Link
              href="/overview"
              onClick={() => setMobileNavOpen(false)}
              className="flex items-center gap-2.5 rounded-xl"
            >
              <div
                className="w-9 h-9 rounded-xl flex items-center justify-center shrink-0"
                style={{
                  backgroundColor: 'var(--md-primary)',
                  color: 'var(--md-on-primary)',
                }}
              >
                <Boxes className="w-5 h-5" aria-hidden="true" />
              </div>
              <div>
                <div className="text-sm font-semibold tracking-tight leading-tight">
                  Zeno
                </div>
                <div
                  className="text-[11px] font-mono-tech"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                >
                  S3 Cloud Storage
                </div>
              </div>
            </Link>

            <button
              type="button"
              onClick={() => setMobileNavOpen(false)}
              aria-label="Close navigation menu"
              className="lg:hidden min-h-11 min-w-11 p-2.5 rounded-full inline-flex items-center justify-center hover:opacity-80"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="flex-1 min-h-0 overflow-y-auto pr-0.5">
            <div
              className="px-3 mb-1.5 text-[11px] font-medium uppercase tracking-wider"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              User Portal
            </div>
            <nav aria-label="User portal" className="space-y-1 mb-5">
              {userNavItems.map((item) => {
                const Icon = item.icon;
                const active = isActiveRoute(item.href);
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onMouseEnter={() => prefetchForHref(item.href)}
                    onFocus={() => prefetchForHref(item.href)}
                    onClick={() => setMobileNavOpen(false)}
                    aria-current={active ? 'page' : undefined}
                    className={`md-nav-item w-full min-h-11 flex items-center gap-3 px-3.5 py-2.5 text-sm ${
                      active ? 'active' : ''
                    }`}
                  >
                    <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                    <span className="truncate">{item.label}</span>
                    {typeof item.badge === 'number' && (
                      <span className="ml-auto text-xs px-2 py-0.5 rounded-full font-mono-tech tabular-nums chip-neutral">
                        {item.badge}
                      </span>
                    )}
                  </Link>
                );
              })}
            </nav>

            {user?.role === 'super_admin' && (
              <div>
                <div
                  className="px-3 mb-1.5 text-[11px] font-medium uppercase tracking-wider flex items-center justify-between"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                >
                  <span>Super Admin</span>
                  <span className="text-[10px] px-1.5 py-0.5 rounded-full chip-primary">Admin</span>
                </div>
                <nav aria-label="Super admin" className="space-y-1">
                  {adminNavItems.map((item) => {
                    const Icon = item.icon;
                    const active = isActiveRoute(item.href);
                    return (
                      <Link
                        key={item.href}
                        href={item.href}
                        onMouseEnter={() => prefetchForHref(item.href)}
                        onFocus={() => prefetchForHref(item.href)}
                        onClick={() => setMobileNavOpen(false)}
                        aria-current={active ? 'page' : undefined}
                        className={`md-nav-item w-full min-h-11 flex items-center gap-3 px-3.5 py-2.5 text-sm ${
                          active ? 'active' : ''
                        }`}
                      >
                        <Icon className="w-4 h-4 shrink-0" aria-hidden="true" />
                        <span className="truncate">{item.label}</span>
                      </Link>
                    );
                  })}
                </nav>
              </div>
            )}
          </div>
        </div>

        <div
          className="space-y-2.5 pt-3 shrink-0"
          style={{ borderTop: '1px solid var(--md-outline-variant)' }}
        >
          {typeof quotaLimitBytes === 'number' && quotaLimitBytes > 0 ? (
            <div className="p-3 rounded-2xl md-card">
              <QuotaBar
                usedBytes={quotaUsedBytes ?? 0}
                limitBytes={quotaLimitBytes}
                label={planName ?? 'Storage Plan'}
              />
            </div>
          ) : (
            user && (
              <div className="p-3 rounded-2xl md-card text-xs space-y-1">
                <div className="font-medium truncate">{user.email}</div>
                <div
                  className="font-mono-tech text-[11px]"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                >
                  Prefix: {user.bucketPrefix}
                </div>
              </div>
            )
          )}
        </div>
      </aside>

      <div className="flex-1 flex flex-col min-w-0 min-h-0 h-dvh overflow-hidden">
        <TopBar onOpenMobileNav={() => setMobileNavOpen(true)} />
        <div className="flex-1 flex min-w-0 min-h-0 overflow-hidden relative">
          <main id="main-content" className="flex-1 p-4 lg:p-6 min-w-0 min-h-0 overflow-y-auto">
            {children}
          </main>
          {sideSheet}
        </div>
      </div>
    </div>
  );
}
