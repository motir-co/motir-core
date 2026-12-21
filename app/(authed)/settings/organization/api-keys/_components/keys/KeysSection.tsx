import { getLocale, getTranslations } from 'next-intl/server';
import { TriangleAlert } from 'lucide-react';
import { OrganizationSuspendedError } from '@/lib/organizations/errors';
import { SELFSERVE_KEY_NAME_MAX_LENGTH } from '@/lib/gateway/selfServeKeyClient';
import { providerDisplayName } from '@/lib/models/displayNames';
import { selfServeApiService } from '@/lib/services/selfServeApiService';
import type { RawPublicSelfServeModel } from '@/lib/ai/motirAiClient';
import { commonRefusalOf } from '../../settleOrg';
import { Notice } from '../Notice';
import { RetryRefresh } from '../RetryRefresh';
import { KeyList } from './KeyList';
import { MintKeyForm, type MintModelOption } from './MintKeyForm';

// THE KEYS SECTION (MOTIR-12941): the form that creates a key above the list of the
// organization's keys. Both reads render on the server and fail on their own:
//   * keys unreadable  → one error card, and NO mint form — a person must never
//     create a key into a list they cannot see;
//   * models unreadable → the form still creates a name-only key;
//   * gateway not configured → "not available on this deployment";
//   * suspended → a plain notice.

export async function KeysSection({
  organizationId,
  actorUserId,
  termsUrl = null,
}: {
  organizationId: string;
  actorUserId: string;
  /** The model API terms the mint form names, or null when none is configured. */
  termsUrl?: string | null;
}) {
  const t = await getTranslations('apiKeys.keys');
  const locale = await getLocale();
  const actor = { organizationId, actorUserId };
  const [keys, models] = await Promise.allSettled([
    selfServeApiService.listKeys(actor),
    selfServeApiService.listModels(actor),
  ]);

  const title = (
    <div className="flex flex-col gap-1">
      <h2 className="font-serif text-lg font-semibold text-(--el-text)">{t('title')}</h2>
      <p className="font-sans text-sm text-(--el-text-secondary)">{t('note')}</p>
    </div>
  );

  const failures = [keys, models].filter((r) => r.status === 'rejected');
  if (failures.some((r) => r.reason instanceof OrganizationSuspendedError)) {
    return (
      <section data-testid="keys-section" className="flex flex-col gap-3">
        {title}
        <Notice
          tone="rose"
          role="alert"
          testId="keys-suspended"
          icon={<TriangleAlert className="h-4 w-4" />}
        >
          {t('suspended')}
        </Notice>
      </section>
    );
  }
  const notConfigured =
    keys.status === 'rejected' && commonRefusalOf(keys.reason) === 'not_available';
  if (notConfigured) {
    return (
      <section data-testid="keys-section" className="flex flex-col gap-3">
        {title}
        <Notice tone="sky" role="status" testId="keys-not-available">
          {t('notAvailable')}
        </Notice>
      </section>
    );
  }
  for (const r of failures) {
    console.error('[settings/organization/api-keys/keys] a read failed', {
      error: r.reason instanceof Error ? r.reason.name : 'UnknownError',
    });
  }
  if (keys.status === 'rejected') {
    return (
      <section data-testid="keys-section" className="flex flex-col gap-3">
        {title}
        <div data-testid="keys-error">
          <ErrorStateRetry title={t('list.errorTitle')} description={t('list.errorDescription')} />
        </div>
      </section>
    );
  }

  const priceList = models.status === 'fulfilled' ? models.value.models : null;
  const options: MintModelOption[] = (priceList ?? []).map((m) => ({
    id: m.model,
    // Absent or null from a motir-ai that does not name providers yet: the form then
    // offers the model in a group of its own instead of dropping it.
    provider: m.provider ? { id: m.provider, name: providerDisplayName(m.provider) } : null,
    price: priceLine(m, locale, {
      tokens: (input: string, output: string) => t('mint.priceTokens', { input, output }),
      free: t('mint.priceFree'),
      unit: (amount: string, unit: string) =>
        t('mint.priceUnit', { amount, unit: t(`mint.unit.${unit}`) }),
    }),
  }));
  // Only distinct ids: a model with variants appears once in the picker.
  const seen = new Set<string>();
  const distinct = options.filter((o) => (seen.has(o.id) ? false : (seen.add(o.id), true)));

  return (
    <section data-testid="keys-section" className="flex flex-col gap-3">
      {title}
      <MintKeyForm
        models={distinct}
        modelsUnavailable={priceList === null}
        nameMaxLength={SELFSERVE_KEY_NAME_MAX_LENGTH}
        canMint
        termsUrl={termsUrl}
      />
      <KeyList
        keys={keys.value.keys}
        spendUnavailable={keys.value.spendUnavailable}
        knownModels={priceList === null ? null : distinct.map((o) => o.id)}
        canRevoke
      />
    </section>
  );
}

function ErrorStateRetry({ title, description }: { title: string; description: string }) {
  return <RetryRefresh title={title} description={description} />;
}

function usd(value: number, locale: string, max = 4): string {
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: max,
  }).format(value);
}

function priceLine(
  m: RawPublicSelfServeModel,
  locale: string,
  w: {
    tokens: (input: string, output: string) => string;
    free: string;
    unit: (amount: string, unit: string) => string;
  },
): string {
  if (m.unit === 'token') {
    return w.tokens(
      usd(m.usdPerMillionTokens.input, locale),
      usd(m.usdPerMillionTokens.output, locale),
    );
  }
  if (m.unit === 'free') return w.free;
  return w.unit(usd(m.usdPerUnit, locale, 6), m.unit);
}
