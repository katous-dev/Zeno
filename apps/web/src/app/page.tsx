'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';
import { useAuth } from '@/lib/auth-context';

export default function HomePage() {
  const router = useRouter();
  const { isAuthenticated, isLoading } = useAuth();

  useEffect(() => {
    if (!isLoading) {
      router.replace(isAuthenticated ? '/overview' : '/login');
    }
  }, [isAuthenticated, isLoading, router]);

  return (
    <div
      className="min-h-dvh flex items-center justify-center p-6"
      style={{ backgroundColor: 'var(--md-surface)' }}
    >
      <output className="text-sm" style={{ color: 'var(--md-on-surface-variant)' }}>
        Loading workspace...
      </output>
    </div>
  );
}
