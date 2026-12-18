'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { ErrorState } from '@/components/ui/ErrorState';
import { Input } from '@/components/ui/Input';
import { Pill } from '@/components/ui/Pill';
import { microUsdToUsd } from '@/lib/platform/spend';
import { loadSelfServeUsage, type SelfServeUsageViewResult } from '../usageActions';
import { Notice } from './Notice';
import { selfServeUsageWindow, type UsageRange, type UsageRangeRefusal } from './usageWindow';

// THE USAGE VIEW (MOTIR-12942 · design/api-keys P16): spend in US dollars per key and
// per model for a chosen range of whole UTC days, with the window's total.
//
// ⚠️ FOUR OUTCOMES THAT MUST NEVER LOOK ALIKE: figures · no usage in the range
// (`empty`) · spend that could not be read (`unavailable`, `error`) · a range the
// rules refuse. A failed or unreadable read is never the empty state and never
// $0.00; a refused range sends no read and leaves the figures on screen in place.
//
// The figures are the server's: each is the service's micro-dollar value run through
// `microUsdToUsd` and formatted — nothing here sums, joins or looks a key up.

type Shown =
  | { kind: 'loading' }
  | { kind: 'result'; result: Exclude<SelfServeUsageViewResult, { status: 'range_refused' }> };

const TH = 'px-(--spacing-control-x-12) py-(--spacing-control-y-8) text-left font-medium';
const TD = 'px-(--spacing-control-x-12) py-(--spacing-control-y-8)';

async function ask(range: UsageRange): Promise<SelfServeUsageViewResult> {
  try {
    return await loadSelfServeUsage(range);
  } catch {
    return { status: 'error' };
  }
}

export function SelfServeUsageSection({ initialRange }: { initialRange: UsageRange }) {
  const t = useTranslations('apiKeys.usage');
  // The opening window is fixed at first render: a later server refresh (a mint, a
  // revoke) hands down a new object and must not reset the window the person chose.
  const [opening] = useState(initialRange);
  const [start, setStart] = useState(initialRange.start);
  const [end, setEnd] = useState(initialRange.end);
  const [applied, setApplied] = useState<UsageRange>(initialRange);
  const [shown, setShown] = useState<Shown>({ kind: 'loading' });
  // The last figures read, kept on screen (dimmed) while the next window loads.
  const [figures, setFigures] = useState<Extract<
    SelfServeUsageViewResult,
    { status: 'figures' }
  > | null>(null);
  const [loading, setLoading] = useState(true);
  const [refusal, setRefusal] = useState<UsageRangeRefusal | null>(null);
  // Only the newest request may write: a response for a window the person has already
  // moved past is discarded.
  const seq = useRef(0);

  // What a read's answer does to the screen. Called only once the answer has arrived.
  const settle = useCallback((range: UsageRange, result: SelfServeUsageViewResult) => {
    setLoading(false);
    if (result.status === 'range_refused') {
      // The server refused what the browser did not: say so, send nothing more.
      setRefusal(result.reason);
      return;
    }
    setApplied(range);
    setFigures(result.status === 'figures' ? result : null);
    setShown({ kind: 'result', result });
  }, []);

  const read = useCallback(
    async (range: UsageRange) => {
      const mine = ++seq.current;
      setLoading(true);
      const result = await ask(range);
      if (mine === seq.current) settle(range, result);
    },
    [settle],
  );

  // Read the opening window once, on mount. Nothing is set synchronously here: the
  // section starts in `loading`, and every state change happens after the answer.
  useEffect(() => {
    const mine = ++seq.current;
    void ask(opening).then((result) => {
      if (mine === seq.current) settle(opening, result);
    });
  }, [opening, settle]);

  function apply(event: FormEvent) {
    event.preventDefault();
    const range = { start, end };
    const window = selfServeUsageWindow(range, new Date());
    if (!window.ok) {
      setRefusal(window.reason);
      return;
    }
    setRefusal(null);
    void read(range);
  }

  const startError =
    refusal === 'tooLong' || refusal === 'startAfterEnd' || refusal === 'invalid' ? refusal : null;
  const endError = refusal === 'endInFuture' ? refusal : null;

  return (
    <Card
      data-testid="api-usage"
      header={<h2 className="font-serif text-lg font-semibold text-(--el-text)">{t('title')}</h2>}
    >
      <div className="flex flex-col gap-4">
        <form className="flex flex-wrap items-start gap-3" onSubmit={apply} noValidate>
          <Input
            type="date"
            label={t('range.startLabel')}
            value={start}
            error={startError ? t(`range.${startError}`) : undefined}
            aria-invalid={startError ? true : undefined}
            onChange={(e) => setStart(e.target.value)}
          />
          <Input
            type="date"
            label={t('range.endLabel')}
            value={end}
            error={endError ? t(`range.${endError}`) : undefined}
            aria-invalid={endError ? true : undefined}
            onChange={(e) => setEnd(e.target.value)}
          />
          <div className="pt-6">
            <Button type="submit" variant="secondary" loading={loading && shown.kind !== 'loading'}>
              {loading && shown.kind !== 'loading' ? t('range.applying') : t('range.apply')}
            </Button>
          </div>
        </form>
        <p className="font-sans text-xs text-(--el-text-secondary)">{t('range.help')}</p>
        <p className="sr-only" role="status" aria-live="polite" data-testid="usage-live">
          {loading ? t('loading') : ''}
        </p>
        <Body shown={shown} figures={figures} loading={loading} retry={() => void read(applied)} />
      </div>
    </Card>
  );
}

function Body({
  shown,
  figures,
  loading,
  retry,
}: {
  shown: Shown;
  figures: Extract<SelfServeUsageViewResult, { status: 'figures' }> | null;
  loading: boolean;
  retry: () => void;
}) {
  const t = useTranslations('apiKeys.usage');
  const format = useFormatter();
  const usd = (micro: number) =>
    format.number(microUsdToUsd(micro), {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    });

  // While a window loads, the figures already on screen stay (dimmed); with none yet,
  // a skeleton stands in — never zero figures, never the empty state.
  if (loading && figures) return <Figures data={figures} usd={usd} dimmed />;
  if (shown.kind === 'loading' || loading) {
    return (
      <div
        aria-busy="true"
        aria-label={t('loading')}
        className="flex flex-col gap-2"
        data-testid="usage-loading"
      >
        <div className="h-(--height-control-32) w-full animate-pulse rounded-(--radius-control) bg-(--el-muted)" />
        <div className="h-(--height-control-32) w-full animate-pulse rounded-(--radius-control) bg-(--el-muted)" />
      </div>
    );
  }
  const result = shown.result;
  switch (result.status) {
    case 'figures':
      return <Figures data={result} usd={usd} />;
    case 'empty':
      return (
        <div data-testid="usage-empty">
          <EmptyState title={t('emptyTitle')} description={t('emptyDescription')} />
        </div>
      );
    case 'unavailable':
      return (
        <div data-testid="usage-unavailable">
          <EmptyState title={t('unavailableTitle')} description={t('unavailableDescription')} />
        </div>
      );
    case 'refused':
      return (
        <Notice tone="rose" role="alert" testId="usage-refused">
          {t(`refused.${result.reason}`)}
        </Notice>
      );
    case 'error':
      return (
        <div data-testid="usage-error">
          <ErrorState
            title={t('errorTitle')}
            description={t('errorDescription')}
            retry={retry}
            retryLabel={t('retry')}
          />
        </div>
      );
  }
}

function Figures({
  data,
  usd,
  dimmed,
}: {
  data: Extract<SelfServeUsageViewResult, { status: 'figures' }>;
  usd: (micro: number) => string;
  dimmed?: boolean;
}) {
  const t = useTranslations('apiKeys.usage');
  const format = useFormatter();
  const n = (value: number) => format.number(value);
  return (
    <div
      className={dimmed ? 'opacity-60' : ''}
      aria-busy={dimmed ? true : undefined}
      data-testid="usage-figures"
    >
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="overflow-x-auto">
          <table className="w-full font-sans text-sm" data-testid="usage-per-key">
            <caption className="mb-1 text-left font-medium text-(--el-text)">{t('perKey')}</caption>
            <thead className="border-b border-(--el-border-soft) text-(--el-text-secondary)">
              <tr>
                <th scope="col" className={TH}>
                  {t('colKey')}
                </th>
                <th scope="col" className={`${TH} text-right`}>
                  {t('colCalls')}
                </th>
                <th scope="col" className={`${TH} text-right`}>
                  {t('colSpend')}
                </th>
              </tr>
            </thead>
            <tbody className="tabular-nums text-(--el-text)">
              {data.keys.map((k) => (
                <tr
                  key={k.keyId}
                  data-testid="usage-key-row"
                  className="border-b border-(--el-border-soft)"
                >
                  <td className={TD}>
                    {k.name === null ? (
                      <>
                        {t('revokedKeyLabel', { id: k.keyId })}{' '}
                        <Pill severity="danger">{t('revokedPill')}</Pill>
                      </>
                    ) : (
                      <>
                        {k.name}{' '}
                        {k.prefix ? (
                          <span className="font-mono text-xs text-(--el-text-secondary)">
                            {k.prefix}
                          </span>
                        ) : null}
                      </>
                    )}
                  </td>
                  <td className={`${TD} text-right`}>{n(k.calls)}</td>
                  <td className={`${TD} text-right`}>{usd(k.costMicroUsd)}</td>
                </tr>
              ))}
              <tr>
                <th scope="row" className={`${TD} text-left font-medium`}>
                  {t('total')}
                </th>
                <td className={`${TD} text-right font-medium`} data-testid="usage-total-calls">
                  {n(data.totals.calls)}
                </td>
                <td className={`${TD} text-right font-medium`} data-testid="usage-total-spend">
                  {usd(data.totals.costMicroUsd)}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full font-sans text-sm" data-testid="usage-per-model">
            <caption className="mb-1 text-left font-medium text-(--el-text)">
              {t('perModel')}
            </caption>
            <thead className="border-b border-(--el-border-soft) text-(--el-text-secondary)">
              <tr>
                <th scope="col" className={TH}>
                  {t('colModel')}
                </th>
                <th scope="col" className={`${TH} text-right`}>
                  {t('colCalls')}
                </th>
                <th scope="col" className={`${TH} text-right`}>
                  {t('colSpend')}
                </th>
              </tr>
            </thead>
            <tbody className="tabular-nums text-(--el-text)">
              {data.models.map((m) => (
                <tr
                  key={m.model}
                  data-testid="usage-model-row"
                  className="border-b border-(--el-border-soft)"
                >
                  <td className={`${TD} font-mono text-xs break-all`}>{m.model}</td>
                  <td className={`${TD} text-right`}>{n(m.calls)}</td>
                  <td className={`${TD} text-right`}>{usd(m.costMicroUsd)}</td>
                </tr>
              ))}
              <tr>
                <th scope="row" className={`${TD} text-left font-medium`}>
                  {t('total')}
                </th>
                <td className={`${TD} text-right font-medium`}>{n(data.totals.calls)}</td>
                <td className={`${TD} text-right font-medium`}>{usd(data.totals.costMicroUsd)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
