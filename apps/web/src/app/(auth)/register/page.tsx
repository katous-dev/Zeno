'use client';

import { registerSchema } from '@rustfs-cloud/shared';
import { AlertCircle, CheckCircle2, Eye, EyeOff, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { type FormEvent, useState } from 'react';
import { ApiClientError, apiFetch } from '@/lib/api-client';

interface FieldErrors {
  fullName?: string;
  email?: string;
  password?: string;
}

interface RegisterResponse {
  message: string;
}

export default function RegisterPage() {
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [registeredMessage, setRegisteredMessage] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});
    setFormError(null);

    const parsed = registerSchema.safeParse({ fullName, email, password });
    if (!parsed.success) {
      const nextErrors: FieldErrors = {};
      for (const issue of parsed.error.issues) {
        const field = issue.path[0];
        if (field === 'fullName' && !nextErrors.fullName) {
          nextErrors.fullName = issue.message;
        } else if (field === 'email' && !nextErrors.email) {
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
      const result = await apiFetch<RegisterResponse>('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify(parsed.data),
      });
      setRegisteredMessage(result.message);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setFormError(err.message);
      } else {
        setFormError('Unable to complete registration. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  if (registeredMessage) {
    return (
      <div className="space-y-5">
        <div className="p-4 rounded-2xl flex items-start gap-3 chip-success">
          <CheckCircle2 className="w-5 h-5 mt-0.5 shrink-0" aria-hidden="true" />
          <div className="space-y-1 text-xs">
            <h1 className="text-sm font-semibold">Check your email to activate your tenant</h1>
            <p>{registeredMessage}</p>
          </div>
        </div>

        <p className="text-xs leading-relaxed" style={{ color: 'var(--md-on-surface-variant)' }}>
          Once your email is verified, your dedicated RustFS IAM namespace and bucket prefix are
          provisioned automatically.
        </p>

        <div className="flex flex-col gap-2.5">
          <Link
            href={`/verify-email?email=${encodeURIComponent(email.trim())}`}
            className="md-btn-tonal w-full min-h-11 px-4 py-2.5 text-sm inline-flex items-center justify-center"
          >
            Didn&apos;t receive the email? Resend link
          </Link>
          <Link
            href="/login"
            className="md-btn-primary w-full min-h-11 px-4 py-2.5 text-sm inline-flex items-center justify-center"
          >
            Continue to sign in
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="space-y-1.5">
        <h1 className="text-xl font-semibold tracking-tight">Create tenant account</h1>
        <p className="text-sm" style={{ color: 'var(--md-on-surface-variant)' }}>
          Start with an isolated S3 bucket namespace and dedicated IAM credentials.
        </p>
      </div>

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
          <label htmlFor="register-full-name" className="block text-xs font-medium">
            Full name
          </label>
          <input
            id="register-full-name"
            name="fullName"
            type="text"
            autoComplete="name"
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            aria-invalid={Boolean(fieldErrors.fullName)}
            aria-describedby={fieldErrors.fullName ? 'register-full-name-error' : undefined}
            placeholder="Alex Rivera"
            className="md-input w-full min-h-11 px-3.5 py-2.5 text-sm"
          />
          {fieldErrors.fullName && (
            <p
              id="register-full-name-error"
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {fieldErrors.fullName}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <label htmlFor="register-email" className="block text-xs font-medium">
            Work email
          </label>
          <input
            id="register-email"
            name="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            aria-invalid={Boolean(fieldErrors.email)}
            aria-describedby={fieldErrors.email ? 'register-email-error' : undefined}
            placeholder="you@company.com"
            className="md-input w-full min-h-11 px-3.5 py-2.5 text-sm"
          />
          {fieldErrors.email && (
            <p
              id="register-email-error"
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {fieldErrors.email}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <label htmlFor="register-password" className="block text-xs font-medium">
            Password
          </label>
          <div className="relative">
            <input
              id="register-password"
              name="password"
              type={showPassword ? 'text' : 'password'}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              aria-invalid={Boolean(fieldErrors.password)}
              aria-describedby={
                fieldErrors.password ? 'register-password-error' : 'register-password-hint'
              }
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
          {fieldErrors.password ? (
            <p
              id="register-password-error"
              role="alert"
              className="text-xs"
              style={{ color: 'var(--md-error)' }}
            >
              {fieldErrors.password}
            </p>
          ) : (
            <p
              id="register-password-hint"
              className="text-xs"
              style={{ color: 'var(--md-on-surface-variant)' }}
            >
              Use at least 8 characters.
            </p>
          )}
        </div>

        <button
          type="submit"
          disabled={submitting}
          className="md-btn-primary w-full min-h-11 px-4 py-2.5 text-sm inline-flex items-center justify-center gap-2"
        >
          {submitting && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
          <span>{submitting ? 'Creating account...' : 'Create account'}</span>
        </button>
      </form>

      <div
        className="pt-4 text-center text-xs"
        style={{
          borderTop: '1px solid var(--md-outline-variant)',
          color: 'var(--md-on-surface-variant)',
        }}
      >
        Already have an account?{' '}
        <Link href="/login" className="font-semibold hover:underline" style={{ color: 'var(--md-primary)' }}>
          Sign in
        </Link>
      </div>
    </div>
  );
}
