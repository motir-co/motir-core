'use client';

import { useEffect, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { Hourglass } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorState } from '@/components/ui/ErrorState';
import { Pill } from '@/components/ui/Pill';
import type { SelfServePurchaseDTO } from '@/lib/dto/selfServeApi';
import { Notice } from './Notice';
import { CHECKOUT_MARKER, PURCHASES_PAGE_SIZE, PURCHASES_PARAM } from './apiKeysRoute';
import { formatUsdCents } from './apiBalanceFormat';
import { fmtDate } from '../../billing/_components/billingFormat';

// The PURCHASES list (MOTIR-12940 · design/api-keys P11): one row per purchase with
// its amount, fee, total, status and dates, and — after a return from Checkout — the
// note that a payment is still being confirmed.
//
// ⚠️ `purchases === null` is a FAILED READ and renders the error state, never the
// empty one: an unreadable list is not an empty list. The marker Stripe returns
// with is read ONCE and stripped from the address; replacing the address re-runs
// the page's reads, which is the re-read the list shows — nothing here adds the
// purchase amount to any figure.

const TH = 'px-(--spacing-control-x-12) py-(--spacing-control-y-8) text-left font-medium';
const TD = 'px-(--spacing-control-x-12) py-(--spacing-control-y-8)';

export function ApiBalancePurchasesList({
  purchases,
  hasMore,
}: {
  /** The purchases read's rows, newest first — `null` when the read failed. */
  purchases: SelfServePurchaseDTO[] | null;
  /** More purchases exist beyond these rows. */
  hasMore: boolean;
}) {
  const t = useTranslations('apiKeys.purchases');
  const locale = useLocale();
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const marker = params.get(CHECKOUT_MARKER);
  // A return from Stripe is a full page load, so the marker is there on the FIRST
  // render: the note is seeded from it and kept after the marker is stripped.
  const [returned] = useState(() => marker === 'success');

  // Read the marker once and strip it. Replacing the address re-renders the server
  // page, so the list and the balance are re-read with the purchase in them.
  useEffect(() => {
    if (marker !== 'success' && marker !== 'cancel') return;
    const next = new URLSearchParams(params.toString());
    next.delete(CHECKOUT_MARKER);
    const query = next.toString();
    router.replace(query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [marker, params, pathname, router]);

  return (
    <Card
      data-testid="api-purchases"
      header={<h2 className="font-serif text-lg font-semibold text-(--el-text)">{t('title')}</h2>}
    >
      <div className="flex flex-col gap-3">
        {returned ? (
          <Notice
            tone="sky"
            role="status"
            testId="purchases-pending-note"
            icon={<Hourglass className="h-4 w-4" />}
          >
            {t('pendingNote')}
          </Notice>
        ) : null}

        {purchases === null ? (
          <div data-testid="purchases-error">
            <ErrorState
              title={t('errorTitle')}
              description={t('errorDescription')}
              retry={() => router.refresh()}
            />
          </div>
        ) : purchases.length === 0 ? (
          <EmptyState
            title={t('emptyTitle')}
            description={t('emptyDescription')}
            action={
              <a href="#buy" className="font-medium text-(--el-link) underline underline-offset-2">
                {t('emptyAction')}
              </a>
            }
          />
        ) : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full font-sans text-sm">
                <caption className="sr-only">{t('caption')}</caption>
                <thead className="border-b border-(--el-border-soft) text-(--el-text-secondary)">
                  <tr>
                    <th scope="col" className={TH}>
                      {t('colDate')}
                    </th>
                    <th scope="col" className={`${TH} text-right`}>
                      {t('colAmount')}
                    </th>
                    <th scope="col" className={`${TH} text-right`}>
                      {t('colFee')}
                    </th>
                    <th scope="col" className={`${TH} text-right`}>
                      {t('colTotal')}
                    </th>
                    <th scope="col" className={TH}>
                      {t('colStatus')}
                    </th>
                    <th scope="col" className={TH}>
                      {t('colPaid')}
                    </th>
                  </tr>
                </thead>
                <tbody className="tabular-nums text-(--el-text)">
                  {purchases.map((p) => (
                    <tr
                      key={p.id}
                      data-testid="purchase-row"
                      className="border-b border-(--el-border-soft) last:border-0"
                    >
                      <td className={TD}>{fmtDate(p.createdAt, locale) ?? '—'}</td>
                      <td className={`${TD} text-right`}>
                        {formatUsdCents(p.amountCents, locale)}
                      </td>
                      <td className={`${TD} text-right`}>{formatUsdCents(p.feeCents, locale)}</td>
                      <td className={`${TD} text-right`}>{formatUsdCents(p.totalCents, locale)}</td>
                      <td className={TD}>
                        <Pill
                          {...(p.status === 'paid'
                            ? { severity: 'success' as const }
                            : {
                                tone:
                                  p.status === 'open'
                                    ? ('awaiting' as const)
                                    : ('neutral' as const),
                              })}
                        >
                          {t(`status.${p.status}`)}
                        </Pill>
                      </td>
                      <td className={`${TD} text-(--el-text-secondary)`}>
                        {(p.status === 'paid' ? fmtDate(p.paidAt, locale) : null) ?? '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {hasMore ? (
              <div className="flex justify-center">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const next = new URLSearchParams(params.toString());
                    next.set(PURCHASES_PARAM, String(purchases.length + PURCHASES_PAGE_SIZE));
                    router.replace(`${pathname}?${next.toString()}`, { scroll: false });
                  }}
                >
                  {t('loadMore')}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </Card>
  );
}
