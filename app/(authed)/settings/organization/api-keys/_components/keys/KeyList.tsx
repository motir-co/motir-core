import { getLocale, getTranslations } from 'next-intl/server';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { Pill } from '@/components/ui/Pill';
import type { SelfServeKeyDTO } from '@/lib/dto/selfServeApi';
import { fmtDate } from '../../../billing/_components/billingFormat';
import { Notice } from '../Notice';
import { formatUsdCents, microUsdToNearestCents } from '../apiBalanceFormat';
import { RevokeKeyDialog } from './RevokeKeyDialog';

// THE KEY LIST (MOTIR-12941 · design/api-keys P16–P18): one row per self-serve key
// the organization holds, with its prefix — never a secret, which exists nowhere
// after the mint — its status, dates, models and money.
//
// A REVOKED KEY IS NOT LISTED (MOTIR-13083): the revoke removes the row, and a key that
// was revoked earlier — here or on gateway.motir.co — is absent on the next load. The
// gateway still returns revoked keys because the usage tables name spend from them, so
// the hiding is HERE and the data is untouched. An expired key stays, marked Expired.
//
// ⚠️ UNAVAILABLE IS NOT ZERO: when the usage read failed the DTO carries `null`
// figures and the cells say "Unavailable"; a real `$0.00` is a real zero.

const TH = 'px-(--spacing-control-x-12) py-(--spacing-control-y-8) text-left font-medium';
const TD = 'px-(--spacing-control-x-12) py-(--spacing-control-y-8) align-top';

export async function KeyList({
  keys,
  spendUnavailable,
  knownModels,
  canRevoke,
}: {
  keys: SelfServeKeyDTO[];
  spendUnavailable: boolean;
  /** Ids on the current price list; `null` when the list could not be read. */
  knownModels: string[] | null;
  canRevoke: boolean;
}) {
  const t = await getTranslations('apiKeys.keys.list');
  const listed = keys.filter((k) => k.status !== 'revoked');
  const locale = await getLocale();
  const money = (micro: number | null) =>
    micro === null ? t('unavailable') : formatUsdCents(microUsdToNearestCents(micro), locale);

  return (
    <Card
      data-testid="key-list"
      header={<h3 className="font-serif text-base font-semibold text-(--el-text)">{t('title')}</h3>}
    >
      <div className="flex flex-col gap-3">
        {spendUnavailable && listed.length > 0 ? (
          <Notice tone="yellow" role="status" testId="spend-unavailable">
            {t('spendUnavailable')}
          </Notice>
        ) : null}
        {listed.length === 0 ? (
          <EmptyState title={t('emptyTitle')} description={t('emptyDescription')} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full font-sans text-sm">
              <caption className="sr-only">{t('caption')}</caption>
              <thead className="border-b border-(--el-border-soft) text-(--el-text-secondary)">
                <tr>
                  <th scope="col" className={TH}>
                    {t('colName')}
                  </th>
                  <th scope="col" className={TH}>
                    {t('colStatus')}
                  </th>
                  <th scope="col" className={TH}>
                    {t('colCreated')}
                  </th>
                  <th scope="col" className={TH}>
                    {t('colLastUsed')}
                  </th>
                  <th scope="col" className={TH}>
                    {t('colExpires')}
                  </th>
                  <th scope="col" className={TH}>
                    {t('colModels')}
                  </th>
                  <th scope="col" className={`${TH} text-right`}>
                    {t('colQuota')}
                    <span className="block text-xs font-normal">{t('colQuotaNote')}</span>
                  </th>
                  <th scope="col" className={`${TH} text-right`}>
                    {t('colSpend30')}
                  </th>
                  <th scope="col" className={TH}>
                    <span className="sr-only">{t('colActions')}</span>
                  </th>
                </tr>
              </thead>
              <tbody className="text-(--el-text)">
                {listed.map((k) => {
                  const status = k.status === 'active' ? 'active' : 'expired';
                  return (
                    <tr
                      key={k.keyId}
                      data-testid="key-row"
                      data-status={status}
                      className="border-b border-(--el-border-soft) last:border-0"
                    >
                      <td className={TD}>
                        <span className="block font-medium break-words">{k.name}</span>
                        <code className="font-mono text-xs text-(--el-text-secondary)">
                          {k.prefix}
                        </code>
                      </td>
                      <td className={TD}>
                        {status === 'active' ? (
                          <Pill severity="success">{t('status.active')}</Pill>
                        ) : (
                          <Pill tone="neutral">{t('status.expired')}</Pill>
                        )}
                      </td>
                      <td className={TD}>{fmtDate(k.createdAt, locale) ?? '—'}</td>
                      <td className={TD}>{fmtDate(k.lastUsedAt, locale) ?? t('never')}</td>
                      <td className={TD}>{fmtDate(k.expiresAt, locale) ?? t('noExpiry')}</td>
                      <td className={TD}>
                        {k.models === null || k.models.length === 0 ? (
                          t('allModels')
                        ) : (
                          <details>
                            <summary className="cursor-pointer">
                              {t('modelCount', { count: k.models.length })}
                            </summary>
                            <ul className="mt-1 flex flex-col gap-1">
                              {k.models.map((id) => (
                                <li key={id} className="font-mono text-xs break-all">
                                  {id}
                                  {knownModels !== null && !knownModels.includes(id) ? (
                                    <span className="ml-1 font-sans text-(--el-text-secondary)">
                                      ({t('modelGone')})
                                    </span>
                                  ) : null}
                                </li>
                              ))}
                            </ul>
                          </details>
                        )}
                      </td>
                      <td className={`${TD} text-right tabular-nums`}>
                        {k.quotaUsedMicroUsd === null
                          ? t('unavailable')
                          : k.quotaMicroUsd === null
                            ? t('quotaNoLimit', { used: money(k.quotaUsedMicroUsd) })
                            : t('quotaOf', {
                                used: money(k.quotaUsedMicroUsd),
                                granted: money(k.quotaMicroUsd),
                              })}
                      </td>
                      <td className={`${TD} text-right tabular-nums`}>
                        {money(k.spendLast30DaysMicroUsd)}
                      </td>
                      <td className={`${TD} text-right`}>
                        {status === 'active' ? (
                          <RevokeKeyDialog keyId={k.keyId} name={k.name} canRevoke={canRevoke} />
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </Card>
  );
}
