import { redirect } from 'next/navigation';
import { getSession } from '@/lib/auth';
import { resolvePostAuthDestination } from '@/lib/navigation/landing';
import { authorizeNextClientId, oauthAuthorizeNext } from '@/lib/oauth/authorizeReturn';
import { gatewayArrival, gatewaySuspendedReturnUrl } from '@/lib/oauth/gatewaySignInReturn';
import { oauthConnectionsService } from '@/lib/services/oauthConnectionsService';
import { PREVIEW_ACCESS_PATH, previewHostOf } from '@/lib/preview/gate';
import { UnlinkedLogo } from '../_components/UnlinkedLogo';
import { SignInCard } from './_components/SignInCard';

/**
 * `/sign-in` — a SERVER SHELL over the client card (MOTIR-3372).
 *
 * The card itself is unchanged; what is new is that something now asks WHO IS
 * ASKING before rendering it. A reader with a valid session has nothing to
 * authenticate, so they are sent where they were already going instead of being
 * shown a login form for the account they are in.
 *
 * The pattern is `/device`'s, three directories over: a server page that resolves
 * the session and then renders an interactive island. That page is also the
 * reason the gate is HERE and not one level up — `/device` lives in this route
 * group precisely because it must render FOR a signed-in reader, and
 * `/reset-password` must render for either, so a bounce in
 * `app/(auth)/layout.tsx` would break both.
 *
 * ⚠️ AND NOT IN `proxy.ts`, WHICH LOOKS CHEAPER AND IS A REDIRECT LOOP. Its
 * check is `getSessionCookie` — optimistic cookie PRESENCE, no validation. A
 * reader whose session has expired still carries the cookie, so the proxy would
 * send them `/sign-in` → `/home`, `app/(authed)/layout.tsx` would resolve the
 * session for real, get `null`, and send them back to `/sign-in`. Only an
 * authoritative `getSession()` can decide this, which means it has to be decided
 * in a server component, which is what this file is.
 *
 * Destination precedence, matching what the card computes for the post-auth
 * navigation:
 *
 *   1. `?next=` when it is a safe same-origin path — this is what makes the CLI
 *      hand-off free (`/sign-in?next=%2Fdevice%3Fuser_code%3D…` lands a
 *      signed-in reader straight on the approval screen, code intact) and what
 *      every bounced deep link relies on. `sanitizeNextPath`, inside the
 *      resolver, is what keeps it from being an open redirect.
 *   2. `/home` otherwise.
 *
 * Both come from `resolvePostAuthDestination` — the ONE owner of "where does a
 * reader go next" (MOTIR-3373). The card below computes its `callbackURL` from
 * the same call, so the shell and the form cannot disagree.
 *
 * ⚠️ ONE ARRIVAL STILL RENDERS FOR A SIGNED-IN READER: `?draft=`. The
 * cross-origin idea hand-off (MOTIR-1458) is claimed by a client POST whose
 * whole purpose is the `motir_pending_idea` cookie it plants, and a Server
 * Component may not set a cookie during render — so bouncing first would
 * silently drop the idea somebody typed on motir.co. The card claims it and then
 * navigates on to `/onboarding` itself; see its `sessionActive` prop.
 *
 * ⚠️ AN OAUTH AUTHORIZE REQUEST ARRIVES HERE TOO (MOTIR-6982). The OAuth
 * provider sends a signed-out person to `/sign-in?client_id=…&sig=…` — the
 * request it was handling, signed. The card speaks `next=`, not the provider's
 * resume protocol, so that arrival is re-addressed ONCE into
 * `/sign-in?next=/api/auth/oauth2/authorize?…`: after sign-in the card's document
 * navigation lands on the authorize endpoint, which re-validates the request
 * with the new session and continues to consent (`lib/oauth/authorizeReturn.ts`).
 *
 * ⚠️ A SUSPENDED PERSON FROM THE GATEWAY IS SENT BACK THERE (Story MOTIR-12632 ·
 * Subtask MOTIR-12643). A Google sign-in Motir refuses comes back here with
 * `error=ACCOUNT_SUSPENDED`; with the gateway's request in `next` the page sends
 * the person to the gateway's callback with `account_suspended` before it draws
 * anything, and the card gets the same address for the password, passkey and
 * two-factor refusals. With no address — another arrival, or the gateway not
 * configured — the page is what it is today.
 *
 * ⚠️ AND IT WEARS THE GATEWAY'S LOOK (Subtask MOTIR-12644, design
 * `design/auth/sign-in--gateway-arrival.mock.html`). `gatewayArrival` is the one
 * rule: the gateway's request in `next` AND a way back to build from its
 * registered callback. It is decided here, not in the card, so the loading
 * state the server sends already shows the gateway's heading. That arrival is an
 * authorize request too, but the card names Motir Gateway its own way, so the
 * generic "Connecting an app" lookup is skipped for it.
 */
export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;

  const oauthNext = oauthAuthorizeNext(toSearchParams(params));
  if (oauthNext) redirect(`/sign-in?${new URLSearchParams({ next: oauthNext }).toString()}`);

  const suspendedReturn = gatewaySuspendedReturnUrl(params.next);
  if (suspendedReturn && first(params.error) === 'ACCOUNT_SUSPENDED') redirect(suspendedReturn);

  const session = await getSession();
  const hasDraft =
    typeof (Array.isArray(params.draft) ? params.draft[0] : params.draft) === 'string';

  if (session && !hasDraft) {
    redirect(resolvePostAuthDestination({ next: params.next }));
  }

  // The app an authorize request is waiting on, named on the card (design
  // `design/auth/oauth-consent.mock.html` Panel 5). `null` = not an OAuth return.
  const next = Array.isArray(params.next) ? params.next[0] : params.next;
  const gateway = gatewayArrival(params.next);
  const oauthClientId = gateway ? null : authorizeNextClientId(next);
  // An unknown client reads as an unnamed, unverified one: nothing vouches for it.
  const oauthApp = oauthClientId
    ? ((await oauthConnectionsService.clientDisplayName(oauthClientId)) ?? {
        name: null,
        verification: { kind: 'self' as const },
      })
    : null;

  const card = (
    <SignInCard
      sessionActive={Boolean(session)}
      oauthApp={oauthApp}
      previewHost={previewHostOfNext(next)}
      gatewaySuspendedReturnURL={suspendedReturn}
      gateway={gateway}
    />
  );
  // The logo is not a link for a gateway arrival (MOTIR-12647). Drawn here, in
  // front of the card component, so its loading state, both steps and every
  // two-factor view keep it; the frame hides its own linked logo.
  return gateway ? (
    <>
      <UnlinkedLogo />
      {card}
    </>
  ) : (
    card
  );
}

/**
 * The preview a sign-in was sent from (MOTIR-5779, design
 * `design/preview/preview-gate.mock.html` Panel 1): `next` is preview-access for
 * a preview host. Only a host that IS a preview host is named — the banner never
 * echoes arbitrary text from the address bar.
 */
function previewHostOfNext(next: string | undefined): string | null {
  if (!next?.startsWith(`${PREVIEW_ACCESS_PATH}?`)) return null;
  const query = new URLSearchParams(next.slice(PREVIEW_ACCESS_PATH.length + 1));
  return previewHostOf(query.get('host'));
}

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function toSearchParams(params: Record<string, string | string[] | undefined>): URLSearchParams {
  const out = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      out.append(name, v);
    }
  }
  return out;
}
