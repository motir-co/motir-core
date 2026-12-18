import { getLocale, getTranslations } from 'next-intl/server';
import { CircleAlert } from 'lucide-react';
import { Card } from '@/components/ui/Card';
import { Notice } from './Notice';
import { RetryRefresh } from './RetryRefresh';
import { formatUsdCents, microUsdToCents } from './apiBalanceFormat';

// The org's API BALANCE in US dollars (MOTIR-12940 · design/api-keys P8). The figure
// is exactly what the shared service's balance read answered — micro-dollars turned
// into whole cents at 10,000 to the cent — and it is NEVER presented as Motir AI
// credits: this section neither reads nor renders the org's credits, plan or pool.
//
// ⚠️ A FAILED READ IS NOT ZERO. `balance` is `null` when the read could not be
// answered, and that renders the unavailable state, never `$0.00`. A real zero (or
// an org that never bought) renders the figure with the notice that points at the
// buy form below.

/** The balance read's answer: micro-dollars, or `null` when it could not be read. */
export interface ApiBalanceRead {
  apiBalanceMicroUsd: number | null;
}

export async function ApiBalanceSection({ balance }: { balance: ApiBalanceRead }) {
  const t = await getTranslations('apiKeys.balance');
  const locale = await getLocale();
  const micro = balance.apiBalanceMicroUsd;
  const zero = micro !== null && micro <= 0;

  return (
    <Card
      data-testid="api-balance"
      header={
        <div className="flex items-center justify-between gap-3">
          <h2 className="font-serif text-lg font-semibold text-(--el-text)">{t('title')}</h2>
          <span className="font-sans text-xs text-(--el-text-secondary)">{t('caption')}</span>
        </div>
      }
    >
      {micro === null ? (
        <div data-testid="api-balance-unavailable">
          <RetryRefresh title={t('unavailableTitle')} description={t('unavailableDescription')} />
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <p
            data-testid="api-balance-figure"
            className="font-serif text-4xl font-semibold tabular-nums text-(--el-text)"
          >
            {formatUsdCents(microUsdToCents(micro), locale)}
          </p>
          <p className="font-sans text-sm text-(--el-text-secondary)">
            {zero ? t('zeroLead') : t('available')}
          </p>
          {zero ? (
            <Notice
              tone="yellow"
              role="status"
              testId="api-balance-zero"
              icon={<CircleAlert className="h-4 w-4" />}
            >
              <p>
                <span className="font-medium">{t('zeroNoticeLead')}</span> {t('zeroNoticeBody')}{' '}
                <a
                  href="#buy"
                  className="font-medium text-(--el-link) underline underline-offset-2"
                >
                  {t('zeroNoticeLink')}
                </a>
              </p>
            </Notice>
          ) : null}
        </div>
      )}
    </Card>
  );
}
