'use client';

import { loginSchema } from '@rustfs-cloud/shared';
import { AlertCircle, Eye, EyeOff, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type FormEvent, useEffect, useState } from 'react';
import { ApiClientError } from '@/lib/api-client';
import { useAuth } from '@/lib/auth-context';

interface FieldErrors {
  email?: string;
  password?: string;
}

export default function LoginPage() {
  const router = useRouter();
  const { login, isAuthenticated, isLoading } = useAuth();

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [needsVerification, setNeedsVerification] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!isLoading && isAuthenticated) {
      router.replace('/overview');
    }
  }, [isAuthenticated, isLoading, router]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});
    setFormError(null);
    setNeedsVerification(false);

    const parsed = loginSchema.safeParse({ email, password });
    if (!parsed.success) {
      const nextErrors: FieldErrors = {};
      for (const issue of parsed.error.issues) {
        const field = issue.path[0];
        if (field === 'email' && !nextErrors.email) {
          nextErrors.email = issue.message;
        } else if (field === 'password' && !nextErrors.password) {
          nextErrors.password = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      return;
    }

    setSubmitting(true);
    try {
      await login(parsed.data);
      router.replace('/overview');
    } catch (err) {
      if (err instanceof ApiClientError) {
        setFormError(err.message);
        if (err.code === 'EMAIL_NOT_VERIFIED') {
          setNeedsVerification(true);
        }
      } else {
        setFormError('Unable to sign in right now. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1.5">
        <h1 className="text-xl font-semibold tracking-tight">Sign in</h1>
        <p className="text-sm" style={{ color: 'var(--md-on-surface-variant)' }}>
          Access your buckets, S3 credentials, and storage quotas.
        </p>
      </div>

      {formError && (
        <div
          role="alert"
          className="p-3.5 rounded-2xl text-xs flex items-start gap-2.5 chip-error"
        >
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" aria-hidden="true" />
          <div className="space-y-1.5">
            <p className="font-medium">{formError}</p>
            {needsVerification && (
              <Link
                href={`/verify-email?email=${encodeURIComponent(email.trim())}`}
                className="underline font-semibold inline-block"
              >
                Verify or resend confirmation email
              </Link>
            )}
          </div>
        </div>
      )}

      <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="login-email" className="block text-xs font-medium">
            Email address
          </label>
          <input
            id="login-email"
            name="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={Boolean(fieldErrors.email)}
            aria-describedby={fieldErrors.email ? 'login-email-error' : undefined}
            placeholder="you@company.com"
            className="md-input w-full min-h-11 px-3.5 py-2.5 text-sm"
          />
          {fieldErrors.email && (
            <p id="login-email-error" role="alert" className="text-xs" style={{ color: 'var(--md-error)' }}>
              {fieldErrors.email}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="login-password" className="block text-xs font-medium">
              Password
            </label>
            <Link
              href="/forgot-password"
              className="text-xs font-medium hover:underline"
              style={{ color: 'var(--md-primary)' }}
            >
              Forgot password?
            </Link>
          </div>
          <div className="relative">
            <input
              id="login-password"
              name="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={Boolean(fieldErrors.password)}
              aria-describedby={fieldErrors.password ? 'login-password-error' : undefined}
              placeholder="Enter your password"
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
          {fieldErrors.password && (
            <p id="login-password-error" role="alert" className="text-xs" style={{ color: 'var(--md-error)' }}>
              {fieldErrors.password}
            </p>
          )}
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="md-btn-primary w-full min-h-11 px-4 py-2.5 text-sm inline-flex items-center justify-center gap-2"
        >
          {submitting && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
          <span>{submitting ? 'Signing in...' : 'Sign in'}</span>
        </button>
      </form>

      <div
        className="pt-4 text-center text-xs"
        style={{
          borderTop: '1px solid var(--md-outline-variant)',
          color: 'var(--md-on-surface-variant)',
        }}
      >
        Don&apos;t have an account?{' '}
        <Link href="/register" className="font-semibold hover:underline" style={{ color: 'var(--md-primary)' }}>
          Create tenant account
        </Link>
      </div>
    </div>
  );
}
