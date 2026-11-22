'use client';

import { X } from 'lucide-react';
import { type ReactNode, useEffect, useId } from 'react';

export interface M3DialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
  busy?: boolean;
}

export function M3Dialog({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  busy = false,
}: M3DialogProps) {
  const titleId = useId();
  const subtitleId = useId();

  useEffect(() => {
    if (!open) {
      return;
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && !busy) {
        event.stopPropagation();
        onClose();
      }
    }

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, busy, onClose]);

  if (!open) {
    return null;
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 overflow-y-auto">
      <button
        type="button"
        tabIndex={-1}
        aria-label="Đóng nền hộp thoại"
        disabled={busy}
        onClick={() => {
          if (!busy) {
            onClose();
          }
        }}
        className="fixed inset-0 border-0 p-0 cursor-default"
        style={{ background: 'var(--md-scrim)' }}
      />

      <dialog
        open
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={subtitle ? subtitleId : undefined}
        className="relative z-10 w-full max-w-md rounded-3xl p-5 sm:p-6 space-y-4 m-auto"
        style={{
          backgroundColor: 'var(--md-card)',
          color: 'var(--md-on-surface)',
          border: '1px solid var(--md-outline-variant)',
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h2 id={titleId} className="text-base font-semibold tracking-tight">
              {title}
            </h2>
            {subtitle && (
              <p
                id={subtitleId}
                className="text-xs"
                style={{ color: 'var(--md-on-surface-variant)' }}
              >
                {subtitle}
              </p>
            )}
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="Đóng hộp thoại"
            className="min-h-11 min-w-11 -m-1.5 p-2.5 rounded-full inline-flex items-center justify-center shrink-0 transition-opacity hover:opacity-80 disabled:opacity-50"
            style={{ backgroundColor: 'var(--md-surface-low)' }}
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="space-y-4 text-sm">{children}</div>

        {footer && <div className="pt-2 flex flex-wrap justify-end gap-2">{footer}</div>}
      </dialog>
    </div>
  );
}
