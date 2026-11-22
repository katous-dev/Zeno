'use client';

import { Check, Copy } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

export interface CopyFieldProps {
  value: string;
  label?: string;
  truncate?: boolean;
  className?: string;
}

function fallbackCopyToClipboard(text: string): boolean {
  if (typeof document === 'undefined') {
    return false;
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  document.body.removeChild(textarea);
  return copied;
}

export function CopyField({
  value,
  label,
  truncate = true,
  className = '',
}: CopyFieldProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    let ok = false;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value);
        ok = true;
      } catch {
        ok = fallbackCopyToClipboard(value);
      }
    } else {
      ok = fallbackCopyToClipboard(value);
    }

    if (ok) {
      setCopied(true);
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        setCopied(false);
      }, 2000);
    }
  }, [value]);

  const targetName = label ?? value;

  return (
    <div
      className={`inline-flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl max-w-full ${className}`.trim()}
      style={{
        backgroundColor: 'var(--md-surface-low)',
        border: '1px solid var(--md-outline-variant)',
      }}
    >
      <code
        className={`text-xs font-mono-tech ${truncate ? 'truncate' : 'break-all'}`}
        title={value}
      >
        {value}
      </code>
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={copied ? `Copied ${targetName}` : `Copy ${targetName}`}
        className="min-h-8 min-w-8 p-1.5 rounded-full inline-flex items-center justify-center shrink-0 transition-colors hover:bg-[var(--md-surface-container)]"
        style={{ color: copied ? 'var(--md-success)' : 'var(--md-on-surface-variant)' }}
      >
        {copied ? (
          <Check className="w-3.5 h-3.5" aria-hidden="true" />
        ) : (
          <Copy className="w-3.5 h-3.5" aria-hidden="true" />
        )}
      </button>
      <span className="sr-only" aria-live="polite">
        {copied ? `Copied ${targetName} to clipboard` : ''}
      </span>
    </div>
  );
}
