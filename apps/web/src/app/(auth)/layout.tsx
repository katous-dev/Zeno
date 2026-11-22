'use client';

import { Boxes, Moon, Sun } from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { useUi } from '@/lib/ui-context';

export default function AuthLayout({ children }: { children: ReactNode }) {
  const { theme, toggleTheme } = useUi();

  return (
    <div
      className="min-h-dvh w-full overflow-x-hidden flex flex-col justify-between p-4 sm:p-6"
      style={{ backgroundColor: 'var(--md-surface)' }}
    >
      <header className="w-full max-w-5xl mx-auto flex items-center justify-between gap-3">
        <Link href="/login" className="inline-flex items-center gap-2.5 rounded-xl p-1">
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
            <div className="text-sm font-semibold tracking-tight leading-tight">RustFS Cloud</div>
            <div
              className="text-[11px] font-mono-tech"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              S3 Control Plane
            </div>
          </div>
        </Link>

        <button
          type="button"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          className="min-h-11 min-w-11 p-2.5 rounded-full inline-flex items-center justify-center transition-colors hover:bg-[var(--md-surface-container)]"
          style={{
            backgroundColor: 'var(--md-surface-low)',
            color: 'var(--md-on-surface)',
          }}
        >
          {theme === 'dark' ? (
            <Sun className="w-4 h-4" aria-hidden="true" />
          ) : (
            <Moon className="w-4 h-4" aria-hidden="true" />
          )}
        </button>
      </header>

      <main className="w-full max-w-md mx-auto my-8">
        <div className="md-card p-6 sm:p-8">{children}</div>
      </main>

      <footer
        className="w-full max-w-5xl mx-auto text-center text-xs py-2"
        style={{ color: 'var(--md-on-surface-variant)' }}
      >
        RustFS Multi-Tenant S3 Storage Portal
      </footer>
    </div>
  );
}
