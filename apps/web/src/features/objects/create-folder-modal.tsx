'use client';

import { folderPrefixSchema } from '@rustfs-cloud/shared';
import { type FormEvent, useEffect, useId, useMemo, useState } from 'react';
import { M3Dialog } from '@/features/buckets/m3-dialog';

export interface CreateFolderModalProps {
  open: boolean;
  onClose: () => void;
  currentPrefix: string;
  onSubmitPrefix: (normalizedFullPrefix: string) => void;
}

export function CreateFolderModal({
  open,
  onClose,
  currentPrefix,
  onSubmitPrefix,
}: CreateFolderModalProps) {
  const inputId = useId();
  const errorId = useId();
  const [folderName, setFolderName] = useState('');

  useEffect(() => {
    if (open) {
      setFolderName('');
    }
  }, [open]);

  const rawCombined = useMemo(() => {
    const trimmed = folderName.trim().replace(/^\/+|\/+$/g, '');
    if (!trimmed) {
      return '';
    }
    return `${currentPrefix}${trimmed}/`;
  }, [currentPrefix, folderName]);

  const validation = useMemo(() => {
    if (!folderName.trim()) {
      return { valid: false, normalized: '', errorMessage: null as string | null };
    }
    const parsed = folderPrefixSchema.safeParse(rawCombined);
    if (!parsed.success) {
      return {
        valid: false,
        normalized: rawCombined,
        errorMessage: parsed.error.issues[0]?.message ?? 'Tên thư mục không hợp lệ',
      };
    }
    return {
      valid: true,
      normalized: parsed.data,
      errorMessage: null as string | null,
    };
  }, [folderName, rawCombined]);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!validation.valid) {
      return;
    }
    onSubmitPrefix(validation.normalized);
    onClose();
  }

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      title="Tạo thư mục ảo mới"
      subtitle="Ghi một marker object 0-byte kết thúc bằng dấu / trên S3"
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="md-btn-outlined min-h-10 px-4 py-2 text-xs"
          >
            Hủy
          </button>
          <button
            type="submit"
            form="create-folder-form"
            disabled={!validation.valid}
            className="md-btn-primary min-h-10 px-4 py-2 text-xs"
          >
            Tạo thư mục
          </button>
        </>
      }
    >
      <form id="create-folder-form" onSubmit={handleSubmit} className="space-y-3" noValidate>
        <div className="space-y-1.5">
          <label htmlFor={inputId} className="block text-xs font-medium">
            Tên thư mục
          </label>
          <input
            id={inputId}
            type="text"
            value={folderName}
            onChange={(e) => setFolderName(e.target.value)}
            placeholder="vd: banners hoặc 2026/q4"
            aria-invalid={Boolean(validation.errorMessage)}
            aria-describedby={validation.errorMessage ? errorId : undefined}
            className="md-input w-full min-h-11 px-3.5 py-2 text-sm font-mono-tech"
          />
          {validation.errorMessage && (
            <p
              id={errorId}
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {validation.errorMessage}
            </p>
          )}
        </div>

        <div
          className="p-3 rounded-2xl text-xs space-y-1"
          style={{ backgroundColor: 'var(--md-surface-low)' }}
        >
          <div style={{ color: 'var(--md-on-surface-variant)' }}>S3 Prefix sẽ tạo:</div>
          <div className="font-mono-tech break-all" style={{ color: 'var(--md-primary)' }}>
            {validation.normalized || `${currentPrefix || ''}<folder>/`}
          </div>
        </div>
      </form>
    </M3Dialog>
  );
}
