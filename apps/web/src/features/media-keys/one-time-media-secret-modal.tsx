'use client';

import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { CopyField } from '@/components/copy-field';
import { M3Dialog } from '@/features/buckets/m3-dialog';

export interface MediaSecretRevealPayload {
  mode: 'create' | 'rotate';
  keyName: string;
  keyPrefix?: string | null;
  apiKey: string | null;
  webhookSecret: string | null;
}

export interface OneTimeMediaSecretModalProps {
  reveal: MediaSecretRevealPayload | null;
  onClose: () => void;
}

export function OneTimeMediaSecretModal({ reveal, onClose }: OneTimeMediaSecretModalProps) {
  const [activeSecrets, setActiveSecrets] = useState<{
    apiKey: string | null;
    webhookSecret: string | null;
  } | null>(() =>
    reveal ? { apiKey: reveal.apiKey, webhookSecret: reveal.webhookSecret } : null,
  );

  useEffect(() => {
    if (!reveal) {
      setActiveSecrets(null);
      return;
    }
    setActiveSecrets({
      apiKey: reveal.apiKey,
      webhookSecret: reveal.webhookSecret,
    });
  }, [reveal]);

  const handleDismiss = useCallback(() => {
    setActiveSecrets(null);
    onClose();
  }, [onClose]);

  if (!reveal || !activeSecrets || (!activeSecrets.apiKey && !activeSecrets.webhookSecret)) {
    return null;
  }

  const isCreate = reveal.mode === 'create';

  return (
    <M3Dialog
      open={true}
      onClose={handleDismiss}
      title={isCreate ? 'Lưu lại Media API Key & Webhook Secret' : 'Lưu lại Webhook Secret mới'}
      subtitle={
        reveal.keyPrefix
          ? `${reveal.keyName} (${reveal.keyPrefix})`
          : `Khóa: ${reveal.keyName}`
      }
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
          {isCreate
            ? 'API Key và Webhook Secret chỉ hiển thị 1 lần duy nhất ngay lúc tạo. Hệ thống không lưu bản rõ và không thể hiển thị lại sau khi đóng.'
            : 'Webhook Secret mới chỉ hiển thị 1 lần duy nhất. Hãy cập nhật chữ ký HMAC ở ứng dụng của bạn trước khi đóng hộp thoại.'}
        </span>
      </div>

      <div className="space-y-3">
        {activeSecrets.apiKey && (
          <div className="space-y-1">
            <div
              className="text-[10px] uppercase tracking-wider font-medium"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              Media API Key
            </div>
            <CopyField
              value={activeSecrets.apiKey}
              label="Media API Key"
              truncate={false}
              className="w-full"
            />
          </div>
        )}

        {activeSecrets.webhookSecret && (
          <div className="space-y-1">
            <div
              className="text-[10px] uppercase tracking-wider font-medium"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              Webhook Signing Secret (HMAC-SHA256)
            </div>
            <CopyField
              value={activeSecrets.webhookSecret}
              label="Webhook Secret"
              truncate={false}
              className="w-full"
            />
          </div>
        )}
      </div>
    </M3Dialog>
  );
}
