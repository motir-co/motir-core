import { Suspense } from 'react';
import { getTranslations } from 'next-intl/server';
import { TriangleAlert } from 'lucide-react';
import { OrganizationSuspendedError } from '@/lib/organizations/errors';
import { selfServeApiService } from '@/lib/services/selfServeApiService';
import { SELF_SERVE_MIN_PURCHASE_CENTS } from '@/lib/selfServeApi/fee';
import { ApiBalancePurchasesList } from './ApiBalancePurchasesList';
import { ApiBalanceSection } from './ApiBalanceSection';
import { BuyApiBalanceForm } from './BuyApiBalanceForm';
import { Notice } from './Notice';
import { KeysSection } from './keys/KeysSection';
import { SelfServeUsageSection } from './SelfServeUsageSection';
import { defaultUsageRange } from './usageWindow';
import { SettingsPaneFrame } from '@/components/settings/SettingsPaneFrame';
import { PURCHASES_MAX } from './apiKeysRoute';
import { ApiLinksRow } from './ApiLinksRow';

// THE SECTION STACK (MOTIR-12940) — the one body the gate and header in `page.tsx`
// sit above. Money in: the API balance, the buy form, the purchases list. A later
// section work item appends its own section to the stack below; none of them edits
// the gate above or the three sections here.
//
// Reads render on the server, in parallel, and EACH read's failure is caught for
// its own section: an unreachable motir-ai blanks neither the pane nor the other
// sections, and never wears the look of a zero balance or an empty list. The one
// answer that changes the whole body is a SUSPENDED organization — the service
// refuses its reads — which replaces the stack with one plain message.

export async function ApiKeysPaneBody({
  organizationId,
  actorUserId,
  purchasesLimit,
  termsUrl = null,
  developerUrl = null,
}: {
  organizationId: string;
  actorUserId: string;
  purchasesLimit: number;
  /** The published model API terms, or null when none is configured (MOTIR-12485). */
  termsUrl?: string | null;
  /** The published developer page, or null when no docs root is configured. */
  developerUrl?: string | null;
}) {
  const actor = { organizationId, actorUserId };
  const [balance, purchases] = await Promise.allSettled([
    selfServeApiService.getBalance(actor),
    selfServeApiService.listPurchases({ ...actor, limit: purchasesLimit }),
  ]);

  const suspended = [balance, purchases].some(
    (read) => read.status === 'rejected' && read.reason instanceof OrganizationSuspendedError,
  );
  if (suspended) return <SuspendedNotice />;

  for (const read of [balance, purchases]) {
    if (read.status === 'rejected') {
      console.error('[settings/organization/api-keys] a read failed', {
        error: read.reason instanceof Error ? read.reason.name : 'UnknownError',
      });
    }
  }

  return (
    <div className="flex flex-col gap-6" data-testid="api-keys-sections">
      <ApiBalanceSection
        balance={{
          apiBalanceMicroUsd:
            balance.status === 'fulfilled' ? balance.value.apiBalanceMicroUsd : null,
        }}
      />
      <BuyApiBalanceForm canBuy minimumCents={SELF_SERVE_MIN_PURCHASE_CENTS} />
      <ApiBalancePurchasesList
        purchases={purchases.status === 'fulfilled' ? purchases.value.purchases : null}
        hasMore={
          purchases.status === 'fulfilled' &&
          purchases.value.nextCursor !== null &&
          purchasesLimit < PURCHASES_MAX
        }
      />
      <Suspense fallback={<SettingsPaneFrame />}>
        <KeysSection
          organizationId={organizationId}
          actorUserId={actorUserId}
          termsUrl={termsUrl}
        />
      </Suspense>
      <SelfServeUsageSection initialRange={defaultUsageRange(new Date())} />
      <ApiLinksRow termsUrl={termsUrl} developerUrl={developerUrl} />
    </div>
  );
}

async function SuspendedNotice() {
  const t = await getTranslations('apiKeys.suspended');
  return (
    <Notice
      tone="rose"
      role="alert"
      testId="api-keys-suspended"
      icon={<TriangleAlert className="h-4 w-4" />}
    >
      <p className="font-medium">{t('title')}</p>
      <p>{t('description')}</p>
    </Notice>
  );
}
