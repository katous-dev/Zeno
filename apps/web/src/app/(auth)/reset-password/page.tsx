'use client';

import { resetPasswordSchema } from '@rustfs-cloud/shared';
import { AlertCircle, CheckCircle2, Eye, EyeOff, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, Suspense, useState } from 'react';
import { ApiClientError, apiFetch } from '@/lib/api-client';

interface FieldErrors {
  token?: string;
  newPassword?: string;
  confirmPassword?: string;
}

function ResetPasswordContent() {
  const searchParams = useSearchParams();
  const queryToken = searchParams.get('token') ?? '';

  const [manualToken, setManualToken] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const effectiveToken = queryToken || manualToken;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});
    setFormError(null);

    const parsed = resetPasswordSchema.safeParse({
      token: effectiveToken,
      newPassword,
    });

    const nextErrors: FieldErrors = {};
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const field = issue.path[0];
        if (field === 'token' && !nextErrors.token) {
          nextErrors.token = 'Reset token is required';
        } else if (field === 'newPassword' && !nextErrors.newPassword) {
          nextErrors.newPassword = issue.message;
        }
      }
    }
    if (newPassword !== confirmPassword) {
      nextErrors.confirmPassword = 'Passwords do not match';
    }

    if (Object.keys(nextErrors).length > 0 || !parsed.success) {
      setFieldErrors(nextErrors);
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiFetch<{ message: string }>('/api/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      });
      setSuccessMessage(res.message);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setFormError(err.message);
      } else {
        setFormError('Unable to reset password. Please request a new reset link.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (successMessage) {
    return (
      <div className="space-y-5">
        <div className="p-4 rounded-2xl flex items-start gap-3 chip-success">
          <CheckCircle2 className="w-5 h-5 mt-0.5 shrink-0" aria-hidden="true" />
          <div className="space-y-1 text-xs">
            <h1 className="text-sm font-semibold">Password updated</h1>
            <p>{successMessage}</p>
          </div>
        </div>

        <Link
          href="/login"
          className="md-btn-primary w-full min-h-11 px-4 py-2.5 text-sm inline-flex items-center justify-center"
        >
          Sign in with new password
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1.5">
        <h1 className="text-xl font-semibold tracking-tight">Choose a new password</h1>
        <p className="text-sm" style={{ color: 'var(--md-on-surface-variant)' }}>
          All active sessions will be signed out once your password is updated.
        </p>
      </div>

      {formError && (
        <div
          role="alert"
          className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error"
        >
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-medium">{formError}</p>
            <Link href="/forgot-password" className="underline font-semibold inline-block">
              Request a fresh reset link
            </Link>
          </div>
        </div>
      )}

      <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
        {!queryToken && (
          <div className="space-y-1.5">
            <label htmlFor="reset-token" className="block text-xs font-medium">
              Reset token
            </label>
            <input
              id="reset-token"
              name="token"
              type="text"
              autoComplete="off"
              value={manualToken}
              onChange={(e) => setManualToken(e.target.value)}
              aria-invalid={Boolean(fieldErrors.token)}
              aria-describedby={fieldErrors.token ? 'reset-token-error' : undefined}
              placeholder="Paste token from reset email"
              className="md-input w-full min-h-11 px-3.5 py-2.5 text-sm font-mono-tech"
            />
            {fieldErrors.token && (
              <p
                id="reset-token-error"
                role="alert"
                className="text-xs"
                style={{ color: 'var(--md-error)' }}
              >
                {fieldErrors.token}
              </p>
            )}
          </div>
        )}

        <div className="space-y-1.5">
          <label htmlFor="reset-new-password" className="block text-xs font-medium">
            New password
          </label>
          <div className="relative">
            <input
              id="reset-new-password"
              name="newPassword"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              aria-invalid={Boolean(fieldErrors.newPassword)}
              aria-describedby={fieldErrors.newPassword ? 'reset-new-password-error' : undefined}
              placeholder="Minimum 8 characters"
              className="md-input w-full min-h-11 pl-3.5 pr-12 py-2.5 text-sm"
            />
            <button
              type="button"
              onClick={() => setShowPassword((prev) => !prev)}
              aria-label={showPassword ? 'Hide password' : 'Show password'}
              className="min-h-11 min-w-11 absolute right-0 top-1/2 -translate-y-1/2 inline-flex items-center justify-center rounded-full"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              {showPassword ? (
                <EyeOff className="w-4 h-4" aria-hidden="true" />
              ) : (
                <Eye className="w-4 h-4" aria-hidden="true" />
              )}
            </button>
          </div>
          {fieldErrors.newPassword && (
            <p
              id="reset-new-password-error"
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {fieldErrors.newPassword}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <label htmlFor="reset-confirm-password" className="block text-xs font-medium">
            Confirm new password
          </label>
          <input
            id="reset-confirm-password"
            name="confirmPassword"
            type={showPassword ? 'text' : 'password'}
            autoComplete="new-password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            aria-invalid={Boolean(fieldErrors.confirmPassword)}
            aria-describedby={
              fieldErrors.confirmPassword ? 'reset-confirm-password-error' : undefined
            }
            placeholder="Re-enter new password"
            className="md-input w-full min-h-11 px-3.5 py-2.5 text-sm"
          />
          {fieldErrors.confirmPassword && (
            <p
              id="reset-confirm-password-error"
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {fieldErrors.confirmPassword}
            </p>
          )}
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="md-btn-primary w-full min-h-11 px-4 py-2.5 text-sm inline-flex items-center justify-center gap-2"
        >
          {submitting && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
          <span>{submitting ? 'Updating password...' : 'Update password'}</span>
        </button>
      </form>

      <div
        className="pt-4 text-center text-xs"
        style={{
          borderTop: '1px solid var(--md-outline-variant)',
          color: 'var(--md-on-surface-variant)',
        }}
      >
        <Link href="/login" className="font-semibold hover:underline" style={{ color: 'var(--md-primary)' }}>
          Back to sign in
        </Link>
      </div>
    </div>
  );
}

export default function ResetPasswordPage() {
  return (
    <Suspense
      fallback={
        <div className="py-6 text-center text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
          Loading reset form...
        </div>
      }
    >
      <ResetPasswordContent />
    </Suspense>
  );
}
