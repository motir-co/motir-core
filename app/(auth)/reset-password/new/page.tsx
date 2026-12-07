'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { Lock, Eye, EyeOff } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { AuthShell, FormAlert } from '../../_components/AuthShell';
import { AuthPageLink } from '../../_components/AuthPageLink';
import {
  pendingGatewayRequest,
  withPendingGatewayRequest,
} from '@/lib/oauth/pendingGatewayRequest';

/**
 * The "set a new password" landing page reached from the email link.
 *
 * Wiring: when the user clicks the reset link in their email, Better-Auth's
 * GET /api/auth/reset-password/:token validates the token and redirects to
 * `redirectTo` (set by the previous page to `${origin}/reset-password/new`)
 * with `?token=<token>` appended. On invalid/expired token it redirects
 * with `?error=INVALID_TOKEN`.
 *
 * The card's draft path was `/reset-password/[token]`, but Better-Auth
 * always uses a QUERY param for the token (see node_modules/better-auth/
 * .../password.mjs — `redirectCallback(callbackURL, { token })`), so a
 * dynamic segment can't capture it. This route is therefore a static
 * `/new` segment that reads `?token=` from search params. Decision noted
 * in the PR body.
 *
 * No mockup exists for this screen (card called this out as planner work).
 * Layout matches the established Clay frame: serif headline + single
 * Input + primary full-width button. Copy: "Set a new password" headline,
 * "Make it at least 8 characters" subhead.
 *
 * ⚠️ THE GATEWAY'S REQUEST, WHEN THE RESET STARTED FROM ITS SIGN-IN (Story
 * MOTIR-12632 · Subtask MOTIR-12643), arrives in `next` beside `token`. All three
 * links keep it — "Request a new link", "Back to sign in" and "Continue to sign
 * in" — and so does the expired-link state this page sends itself to, so the
 * person signs in afterwards and ends at the gateway.
 */
export default function NewPasswordPage() {
  return (
    <Suspense fallback={<NewPasswordShell />}>
      <NewPasswordForm />
    </Suspense>
  );
}

function NewPasswordShell() {
  const t = useTranslations('auth');
  return (
    <AuthShell headline={t('setNewPassword')} subhead={t('setNewPasswordSubhead')}>
      <div className="flex flex-col gap-5" aria-hidden />
    </AuthShell>
  );
}

function NewPasswordForm() {
  const t = useTranslations('auth');
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get('token');
  const callbackError = searchParams.get('error');
  const gatewayRequest = pendingGatewayRequest(searchParams.get('next'));

  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [pageError, setPageError] = useState('');
  const [fieldError, setFieldError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);

  // Invalid/expired token path — rendered as a clean error state with a
  // clear path forward (request a new link). This is what the user lands
  // on if they clicked an old email or a tampered URL.
  if (callbackError === 'INVALID_TOKEN' || !token) {
    return (
      <AuthShell headline={t('linkExpired')} subhead={t('linkExpiredSubhead')}>
        <div className="flex flex-col gap-4">
          <AuthPageLink
            href="/reset-password"
            request={gatewayRequest}
            className="inline-flex h-(--height-btn-lg) w-full items-center justify-center rounded-(--radius-btn) bg-(--el-accent) px-6 font-sans text-base font-medium text-(--el-accent-text) transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            {t('requestNewLink')}
          </AuthPageLink>
          <AuthPageLink
            href="/sign-in"
            request={gatewayRequest}
            className="inline-flex h-(--height-btn-lg) w-full items-center justify-center rounded-(--radius-btn) border border-(--el-border-strong) bg-transparent px-6 font-sans text-base font-medium text-(--el-text) transition-colors hover:bg-(--el-surface) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          >
            {t('backToSignIn')}
          </AuthPageLink>
        </div>
      </AuthShell>
    );
  }

  if (success) {
    return (
      <AuthShell headline={t('passwordUpdated')} subhead={t('passwordUpdatedSubhead')}>
        <AuthPageLink
          href="/sign-in"
          request={gatewayRequest}
          className="inline-flex h-(--height-btn-lg) w-full items-center justify-center rounded-(--radius-btn) bg-(--el-accent) px-6 font-sans text-base font-medium text-(--el-accent-text) transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        >
          {t('continueToSignIn')}
        </AuthPageLink>
      </AuthShell>
    );
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPageError('');
    setFieldError('');
    if (password.length < 8) {
      setFieldError(t('passwordTooShort'));
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/reset-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ newPassword: password, token }),
      });
      if (res.ok) {
        setSuccess(true);
        // Hint the router so a future re-render doesn't get stuck on the
        // pending search params from the prior URL.
        router.refresh();
        return;
      }
      const body = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
      if (body.code === 'INVALID_TOKEN') {
        // Bounce to the expired-link state via the same query param the
        // callback uses, so the early-return branch above renders the
        // recovery UI.
        const expired = withPendingGatewayRequest(
          '/reset-password/new?error=INVALID_TOKEN',
          gatewayRequest,
        );
        // With the gateway's request the browser opens it, like every address
        // that carries the request; otherwise the in-app replace it always was.
        if (gatewayRequest) window.location.replace(expired);
        else router.replace(expired);
        return;
      }
      setPageError(body.message ?? t('somethingWentWrong'));
      setSubmitting(false);
    } catch {
      setPageError(t('couldntReachServer'));
      setSubmitting(false);
    }
  }

  return (
    <AuthShell headline={t('setNewPassword')} subhead={t('setNewPasswordSubhead')}>
      <form onSubmit={onSubmit} className="flex flex-col gap-5" noValidate>
        {pageError ? <FormAlert>{pageError}</FormAlert> : null}
        <Input
          type={showPassword ? 'text' : 'password'}
          name="new-password"
          autoComplete="new-password"
          placeholder={t('newPassword')}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          addonStart={<Lock className="h-5 w-5" aria-hidden />}
          addonEnd={
            <button
              type="button"
              onClick={() => setShowPassword((s) => !s)}
              aria-label={showPassword ? t('hidePassword') : t('showPassword')}
              className="inline-flex h-6 w-6 items-center justify-center rounded-(--radius-control) text-(--el-text-muted) hover:text-(--el-text) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring-color)"
            >
              {showPassword ? (
                <EyeOff className="h-4 w-4" aria-hidden />
              ) : (
                <Eye className="h-4 w-4" aria-hidden />
              )}
            </button>
          }
          aria-label={t('newPassword')}
          helperText={fieldError ? undefined : t('atLeast8')}
          error={fieldError || undefined}
          required
          autoFocus
        />
        <Button type="submit" variant="primary" size="lg" className="w-full" loading={submitting}>
          {submitting ? t('updating') : t('setNewPasswordButton')}
        </Button>
      </form>
    </AuthShell>
  );
}
