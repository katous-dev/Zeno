'use client';

import {
  type PlanDto,
  type TenantSummaryDto,
  updateTenantQuotaSchema,
} from '@rustfs-cloud/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, AlertTriangle, Loader2 } from 'lucide-react';
import { type FormEvent, useEffect, useState } from 'react';
import { M3Select } from '@/components/m3-select';
import { M3Dialog } from '@/features/buckets/m3-dialog';
import {
  type QuotaUnit,
  parseQuotaBytes,
  toQuotaInputState,
} from '@/features/buckets/quota-units';
import { ApiClientError, apiFetch } from '@/lib/api-client';
import { formatBytes } from '@/lib/formatters';

export interface TenantQuotaModalProps {
  open: boolean;
  onClose: () => void;
  tenant: TenantSummaryDto | null;
  plans: PlanDto[];
}

export function TenantQuotaModal({ open, onClose, tenant, plans }: TenantQuotaModalProps) {
  const queryClient = useQueryClient();

  const [selectedPlanId, setSelectedPlanId] = useState('');
  const [useCustomQuota, setUseCustomQuota] = useState(false);
  const [customAmount, setCustomAmount] = useState('10');
  const [customUnit, setCustomUnit] = useState<QuotaUnit>('GB');
  const [autoRebalance, setAutoRebalance] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    if (open && tenant) {
      setSelectedPlanId(tenant.planId);
      const hasCustom = tenant.customStorageBytes !== null;
      setUseCustomQuota(hasCustom);
      const initialQuota = toQuotaInputState(
        tenant.customStorageBytes ?? tenant.effectiveStorageLimitBytes,
      );
      setCustomAmount(initialQuota.amount);
      setCustomUnit(initialQuota.unit);
      setAutoRebalance(false);
      setServerError(null);
    }
  }, [open, tenant]);

  const updateMutation = useMutation({
    mutationFn: async (payload: {
      userId: string;
      planId: string;
      customStorageBytes: number | null;
      autoRebalance: boolean;
    }) => {
      const validated = updateTenantQuotaSchema.parse({
        planId: payload.planId,
        customStorageBytes: payload.customStorageBytes,
        autoRebalance: payload.autoRebalance,
      });
      return apiFetch<TenantSummaryDto>(`/api/admin/tenants/${payload.userId}/quota`, {
        method: 'PATCH',
        body: JSON.stringify(validated),
      });
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['/api/admin/tenants'] }),
        queryClient.invalidateQueries({ queryKey: ['/api/admin/system'] }),
        queryClient.invalidateQueries({ queryKey: ['/api/admin/audit-logs'] }),
        queryClient.invalidateQueries({ queryKey: ['/api/buckets/overview'] }),
        queryClient.invalidateQueries({ queryKey: ['/api/buckets'] }),
      ]);
      onClose();
    },
    onError: (err) => {
      if (err instanceof ApiClientError) {
        setServerError(err.message);
      } else {
        setServerError('Không thể cập nhật gói và hạn mức Tenant lúc này.');
      }
    },
  });

  if (!tenant) {
    return null;
  }

  const selectedPlan = plans.find((p) => p.id === selectedPlanId);
  const parsedCustomBytes = useCustomQuota ? parseQuotaBytes(customAmount, customUnit) : null;
  const customError =
    useCustomQuota && parsedCustomBytes === null
      ? 'Vui lòng nhập dung lượng tùy chỉnh lớn hơn 0.'
      : null;

  const previewEffectiveLimitBytes = useCustomQuota
    ? (parsedCustomBytes ?? 0)
    : (selectedPlan?.maxStorageBytes ?? tenant.effectiveStorageLimitBytes);

  const willExceedUsed =
    previewEffectiveLimitBytes > 0 && previewEffectiveLimitBytes < tenant.usedBytes;
  const willBeBelowAllocated =
    previewEffectiveLimitBytes >= tenant.usedBytes &&
    previewEffectiveLimitBytes < tenant.allocatedQuotaBytes;

  const canSubmit =
    Boolean(selectedPlanId) &&
    (!useCustomQuota || parsedCustomBytes !== null) &&
    !updateMutation.isPending;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!tenant || !canSubmit) {
      return;
    }
    setServerError(null);
    updateMutation.mutate({
      userId: tenant.id,
      planId: selectedPlanId,
      customStorageBytes: useCustomQuota ? parsedCustomBytes : null,
      autoRebalance,
    });
  }

  const hasCurrentPlanInList = plans.some((p) => p.id === tenant.planId);

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      busy={updateMutation.isPending}
      title={`Điều chỉnh Quota — ${tenant.fullName}`}
      subtitle={`${tenant.email} • IAM: ${tenant.rustfsIamUser}`}
    >
      {serverError && (
        <div role="alert" className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-error">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span>{serverError}</span>
        </div>
      )}

      <div
        className="p-3.5 rounded-2xl grid grid-cols-3 gap-2.5 text-xs tabular-nums"
        style={{ backgroundColor: 'var(--md-surface-low)' }}
      >
        <div>
          <div style={{ color: 'var(--md-on-surface-variant)' }}>Thực dùng</div>
          <div className="font-mono-tech font-semibold mt-0.5">
            {formatBytes(tenant.usedBytes)}
          </div>
        </div>
        <div>
          <div style={{ color: 'var(--md-on-surface-variant)' }}>Đã cấp bucket</div>
          <div className="font-mono-tech font-semibold mt-0.5">
            {formatBytes(tenant.allocatedQuotaBytes)}
          </div>
        </div>
        <div>
          <div style={{ color: 'var(--md-on-surface-variant)' }}>Trần hiệu lực</div>
          <div className="font-mono-tech font-semibold mt-0.5">
            {formatBytes(previewEffectiveLimitBytes)}
          </div>
        </div>
      </div>

      <form onSubmit={handleSubmit} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="tenant-plan-select" className="block text-xs font-medium">
            Gói dịch vụ (Subscription Plan)
          </label>
          <M3Select
            id="tenant-plan-select"
            name="planId"
            value={selectedPlanId}
            options={[
              ...(!hasCurrentPlanInList
                ? [{ value: tenant.planId, label: `${tenant.planName} (hiện tại)` }]
                : []),
              ...plans.map((plan) => ({
                value: plan.id,
                label: `${plan.name} — ${formatBytes(plan.maxStorageBytes)} (${plan.maxBuckets} buckets)`,
              })),
            ]}
            onValueChange={(next) => {
              setSelectedPlanId(next);
              if (serverError) {
                setServerError(null);
              }
            }}
            searchable={false}
            className="w-full"
          />
        </div>

        <div className="space-y-2.5">
          <div className="flex items-center gap-2.5">
            <input
              id="tenant-use-custom-quota"
              type="checkbox"
              checked={useCustomQuota}
              onChange={(e) => {
                setUseCustomQuota(e.target.checked);
                if (serverError) {
                  setServerError(null);
                }
              }}
              className="w-4 h-4 rounded accent-[var(--md-primary)]"
            />
            <label htmlFor="tenant-use-custom-quota" className="text-xs font-medium cursor-pointer">
              Ghi đè dung lượng tùy chỉnh (custom_storage_bytes)
            </label>
          </div>

          {useCustomQuota && (
            <div className="space-y-1.5 pl-6">
              <label htmlFor="tenant-custom-quota-amount" className="block text-xs font-medium">
                Dung lượng tùy chỉnh mới
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="tenant-custom-quota-amount"
                  name="customAmount"
                  type="number"
                  min="0.1"
                  step="any"
                  value={customAmount}
                  onChange={(e) => {
                    setCustomAmount(e.target.value);
                    if (serverError) {
                      setServerError(null);
                    }
                  }}
                  aria-invalid={Boolean(customError)}
                  aria-describedby={customError ? 'tenant-custom-quota-error' : undefined}
                  className="md-input flex-1 min-w-0 min-h-11 px-3.5 py-2 text-xs font-mono-tech tabular-nums"
                />
                <label htmlFor="tenant-custom-quota-unit" className="sr-only">
                  Đơn vị dung lượng tùy chỉnh
                </label>
                <M3Select<QuotaUnit>
                  id="tenant-custom-quota-unit"
                  ariaLabel="Đơn vị dung lượng tùy chỉnh"
                  value={customUnit}
                  options={[
                    { value: 'GB', label: 'GB' },
                    { value: 'MB', label: 'MB' },
                  ]}
                  onValueChange={setCustomUnit}
                  searchable={false}
                  mono={true}
                  className="w-24 shrink-0"
                />
              </div>
              {customError && (
                <p
                  id="tenant-custom-quota-error"
                  role="alert"
                  className="text-xs"
                  style={{ color: 'var(--md-error)' }}
                >
                  {customError}
                </p>
              )}
            </div>
          )}
        </div>

        <div
          className="p-3 rounded-2xl space-y-1.5"
          style={{ backgroundColor: 'var(--md-surface-low)' }}
        >
          <div className="flex items-center gap-2.5">
            <input
              id="tenant-auto-rebalance"
              type="checkbox"
              checked={autoRebalance}
              onChange={(e) => setAutoRebalance(e.target.checked)}
              className="w-4 h-4 rounded accent-[var(--md-primary)]"
            />
            <label htmlFor="tenant-auto-rebalance" className="text-xs font-medium cursor-pointer">
              Tự động cân bằng lại Hard Quota các bucket (Auto-rebalance)
            </label>
          </div>
          <p className="text-[11px] pl-6" style={{ color: 'var(--md-on-surface-variant)' }}>
            Khi trần mới thấp hơn tổng Hard Quota đã cấp cho các bucket, hệ thống sẽ tự thu hẹp
            Hard Quota từng bucket trên RustFS cho vừa với trần mới thay vì để Soft Downgrade.
          </p>
        </div>

        {willExceedUsed && (
          <div
            role="alert"
            className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-warning"
          >
            <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
            <span>
              Trần mới thấp hơn dung lượng thực dùng ({formatBytes(tenant.usedBytes)}). Hệ thống sẽ
              siết Hard Quota các bucket về đúng mức thực dùng và gắn cờ <strong>Over Quota</strong>.
            </span>
          </div>
        )}

        {!willExceedUsed && willBeBelowAllocated && !autoRebalance && (
          <output className="p-3 rounded-2xl text-xs flex items-start gap-2 chip-neutral">
            <span>
              Tổng Hard Quota các bucket ({formatBytes(tenant.allocatedQuotaBytes)}) đang cao hơn
              trần mới. Để nguyên không tích Auto-rebalance sẽ áp dụng <strong>Soft Downgrade</strong>.
            </span>
          </output>
        )}

        <div className="pt-1 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={updateMutation.isPending}
            className="md-btn-outlined min-h-11 px-4 py-2 text-xs"
          >
            Hủy
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="md-btn-primary min-h-11 px-4 py-2 text-xs inline-flex items-center justify-center gap-1.5"
          >
            {updateMutation.isPending && (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            )}
            <span>{updateMutation.isPending ? 'Đang lưu...' : 'Lưu thay đổi'}</span>
          </button>
        </div>
      </form>
    </M3Dialog>
  );
}
