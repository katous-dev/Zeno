'use client';

import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { CopyField } from '@/components/copy-field';
import { M3Dialog } from '@/features/buckets/m3-dialog';

export interface OneTimeSecretModalProps {
  open: boolean;
  accessKeyId: string | null;
  secretAccessKey: string | null;
  keyName?: string;
  onClose: () => void;
}

export function OneTimeSecretModal({
  open,
  accessKeyId,
  secretAccessKey,
  keyName,
  onClose,
}: OneTimeSecretModalProps) {
  const [activeSecret, setActiveSecret] = useState<string | null>(() =>
    open ? secretAccessKey : null,
  );
  const prevPropsRef = useRef<{ open: boolean; secretAccessKey: string | null }>({
    open,
    secretAccessKey,
  });

  useEffect(() => {
    const prev = prevPropsRef.current;
    if (!open || secretAccessKey === null) {
      setActiveSecret(null);
    } else if (!prev.open || prev.secretAccessKey !== secretAccessKey) {
      setActiveSecret(secretAccessKey);
    }
    prevPropsRef.current = { open, secretAccessKey };
  }, [open, secretAccessKey]);

  const handleDismiss = useCallback(() => {
    setActiveSecret(null);
    onClose();
  }, [onClose]);

  if (!open || !accessKeyId || !activeSecret) {
    return null;
  }

  return (
    <M3Dialog
      open={true}
      onClose={handleDismiss}
      title="Lưu lại Secret Key ngay bây giờ"
      subtitle={keyName ? `Khóa mới: ${keyName}` : 'Thông tin xác thực S3 Service Account'}
      footer={
        <button
          type="button"
          onClick={handleDismiss}
          className="md-btn-primary min-h-11 px-4 py-2 text-xs inline-flex items-center gap-1.5"
        >
          <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
          <span>Tôi đã lưu an toàn</span>
        </button>
      }
    >
      <div
        role="alert"
        className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-warning"
      >
        <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
        <span>
          Secret Key chỉ hiển thị <strong>1 lần duy nhất</strong> và không lưu lại trong cơ sở dữ
          liệu. Nếu làm mất, bạn sẽ cần thu hồi khóa này và tạo khóa mới.
        </span>
      </div>

      <div className="space-y-3">
        <div className="space-y-1">
          <div
            className="text-[10px] uppercase tracking-wider font-medium"
            style={{ color: 'var(--md-on-surface-variant)' }}
          >
            Access Key ID
          </div>
          <CopyField value={accessKeyId} label="Access Key ID" truncate={false} className="w-full" />
        </div>

        <div className="space-y-1">
          <div
            className="text-[10px] uppercase tracking-wider font-medium"
            style={{ color: 'var(--md-on-surface-variant)' }}
          >
            Secret Access Key
          </div>
          <CopyField
            value={activeSecret}
            label="Secret Access Key"
            truncate={false}
            className="w-full"
          />
        </div>
      </div>
    </M3Dialog>
  );
}
