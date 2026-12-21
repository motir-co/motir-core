import Link from 'next/link';
import { Suspense } from 'react';
import { notFound, redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { Lock } from 'lucide-react';
import { getSession } from '@/lib/auth';
import { isCloudBilling } from '@/lib/billing/availability';
import { modelApiTermsUrl } from '@/lib/legal/links';
import { modelApiDocsUrl } from '@/lib/docs/links';
import { orgCan } from '@/lib/organizations/capabilities';
import { resolveActiveOrganizationForPane } from '@/lib/workspaces/tierDisclosure.server';
import { buttonVariants } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { SettingsPaneFrame } from '@/components/settings/SettingsPaneFrame';
import { ApiKeysPaneBody } from './_components/ApiKeysPaneBody';
import { purchasesLimitFrom, PURCHASES_PARAM } from './_components/apiKeysRoute';

// Settings › Organization › API keys (MOTIR-12940 · Story MOTIR-12472, design
// `design/api-keys/api-keys.mock.html`): where an organization buys US-dollar API
// balance with Motir's fee shown, and — in the sections that join the stack after
// this one — creates, lists and revokes self-serve keys and reads its spend.
//
// ⚠️ THIS ROUTE DECIDES EXISTENCE, as Billing & plans does: off-cloud it
// `notFound()`s as its FIRST statement, with no `loading.tsx` above it and the
// only boundary below the gate, so the 404 is settled before anything flushes.
// Then, in the order Billing does it: the session (none → sign-in), the active
// org settled for the pane, and the billing right (`manageBilling`) — a member
// without it is answered the forbidden state with NO service read and no form.
//
// ⚠️ THE GATE IS NOT REPEATED INSIDE THE BODY. The pane body is ONE section stack
// beneath it (`ApiKeysPaneBody`); a later section is appended to that stack and
// edits neither this gate nor the sections already in it.
//
// Nothing here reads, writes or links the org's Motir AI credits, plan or plan pool.

export default async function OrganizationApiKeysPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Off-cloud (self-hosted GPL build): the commercial surface does not exist.
  if (!isCloudBilling()) notFound();

  const session = await getSession();
  if (!session) redirect('/sign-in');

  const tOrg = await getTranslations('orgAdmin');
  const current = await resolveActiveOrganizationForPane(session.user.id);

  if (!current) {
    return (
      <div className="mx-auto max-w-[48rem]">
        <EmptyState
          title={tOrg('states.noActiveOrgTitle')}
          description={tOrg('states.noActiveOrgDescription')}
        />
      </div>
    );
  }

  const t = await getTranslations('apiKeys');

  if (!orgCan(current.role, 'manageBilling')) {
    return (
      <div className="mx-auto max-w-[48rem]">
        <EmptyState
          icon={<Lock className="h-12 w-12" aria-hidden />}
          title={t('forbidden.title')}
          description={t('forbidden.description')}
          action={
            <Link
              href="/dashboard"
              className={buttonVariants({ variant: 'secondary', size: 'md' })}
            >
              {tOrg('states.backToWorkspace')}
            </Link>
          }
        />
      </div>
    );
  }

  const query = await searchParams;

  return (
    <div className="mx-auto w-full max-w-[64rem]">
      <header className="mb-6">
        <p className="font-mono text-xs uppercase tracking-wide text-(--el-text-secondary)">
          {t('eyebrow')}
        </p>
        <h1 className="mt-1 font-serif text-2xl font-semibold text-(--el-text)">{t('title')}</h1>
        <p className="mt-1 font-sans text-sm text-(--el-text-secondary)">{t('lead')}</p>
      </header>
      <Suspense fallback={<SettingsPaneFrame />}>
        <ApiKeysPaneBody
          organizationId={current.organization.id}
          actorUserId={session.user.id}
          purchasesLimit={purchasesLimitFrom(query[PURCHASES_PARAM])}
          termsUrl={modelApiTermsUrl()}
          developerUrl={modelApiDocsUrl()}
        />
      </Suspense>
    </div>
  );
}
