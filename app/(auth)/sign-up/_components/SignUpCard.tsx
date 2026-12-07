'use client';

import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState, type FormEvent } from 'react';
import { Mail, Lock, Eye, EyeOff, ExternalLink } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { signUp } from '@/lib/auth/client';
import { AuthShell, OrDivider, FormAlert, IdeaCarried } from '../../_components/AuthShell';
import { GoogleButton } from '../../_components/GoogleButton';
import { AuthPageLink } from '../../_components/AuthPageLink';
import {
  GatewayDestination,
  GatewaySubhead,
  GatewayWayBack,
  useGatewayHeadline,
  type GatewayArrival,
} from '../../_components/GatewayArrival';
import {
  SIGN_UP_PATH,
  oauthErrorCallbackURL,
  oauthErrorMessageKey,
} from '@/lib/auth/oauthErrorReturn';
import { isOnboardingDestination, resolvePostAuthDestination } from '@/lib/navigation/landing';
import {
  pendingGatewayRequest,
  type PendingGatewayRequest,
} from '@/lib/oauth/pendingGatewayRequest';

/**
 * Sign-up. Two-step, following mockup 03 + the Clay pattern.
 *
 *   step 'identity' — Google button + Email + Continue.
 *                     Password is collected in a second step rather than
 *                     crammed on one screen (planner decision, not in the
 *                     card; flagged in the PR body).
 *   step 'password' — Password field with the 8-char helper, Continue
 *                     button that creates the account.
 *
 * The `name` field is NOT collected from the user. Better-Auth's user
 * schema requires a `name` column (NOT NULL); we derive it from the
 * email localpart at create-time and let the user edit it later in
 * profile settings. Rationale: per the Subtask card's AC, sign-up only
 * requires email + 8+ char password — and per notes.html mistake #26,
 * the mockup's name field is a layout-confirmation artifact, not a
 * finishing-line spec.
 *
 * Errors:
 *   - Email already taken → inline, with a link back to /sign-in.
 *     Mockup AC requires this copy.
 *   - Password too short  → inline on the field (8 chars min).
 *   - Other failures      → top-of-form FormAlert with a generic message.
 *
 * ⚠️ THIS IS THE ISLAND, NOT THE ROUTE (MOTIR-3372). `app/(auth)/sign-up/page.tsx`
 * is a server shell that resolves the session and bounces a reader who is already
 * signed in; only when the form is the right answer does it render this. Moved
 * here unchanged apart from the extraction.
 */
/**
 * The two absolute urls the legal notice links, or `null` when the deployment
 * has configured no legal documents (MOTIR-4010). Resolved on the SERVER by
 * `app/(auth)/sign-up/page.tsx` via `lib/legal/links.ts` and passed down,
 * because the manifest is a server-side read and this is a client component.
 *
 * ⚠️ BOTH OR NEITHER — `signUpLegalLinks()` returns `null` unless both are
 * configured, because this is ONE sentence naming TWO documents and a
 * half-linked version of it asserts agreement to a document nobody published.
 */
export type LegalLinks = { termsUrl: string; privacyUrl: string } | null;

export function SignUpCard({
  legal,
  gateway = null,
}: {
  legal: LegalLinks;
  /**
   * A person from Motir Gateway's website (Story MOTIR-12632 · Subtask
   * MOTIR-12644, design `design/auth/sign-in--gateway-arrival.mock.html`): the
   * way back on the logo row, the gateway's heading and destination on both
   * steps, and the legal notice kept. Decided by the server shell; null for
   * every other arrival, which is as today.
   */
  gateway?: GatewayArrival | null;
}) {
  return (
    <>
      {/* A direct child of the card, outside Suspense, so the layout puts it on
          the logo's row and it is there before the form has loaded. */}
      {gateway ? <GatewayWayBack href={gateway.wayBackUrl} /> : null}
      <Suspense fallback={<SignUpShell legal={legal} gateway={gateway} />}>
        <SignUpForm legal={legal} gateway={gateway} />
      </Suspense>
    </>
  );
}

function SignUpShell({ legal, gateway }: { legal: LegalLinks; gateway: GatewayArrival | null }) {
  const t = useTranslations('auth');
  const gatewayHeadline = useGatewayHeadline('signUp');
  return (
    <AuthShell
      headline={gateway ? gatewayHeadline : t('welcomeToMotir')}
      subhead={gateway ? <GatewaySubhead page="signUp" gateway={gateway} /> : t('signUpSubhead')}
    >
      {gateway ? <GatewayDestination /> : null}
      <div className="flex flex-col gap-5" aria-hidden />
      {/* The notice renders in the Suspense fallback too, so it is present from
          the first paint rather than appearing when the form resolves. It is the
          one element on this card that must never be missable. */}
      <LegalNotice legal={legal} />
    </AuthShell>
  );
}

function SignUpForm({ legal, gateway }: { legal: LegalLinks; gateway: GatewayArrival | null }) {
  const t = useTranslations('auth');
  const gatewayHeadline = useGatewayHeadline('signUp');
  const router = useRouter();
  const searchParams = useSearchParams();
  // The post-auth landing: `/home`, the SAME destination sign-in defaults to
  // (`sign-in/page.tsx`). Both credential flows land in one place, and that is
  // now the whole answer to "where does signing in put me" (MOTIR-2921).
  //
  // ⚠️ This line USED to read `/dashboard`, and the comment here defended it:
  // a brand-new account has nothing waiting on it, so Home would have greeted
  // its first visitor with a My-work empty state whose next action (`/ready`)
  // needs a project they do not have — while `/dashboard`'s projects-empty
  // branch offered the one thing that IS next, create your first project. That
  // reasoning was correct, and it named its own expiry: *"if Home ever learns
  // the no-project case, this is the line to revisit."*
  //
  // It has, twice. MOTIR-2761 narrowed `/home` to the ACTIVE PROJECT and gave
  // its no-project branch the shipped create-first door, which
  // `docs/decisions/home-scope.md` §2.2 recorded as the discriminator (a route
  // a reader is LANDED on gets an actionable door, not an actionless notice)
  // and §2.3 used to land post-auth there unconditionally.
  //
  // An explicit `?next=` still WINS, exactly as on sign-in.
  //
  // ⚠️ AMENDED AGAIN (MOTIR-4871), and the reasoning above named this expiry
  // too. `/home` — now `/workbench` — learned the no-project case by rendering
  // the create-first door; this story removes the no-project case altogether,
  // so that door is going and the sentence "the create-first door is what a
  // project-less actor now sees" stops being true of anything.
  //
  // What a brand-new account gets instead is a project it already has (seeded
  // at the workspace tier, MOTIR-4870) and no description of it yet — so the
  // landing is `/onboarding`, the surface whose whole job is turning that into
  // a plan. `isRegistration` is what says so; the precedence still lives in
  // `lib/navigation/landing.ts`, and SIGN-IN is untouched.
  const callbackURL = resolvePostAuthDestination({
    next: searchParams.get('next'),
    isRegistration: true,
  });
  // The gateway's authorize request, when that is what `next` carries (Story
  // MOTIR-12632 · Subtask MOTIR-12643). `callbackURL` is then that request —
  // a given `next` wins over the onboarding landing — so a new account ends at
  // the gateway's callback, never in onboarding. The links back to sign-in keep
  // it, and a cancelled Google sign-up comes back here with it.
  const gatewayRequest = pendingGatewayRequest(searchParams.get('next'));
  // ⚠️ THIS IS WHERE THE ONBOARDING DOOR NOW LANDS (MOTIR-4402), so this card is
  // the one that has to acknowledge the intent it is carrying. A visitor who
  // pressed "Have a project idea? · Plan with AI" on `/sign-in` arrives here
  // with `next=/onboarding`; without the banner the only evidence that their
  // intention survived is a query string, which is the shape of the defect that
  // sent them here in the first place. `IdeaCarried` is the area's shipped
  // primitive for exactly this — an intent that crossed the auth boundary
  // (`design/auth/design-notes.md`, "beyond the artboards", item 3).
  //
  // ⚠️ IT IS RESOLVED WITHOUT THE REGISTRATION ARM, DELIBERATELY (MOTIR-4871).
  // Every sign-up now lands on the entrance, so reading `callbackURL` here
  // would light this banner for EVERY visitor — turning "your intention
  // survived the auth boundary" into "here is what happens next", which is a
  // different message on a surface `design/auth/design-notes.md` draws. What
  // the banner is about is the intent the visitor ARRIVED with, and that is
  // exactly what the destination resolves to when the registration arm is left
  // off. The sanitizer still runs, so a hostile `//onboarding` is gone before
  // this asks.
  const carryingOnboardingIntent = isOnboardingDestination(
    resolvePostAuthDestination({ next: searchParams.get('next') }),
  );

  const [step, setStep] = useState<'identity' | 'password'>('identity');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // pageError is seeded from `?error=` once during initial render (see the
  // matching note on sign-in/page.tsx). Avoids the set-state-in-effect lint.
  // A suspended account that uses Google here is refused the session too, and
  // reads the suspension rather than "did not finish" (MOTIR-12629).
  const [pageError, setPageError] = useState(() => {
    const key = oauthErrorMessageKey(searchParams.get('error'), 'googleSignUpIncomplete');
    return key ? t(key) : '';
  });
  const [emailExists, setEmailExists] = useState(false);
  const [passwordError, setPasswordError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  function onContinueIdentity(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPageError('');
    setEmailExists(false);
    if (!email.trim()) return;
    setStep('password');
  }

  async function onCreateAccount(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setPasswordError('');
    setPageError('');
    setEmailExists(false);

    if (password.length < 8) {
      setPasswordError(t('passwordTooShort'));
      return;
    }

    setSubmitting(true);
    try {
      const result = await signUp.email({
        email,
        password,
        // Better-Auth's user schema requires a non-null `name`. We never
        // ask the user for one (see file-level docstring); derive a
        // sensible default from the email localpart that the user can
        // override later in profile settings.
        name: email.split('@')[0]!,
        callbackURL,
      });
      if (result?.error) {
        // Better-Auth surfaces these as { code, message }. We map the two
        // common ones to inline UI; everything else falls through to the
        // top-of-form alert.
        const code = result.error.code ?? '';
        // Better-Auth uses both `USER_ALREADY_EXISTS` and the more specific
        // `USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL`; match by message too so
        // an SDK rename doesn't silently degrade the error UI.
        if (
          code.startsWith('USER_ALREADY_EXISTS') ||
          /already exists/i.test(result.error.message ?? '')
        ) {
          setEmailExists(true);
          setStep('identity');
        } else if (code === 'PASSWORD_TOO_SHORT' || /password/i.test(result.error.message ?? '')) {
          setPasswordError(t('passwordTooShort'));
        } else {
          setPageError(t('somethingWentWrong'));
        }
        setSubmitting(false);
        return;
      }
      // ⚠️ THE GATEWAY'S REQUEST IS OPENED BY THE BROWSER, ONCE. Loading it
      // issues a code, so it is never an in-app navigation, which can fetch a
      // route ahead; and a document load is what lets the authorize endpoint
      // read the session cookie the sign-up just set. Every other destination is
      // the in-app navigation it has always been.
      if (gatewayRequest) {
        window.location.assign(callbackURL);
        return;
      }
      router.push(callbackURL);
    } catch {
      setPageError(t('somethingWentWrong'));
      setSubmitting(false);
    }
  }

  return (
    <AuthShell
      headline={gateway ? gatewayHeadline : t('welcomeToMotir')}
      subhead={gateway ? <GatewaySubhead page="signUp" gateway={gateway} /> : t('signUpSubhead')}
    >
      {/* Where a person from the gateway is going, first in the body on both
          steps (MOTIR-12644). */}
      {gateway ? <GatewayDestination /> : null}
      {carryingOnboardingIntent ? (
        <IdeaCarried label={t('onboardingCarriedLabel')}>
          {t('onboardingCarriedSignUp')}
        </IdeaCarried>
      ) : null}
      {pageError ? <FormAlert>{pageError}</FormAlert> : null}

      {step === 'identity' ? (
        <form onSubmit={onContinueIdentity} className="flex flex-col gap-5" noValidate>
          <GoogleButton
            callbackURL={callbackURL}
            errorCallbackURL={oauthErrorCallbackURL(SIGN_UP_PATH, searchParams)}
            onError={setPageError}
          />
          <OrDivider />
          <Input
            type="email"
            name="email"
            autoComplete="email"
            inputMode="email"
            placeholder={t('emailAddress')}
            value={email}
            onChange={(e) => {
              setEmail(e.target.value);
              if (emailExists) setEmailExists(false);
            }}
            addonStart={<Mail className="h-5 w-5" aria-hidden />}
            aria-label={t('emailAddress')}
            required
            error={emailExists ? t('accountExists') : undefined}
            helperText={emailExists ? undefined : t('emailHelper')}
            autoFocus
          />
          {emailExists ? (
            <p className="-mt-2 font-sans text-sm text-(--el-text)">
              <AuthPageLink
                href="/sign-in"
                request={gatewayRequest}
                className="font-medium text-(--el-link) hover:text-(--el-link-pressed) focus-visible:outline-none focus-visible:underline"
              >
                {t('signInInstead')}
              </AuthPageLink>
            </p>
          ) : null}
          <Button type="submit" variant="primary" size="lg" className="w-full">
            {t('continue')}
          </Button>
          {/* For a person from the gateway the way to sign-in is the line under
              the heading, once per page (MOTIR-12644). */}
          {gateway ? null : (
            <FooterLink
              prompt={t('alreadyHaveAccount')}
              linkText={t('logIn')}
              href="/sign-in"
              request={gatewayRequest}
            />
          )}
        </form>
      ) : (
        <form onSubmit={onCreateAccount} className="flex flex-col gap-5" noValidate>
          {/* Identity recap — read-only, click "Edit" to flip back. */}
          <div className="flex flex-col gap-1.5">
            <div className="flex h-(--height-input) w-full items-center gap-2 rounded-(--radius-input) bg-(--el-surface) px-(--spacing-input-x)">
              <Mail className="text-(--el-text-muted) h-5 w-5" aria-hidden />
              <span className="flex-1 truncate font-sans text-sm text-(--el-text)">{email}</span>
            </div>
            <button
              type="button"
              onClick={() => setStep('identity')}
              className="self-start font-sans text-xs text-(--el-link) hover:text-(--el-link-pressed) focus-visible:outline-none focus-visible:underline"
            >
              {t('edit')}
            </button>
          </div>

          <Input
            type={showPassword ? 'text' : 'password'}
            name="new-password"
            autoComplete="new-password"
            placeholder={t('createPassword')}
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
            aria-label={t('password')}
            helperText={passwordError ? undefined : t('atLeast8')}
            error={passwordError || undefined}
            required
            autoFocus
          />

          <Button type="submit" variant="primary" size="lg" className="w-full" loading={submitting}>
            {submitting ? t('creatingAccount') : t('createAccount')}
          </Button>

          {/* For a person from the gateway the way to sign-in is the line under
              the heading, once per page (MOTIR-12644). */}
          {gateway ? null : (
            <FooterLink
              prompt={t('alreadyHaveAccount')}
              linkText={t('logIn')}
              href="/sign-in"
              request={gatewayRequest}
            />
          )}
        </form>
      )}

      <LegalNotice legal={legal} />
    </AuthShell>
  );
}

/**
 * The agreement notice, at the card FOOT — outside the step branch, so BOTH
 * steps render it (Story 8.4 · Subtask MOTIR-1135 · design
 * `design/auth/legal-agreement.mock.html`, panels 1–3).
 *
 * ⚠️ THE PLACEMENT IS THE FIX, AND IT CLOSES A LIVE DEFECT. MOTIR-1134 put this
 * line inside the `step === 'password'` branch, and `Continue with Google` sits
 * on the step BEFORE it and creates an account outright — so **a person who
 * signed up with Google was never shown the Terms or the Privacy Policy at
 * all.** GDPR Art. 13 owes transparency AT COLLECTION, and for that path
 * collection is step 1. Measured rather than read: `/sign-up` served from
 * `next dev` and driven in Chromium found no notice anywhere in the identity
 * step's DOM. Keep it outside both branches.
 *
 * ⚠️ A PARAGRAPH, NOT A CHECKBOX — and this card is where that was decided.
 * MOTIR-1135's own body assumed a required tick-box; the design rejected it and
 * DRAWS the rejection (panel 4, all three states) so the decision stays
 * checkable:
 *
 *   * Consent is not the lawful basis. The account is Art. 6(1)(b), performance
 *     of a contract — a tick-box is EVIDENCE, not a legal requirement, and the
 *     evidence is the `legal_acceptance` row this form's submit now writes.
 *   * Linear, Vercel, Notion, GitHub and Stripe all state it passively at the
 *     submit control.
 *   * It would add a submit-blocked failure mode to the highest-value control in
 *     the product, in exchange for evidence we already keep.
 *
 * So it takes no focus of its own — it is a paragraph, and only its two links are
 * focusable — and it is LAST in the DOM, which is what keeps `autoFocus` on the
 * email field working for a reader who starts typing immediately.
 *
 * There is exactly ONE line and this is it: MOTIR-1134's `legal.signUpNotice`,
 * kept, moved, and with one word changed (*an account* → *a Motir account*),
 * which is what makes the same string read correctly on step 1 where the Google
 * button is the subject. Do not add a second.
 */
function LegalNotice({ legal }: { legal: LegalLinks }) {
  const tLegal = useTranslations('legal');

  // ⚠️ UNCONFIGURED ⇒ NOTHING RENDERS. Not the sentence with its links turned to
  // plain text — `docs/decisions/public-surface-hosts.md` AMENDMENT 2 §D decided
  // that, and the reason is the sentence itself: `legal.signUpNotice` is
  // *"By creating a Motir account you agree to our Terms of Service and Privacy
  // Policy."*, which is entirely ABOUT two documents. Unlinked it does not read
  // as a weaker notice, it reads as a FALSE one — telling somebody they agreed
  // to documents nobody published. A self-hoster has no Terms of Service, and
  // the honest sign-up form is one that does not claim otherwise.
  //
  // Drawn in `design/auth/legal-agreement.mock.html` panel 12, which shows what
  // the card's FOOT does without it: this paragraph carries the `border-t`, so
  // its removal takes a hairline as well as a sentence and the card ends on the
  // "Already have an account?" line.
  if (!legal) return null;

  return (
    <p className="border-t border-(--el-border) pt-4 font-sans text-[13px] text-(--el-text-secondary)">
      {tLegal.rich('signUpNotice', {
        // ⚠️ PLAIN ANCHORS, NOT `next/link`. These are ABSOLUTE urls on whatever
        // host the operator publishes — another application — so prefetching and
        // client navigation are wrong for them, and a cross-origin `next/link`
        // looks identical until it is used. The external-link glyph is the
        // shipped treatment, in the link's own colour (panel 13).
        terms: (chunks) => (
          <a href={legal.termsUrl} className="text-(--el-link) hover:underline">
            {chunks}
            <ExternalLink className="ml-0.5 inline h-3 w-3 align-[-1px]" aria-hidden />
          </a>
        ),
        privacy: (chunks) => (
          <a href={legal.privacyUrl} className="text-(--el-link) hover:underline">
            {chunks}
            <ExternalLink className="ml-0.5 inline h-3 w-3 align-[-1px]" aria-hidden />
          </a>
        ),
      })}
    </p>
  );
}

function FooterLink({
  prompt,
  linkText,
  href,
  request,
}: {
  prompt: string;
  linkText: string;
  href: string;
  request: PendingGatewayRequest | null;
}) {
  return (
    <p className="font-sans text-sm text-(--el-text)">
      {prompt}{' '}
      <AuthPageLink
        href={href}
        request={request}
        className="font-medium text-(--el-link) hover:text-(--el-link-pressed) focus-visible:outline-none focus-visible:underline"
      >
        {linkText}
      </AuthPageLink>
    </p>
  );
}
