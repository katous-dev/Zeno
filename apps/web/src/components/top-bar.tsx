'use client';

import { LogOut, Menu, Moon, Search, Sun, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { useAuth } from '@/lib/auth-context';
import { useUi } from '@/lib/ui-context';

export interface TopBarProps {
  onOpenMobileNav?: () => void;
  searchPlaceholder?: string;
}

function getInitials(fullName: string | undefined, email: string | undefined): string {
  const source = (fullName || email || 'U').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]?.[0] ?? ''}${parts[parts.length - 1]?.[0] ?? ''}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function TopBar({
  onOpenMobileNav,
  searchPlaceholder = 'Search buckets, objects, or access keys...',
}: TopBarProps) {
  const router = useRouter();
  const { user, logout } = useAuth();
  const { theme, toggleTheme, searchQuery, setSearchQuery } = useUi();
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  async function handleSignOut() {
    await logout();
    router.replace('/login');
  }

  return (
    <header
      className="sticky top-0 z-20 h-16 px-4 lg:px-6 flex items-center justify-between gap-3"
      style={{
        backgroundColor: 'var(--md-surface)',
        borderBottom: '1px solid var(--md-outline-variant)',
      }}
    >
      <div className="flex items-center gap-2 sm:gap-3 flex-1 max-w-xl min-w-0">
        {onOpenMobileNav && (
          <button
            type="button"
            onClick={onOpenMobileNav}
            aria-label="Open navigation menu"
            className="lg:hidden min-h-11 min-w-11 p-2.5 rounded-full inline-flex items-center justify-center shrink-0 transition-opacity hover:opacity-80"
            style={{ backgroundColor: 'var(--md-surface-low)' }}
          >
            <Menu className="w-5 h-5" aria-hidden="true" />
          </button>
        )}

        <div className="relative flex-1 min-w-0">
          <label htmlFor="global-search-input" className="sr-only">
            {searchPlaceholder}
          </label>
          <Search
            className="w-4 h-4 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: 'var(--md-on-surface-variant)' }}
            aria-hidden="true"
          />
          <input
            ref={searchInputRef}
            id="global-search-input"
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder={searchPlaceholder}
            className="w-full min-h-10 pl-10 pr-16 py-2 text-sm rounded-full transition-colors"
            style={{
              backgroundColor: 'var(--md-surface-low)',
              color: 'var(--md-on-surface)',
              border: '1px solid var(--md-outline-variant)',
            }}
          />
          {searchQuery ? (
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                searchInputRef.current?.focus();
              }}
              aria-label="Clear search query"
              className="absolute right-2 top-1/2 -translate-y-1/2 p-1.5 rounded-full hover:bg-[var(--md-surface-container)]"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          ) : (
            <kbd
              className="hidden sm:inline-flex items-center px-2 py-0.5 text-[11px] font-mono-tech rounded-full absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none"
              style={{
                backgroundColor: 'var(--md-surface-container)',
                color: 'var(--md-on-surface-variant)',
              }}
            >
              Ctrl K
            </kbd>
          )}
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={toggleTheme}
          aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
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

        {user && (
          <>
            <div
              className="hidden sm:flex items-center gap-2 pl-2 pr-3 py-1.5 rounded-full"
              style={{ backgroundColor: 'var(--md-surface-low)' }}
            >
              <div
                className="w-7 h-7 rounded-full flex items-center justify-center text-xs font-semibold shrink-0"
                style={{
                  backgroundColor: 'var(--md-primary-container)',
                  color: 'var(--md-on-primary-container)',
                }}
              >
                {getInitials(user.fullName, user.email)}
              </div>
              <div className="leading-tight max-w-[140px]">
                <div className="text-xs font-medium truncate">{user.fullName}</div>
                <div
                  className="text-[10px] font-mono-tech truncate"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                >
                  {user.bucketPrefix.replace(/-$/, '')}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => void handleSignOut()}
              aria-label="Sign out"
              title="Sign out"
              className="min-h-11 min-w-11 p-2.5 rounded-full inline-flex items-center justify-center transition-colors hover:bg-[var(--md-surface-container)]"
              style={{
                backgroundColor: 'var(--md-surface-low)',
                color: 'var(--md-on-surface)',
              }}
            >
              <LogOut className="w-4 h-4" aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </header>
  );
}
