import { ArrowLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import type { GatewayArrival } from '@/lib/oauth/gatewaySignInReturn';
import { pendingGatewayRequest } from '@/lib/oauth/pendingGatewayRequest';
import { AuthPageLink } from './AuthPageLink';
import { IdeaCarried } from './AuthShell';

// What a person from the gateway's website sees on Motir's sign-in and sign-up
// (Story MOTIR-12632 · Subtask MOTIR-12644), built to the approved design
// `design/auth/sign-in--gateway-arrival.mock.html` and its section in
// `design/auth/design-notes.md`. Both pages and the two-factor step draw these
// same pieces, so the destination and the way back never differ between steps.
//
// `GatewayArrival` is decided on the SERVER (`gatewayArrival` in
// `lib/oauth/gatewaySignInReturn.ts`) and passed down, so the loading state the
// server sends already wears the look and the tracker's heading never paints.

export type { GatewayArrival };

/**
 * Where the person is going: the shipped `IdeaCarried` — this card's way of
 * saying what a person carries through sign-in — naming Motir Gateway. It sits
 * first in the card body under the heading, on every step and view.
 */
export function GatewayDestination() {
  const t = useTranslations('auth.gateway');
  return (
    <IdeaCarried label={t('carriedLabel')}>
      {t.rich('carriedValue', { b: (chunks) => <b className="font-semibold">{chunks}</b> })}
    </IdeaCarried>
  );
}

/**
 * The way back to the gateway without signing in, at the right end of the
 * logo's row: `app/(auth)/layout.tsx` puts a card child marked
 * `data-auth-way-back` on that row, and wraps it under the logo, right-aligned,
 * when a translation is too long to fit beside it.
 *
 * ⚠️ A PLAIN LINK TO ANOTHER SITE: the gateway's registered callback with
 * `access_denied`, built on the server. It is never fetched ahead, calls no
 * Motir endpoint and opens no session, and it works the same while a form is
 * submitting: leaving is always allowed.
 */
export function GatewayWayBack({ href }: { href: string }) {
  const t = useTranslations('auth.gateway');
  return (
    <a
      href={href}
      data-auth-way-back=""
      className="ml-auto inline-flex items-center gap-1.5 rounded-(--radius-control) font-sans text-sm font-medium text-(--el-text-secondary) hover:text-(--el-text) hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring-color)"
    >
      <ArrowLeft className="h-4 w-4" aria-hidden />
      {t('wayBack')}
    </a>
  );
}

const SWITCH_LINK_CLASSES =
  'font-medium text-(--el-link) hover:text-(--el-link-pressed) focus-visible:outline-none focus-visible:underline';

/**
 * The line under the heading: the page's sentence, then the question and the
 * link to the other page, which keeps the pending request. For this arrival the
 * link lives here instead of under the form (the design measured the form's
 * foot below the fold at phone height), once per page and the same on every
 * step.
 */
export function GatewaySubhead({
  page,
  gateway,
}: {
  page: 'signIn' | 'signUp';
  gateway: GatewayArrival;
}) {
  const t = useTranslations('auth.gateway');
  const request = pendingGatewayRequest(gateway.next);
  const link = (chunks: ReactNode) => (
    <AuthPageLink
      href={page === 'signIn' ? '/sign-up' : '/sign-in'}
      request={request}
      className={SWITCH_LINK_CLASSES}
    >
      {chunks}
    </AuthPageLink>
  );
  return (
    <>
      {page === 'signIn' ? t('signInSubhead') : t('signUpSubhead')}{' '}
      <span className="text-(--el-text)">
        {page === 'signIn' ? t.rich('signInSwitch', { link }) : t.rich('signUpSwitch', { link })}
      </span>
    </>
  );
}

/** The page's heading for this arrival. */
export function useGatewayHeadline(page: 'signIn' | 'signUp'): string {
  const t = useTranslations('auth.gateway');
  return page === 'signIn' ? t('signInHeadline') : t('signUpHeadline');
}
