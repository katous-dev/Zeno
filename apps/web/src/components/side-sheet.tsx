'use client';

import { PanelRight, X } from 'lucide-react';
import { type ReactNode, useEffect } from 'react';

export interface SideSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
}

export function SideSheet({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
}: SideSheetProps) {
  useEffect(() => {
    if (!open) {
      return;
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <>
      <button
        type="button"
        tabIndex={-1}
        aria-label="Close inspector backdrop"
        onClick={onClose}
        className="fixed inset-0 z-20 sm:hidden border-0 p-0 cursor-default"
        style={{ background: 'var(--md-scrim)' }}
      />
      <aside
        aria-label={title}
        className="w-full sm:w-80 lg:w-96 shrink-0 flex flex-col p-5 overflow-y-auto fixed sm:static inset-y-0 right-0 z-30"
        style={{
          backgroundColor: 'var(--md-card)',
          borderLeft: '1px solid var(--md-outline-variant)',
        }}
      >
        <div
          className="flex items-start justify-between gap-2 pb-3 mb-4"
          style={{ borderBottom: '1px solid var(--md-outline-variant)' }}
        >
          <div className="flex items-start gap-2 min-w-0">
            <PanelRight
              className="w-4 h-4 mt-0.5 shrink-0"
              style={{ color: 'var(--md-primary)' }}
              aria-hidden="true"
            />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold truncate" title={title}>
                {title}
              </h2>
              {subtitle && (
                <p
                  className="text-xs font-mono-tech truncate mt-0.5"
                  style={{ color: 'var(--md-on-surface-variant)' }}
                  title={subtitle}
                >
                  {subtitle}
                </p>
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close inspector panel"
            className="min-h-11 min-w-11 -m-1.5 p-2.5 rounded-full inline-flex items-center justify-center shrink-0 transition-opacity hover:opacity-80"
            style={{ backgroundColor: 'var(--md-surface-low)' }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-4 text-sm flex-1">{children}</div>

        {footer && (
          <div
            className="pt-4 mt-4"
            style={{ borderTop: '1px solid var(--md-outline-variant)' }}
          >
            {footer}
          </div>
        )}
      </aside>
    </>
  );
}
