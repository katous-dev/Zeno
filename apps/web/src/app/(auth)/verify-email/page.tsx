'use client';

import { resendVerificationSchema, verifyEmailSchema } from '@rustfs-cloud/shared';
import { AlertCircle, CheckCircle2, Loader2, MailCheck } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { type FormEvent, Suspense, useEffect, useRef, useState } from 'react';
import { ApiClientError, apiFetch } from '@/lib/api-client';

function VerifyEmailContent() {
  const searchParams = useSearchParams();
  const queryToken = searchParams.get('token') ?? '';
  const queryEmail = searchParams.get('email') ?? '';

  const [verifying, setVerifying] = useState(Boolean(queryToken));
  const [verifiedMessage, setVerifiedMessage] = useState<string | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);

  const [resendEmail, setResendEmail] = useState(queryEmail);
  const [emailError, setEmailError] = useState<string | null>(null);
  const [resendFeedback, setResendFeedback] = useState<string | null>(null);
  const [resendError, setResendError] = useState<string | null>(null);
  const [resending, setResending] = useState(false);

  const attemptedTokenRef = useRef<string | null>(null);

  useEffect(() => {
    if (!queryToken || attemptedTokenRef.current === queryToken) {
      return;
    }
    attemptedTokenRef.current = queryToken;

    const parsed = verifyEmailSchema.safeParse({ token: queryToken });
    if (!parsed.success) {
      setVerifying(false);
      setVerifyError('Invalid verification link.');
      return;
    }

    setVerifying(true);
    setVerifyError(null);

    apiFetch<{ verified: boolean; message: string }>('/api/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify(parsed.data),
    })
      .then((res) => {
        setVerifiedMessage(res.message);
      })
      .catch((err: unknown) => {
        if (err instanceof ApiClientError) {
          setVerifyError(err.message);
        } else {
          setVerifyError('Unable to verify email token. Please request a fresh link below.');
        }
      })
      .finally(() => {
        setVerifying(false);
      });
  }, [queryToken]);

  async function handleResend(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setEmailError(null);
    setResendFeedback(null);
    setResendError(null);

    const parsed = resendVerificationSchema.safeParse({ email: resendEmail });
    if (!parsed.success) {
      setEmailError(parsed.error.issues[0]?.message ?? 'Enter a valid email address');
      return;
    }

    setResending(true);
    try {
      const res = await apiFetch<{ message: string }>('/api/auth/resend-verification', {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      });
      setResendFeedback(res.message);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setResendError(err.message);
      } else {
        setResendError('Failed to send verification email. Please try again shortly.');
      }
    } finally {
      setResending(false);
    }
  }

  if (verifying) {
    return (
      <div className="py-6 flex flex-col items-center text-center space-y-3">
        <Loader2
          className="w-7 h-7 animate-spin"
          style={{ color: 'var(--md-primary)' }}
          aria-hidden="true"
        />
        <h1 className="text-lg font-semibold">Verifying your email...</h1>
        <p className="text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
          Provisioning your isolated RustFS IAM tenant credentials.
        </p>
      </div>
    );
  }

  if (verifiedMessage) {
    return (
      <div className="space-y-5">
        <div className="p-4 rounded-2xl flex items-start gap-3 chip-success">
          <CheckCircle2 className="w-5 h-5 mt-0.5 shrink-0" aria-hidden="true" />
          <div className="space-y-1 text-xs">
            <h1 className="text-sm font-semibold">Email verified</h1>
            <p>{verifiedMessage}</p>
          </div>
        </div>

        <Link
          href="/login"
          className="md-btn-primary w-full min-h-11 px-4 py-2.5 text-sm inline-flex items-center justify-center"
        >
          Sign in to your portal
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1.5">
        <div className="inline-flex items-center gap-2">
          <MailCheck className="w-5 h-5" style={{ color: 'var(--md-primary)' }} aria-hidden="true" />
          <h1 className="text-xl font-semibold tracking-tight">Verify your email</h1>
        </div>
        <p className="text-sm" style={{ color: 'var(--md-on-surface-variant)' }}>
          Click the verification link sent to your inbox, or request a fresh confirmation email.
        </p>
      </div>

      {verifyError && (
        <div
          role="alert"
          className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error"
        >
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span className="font-medium">{verifyError}</span>
        </div>
      )}

      {resendFeedback && (
        <output className="block p-3.5 rounded-2xl text-xs chip-success font-medium">
          {resendFeedback}
        </output>
      )}

      {resendError && (
        <div
          role="alert"
          className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error"
        >
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <span className="font-medium">{resendError}</span>
        </div>
      )}

      <form onSubmit={(e) => void handleResend(e)} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="verify-resend-email" className="block text-xs font-medium">
            Account email address
          </label>
          <input
            id="verify-resend-email"
            name="email"
            type="email"
            autoComplete="email"
            value={resendEmail}
            onChange={(e) => setResendEmail(e.target.value)}
            aria-invalid={Boolean(emailError)}
            aria-describedby={emailError ? 'verify-resend-email-error' : undefined}
            placeholder="you@company.com"
            className="md-input w-full min-h-11 px-3.5 py-2.5 text-sm"
          />
          {emailError && (
            <p
              id="verify-resend-email-error"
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
          disabled={resending}
          className="md-btn-tonal w-full min-h-11 px-4 py-2.5 text-sm inline-flex items-center justify-center gap-2"
        >
          {resending && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
          <span>{resending ? 'Sending link...' : 'Resend verification email'}</span>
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

export default function VerifyEmailPage() {
  return (
    <Suspense
      fallback={
        <div className="py-6 text-center text-xs" style={{ color: 'var(--md-on-surface-variant)' }}>
          Loading verification status...
        </div>
      }
    >
      <VerifyEmailContent />
    </Suspense>
  );
}
