'use client';

import { forgotPasswordSchema } from '@rustfs-cloud/shared';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { ApiClientError, apiFetch } from '@/lib/api-client';

export default function ForgotPasswordPage() {
  const [email, setEmail] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [sentMessage, setSentMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setEmailError(null);
    setFormError(null);

    const parsed = forgotPasswordSchema.safeParse({ email });
    if (!parsed.success) {
      setEmailError(parsed.error.issues[0]?.message ?? 'Enter a valid email address');
      return;
    }

    setSubmitting(true);
    try {
      const res = await apiFetch<{ message: string }>('/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      });
      setSentMessage(res.message);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setFormError(err.message);
      } else {
        setFormError('Unable to send password reset email. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1.5">
        <h1 className="text-xl font-semibold tracking-tight">Reset your password</h1>
        <p className="text-sm" style={{ color: 'var(--md-on-surface-variant)' }}>
          Enter your account email and we&apos;ll send a 15-minute password reset link.
        </p>
      </div>

      {sentMessage && (
        <div className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-success">
          <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span className="font-medium">{sentMessage}</span>
        </div>
      )}

      {formError && (
        <div
          role="alert"
          className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error"
        >
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span className="font-medium">{formError}</span>
        </div>
      )}

      <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="forgot-email" className="block text-xs font-medium">
            Email address
          </label>
          <input
            id="forgot-email"
            name="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={Boolean(emailError)}
            aria-describedby={emailError ? 'forgot-email-error' : undefined}
            placeholder="you@company.com"
            className="md-input w-full min-h-11 px-3.5 py-2.5 text-sm"
          />
          {emailError && (
            <p
              id="forgot-email-error"
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {emailError}
            </p>
          )}
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="md-btn-primary w-full min-h-11 px-4 py-2.5 text-sm inline-flex items-center justify-center gap-2"
        >
          {submitting && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
          <span>{submitting ? 'Sending reset link...' : 'Send reset link'}</span>
        </button>
      </form>

      <div
        className="pt-4 text-center text-xs"
        style={{
          borderTop: '1px solid var(--md-outline-variant)',
          color: 'var(--md-on-surface-variant)',
        }}
      >
        Remembered your password?{' '}
        <Link href="/login" className="font-semibold hover:underline" style={{ color: 'var(--md-primary)' }}>
          Sign in
        </Link>
      </div>
    </div>
  );
}
