export type QuotaUnit = 'GB' | 'MB';

export const BYTES_PER_MIB = 1024 * 1024;
export const BYTES_PER_GIB = 1024 * BYTES_PER_MIB;

export function unitMultiplier(unit: QuotaUnit): number {
  return unit === 'GB' ? BYTES_PER_GIB : BYTES_PER_MIB;
}

export function parseQuotaBytes(rawAmount: string, unit: QuotaUnit): number | null {
  const trimmed = rawAmount.trim();
  if (!trimmed) {
    return null;
  }
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric) || numeric <= 0) {
    return null;
  }
  const bytes = Math.round(numeric * unitMultiplier(unit));
  return bytes >= 1 ? bytes : null;
}

export function toQuotaInputState(bytes: number): { amount: string; unit: QuotaUnit } {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return { amount: '1', unit: 'GB' };
  }
  if (bytes >= BYTES_PER_GIB) {
    const gb = bytes / BYTES_PER_GIB;
    const formatted = Number.isInteger(gb) ? String(gb) : String(Number(gb.toFixed(2)));
    return { amount: formatted, unit: 'GB' };
  }
  const mb = Math.max(1, Math.round(bytes / BYTES_PER_MIB));
  return { amount: String(mb), unit: 'MB' };
}
