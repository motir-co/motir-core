'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useLocale, useTranslations } from 'next-intl';
import { TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { FormField } from '@/components/ui/FormField';
import { Input } from '@/components/ui/Input';
import {
  previewApiBalancePurchase,
  startApiBalancePurchase,
  type ApiBalanceRefusal,
} from '../actions';
import { Notice } from './Notice';
import { formatUsdCents, parseUsdAmountToCents } from './apiBalanceFormat';

// BUY API BALANCE (MOTIR-12940 · design/api-keys P9–P10). An amount in dollars, the
// amount / fee / total shown BEFORE paying, and the handoff to Stripe Checkout.
//
// ⚠️ THIS FORM CARRIES NO COPY OF THE FEE RULE. The fee and total come from
// `previewApiBalancePurchase` (the shared service's own rule) as the amount is typed;
// the only figure it holds is the minimum, which the PAGE hands it from the same
// service module, so the one number can change in one place. A purchase below it is
// refused here, in words, and `startApiBalancePurchase` is never called.

type Preview =
  | { kind: 'none' }
  | { kind: 'ok'; amountCents: number; feeCents: number; totalCents: number }
  | { kind: 'refused'; reason: ApiBalanceRefusal };

/** An answer, tagged with the amount it was asked for. */
type StoredPreview = { forCents: number; preview: Exclude<Preview, { kind: 'none' }> };

const PREVIEW_DEBOUNCE_MS = 250;

export function BuyApiBalanceForm({
  canBuy,
  minimumCents,
}: {
  /** Whether the viewer holds the billing right the purchase asks for (the page gates it too). */
  canBuy: boolean;
  /** The smallest purchase, in cents — the shared service's own figure. */
  minimumCents: number;
}) {
  const t = useTranslations('apiKeys.buy');
  const locale = useLocale();
  const router = useRouter();
  const [amount, setAmount] = useState('');
  const [stored, setStored] = useState<StoredPreview | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [refusal, setRefusal] = useState<ApiBalanceRefusal | null>(null);
  const latest = useRef(0);

  const cents = parseUsdAmountToCents(amount);
  const belowMinimum = cents !== null && cents < minimumCents;
  const previewable = cents !== null && !belowMinimum;

  // The live preview: debounced, and a slower answer for an older amount is dropped.
  // An answer only counts for the amount it was asked for, so a changed amount is
  // `none` until its own answer arrives — no state is reset inside the effect.
  useEffect(() => {
    if (!previewable || cents === null) return;
    const request = ++latest.current;
    const timer = setTimeout(() => {
      previewApiBalancePurchase(cents)
        .then((result) => {
          if (request !== latest.current) return;
          setStored({
            forCents: cents,
            preview: result.ok
              ? {
                  kind: 'ok',
                  amountCents: result.amountCents,
                  feeCents: result.feeCents,
                  totalCents: result.totalCents,
                }
              : { kind: 'refused', reason: result.reason },
          });
        })
        .catch(() => {
          if (request === latest.current) {
            setStored({ forCents: cents, preview: { kind: 'refused', reason: 'unavailable' } });
          }
        });
    }, PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [cents, previewable]);

  const preview: Preview =
    previewable && stored && stored.forCents === cents ? stored.preview : { kind: 'none' };

  const previewRefusal = preview.kind === 'refused' ? preview.reason : null;
  const aboveMaximum = previewRefusal === 'above_maximum' || refusal === 'above_maximum';

  const fieldError = belowMinimum
    ? t('errBelowMinimum', { minimum: formatUsdCents(minimumCents, locale) })
    : aboveMaximum
      ? t('errAboveMaximum')
      : refusal === 'below_minimum'
        ? t('errBelowMinimum', { minimum: formatUsdCents(minimumCents, locale) })
        : undefined;

  // A refusal that is not about the amount is a notice above the button.
  const noticeReason: ApiBalanceRefusal | null =
    refusal && refusal !== 'above_maximum' && refusal !== 'below_minimum'
      ? refusal
      : previewRefusal && previewRefusal !== 'above_maximum' && previewRefusal !== 'below_minimum'
        ? previewRefusal
        : null;
  const noticeText =
    noticeReason === 'org_closing'
      ? t('errClosing')
      : noticeReason === 'forbidden'
        ? t('errForbidden')
        : noticeReason === 'suspended'
          ? t('errSuspended')
          : noticeReason === 'unavailable'
            ? t('errUnavailable')
            : null;

  // A purchase starts only from an amount whose fee the person has SEEN: the preview
  // must have answered for exactly this amount (a refused or unreachable preview does
  // not count), so nothing is charged on a figure the form could not show.
  const previewed = preview.kind === 'ok' && preview.amountCents === cents;
  const canSubmit =
    canBuy &&
    previewable &&
    previewed &&
    !submitting &&
    !aboveMaximum &&
    noticeReason !== 'org_closing' &&
    noticeReason !== 'forbidden';

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    // The minimum is refused here, in words, and nothing is started.
    if (!canBuy || cents === null || cents < minimumCents || !previewed || submitting) return;
    setSubmitting(true);
    setRefusal(null);
    try {
      const result = await startApiBalancePurchase(cents);
      if (result.ok) {
        // Hand the browser to Stripe's own page; the button keeps its busy state.
        window.location.assign(result.url);
        return;
      }
      setRefusal(result.reason);
      // A suspension the page did not know about: re-render it into the suspended notice.
      if (result.reason === 'suspended') router.refresh();
    } catch {
      setRefusal('unavailable');
    }
    setSubmitting(false);
  }

  return (
    <Card
      id="buy"
      data-testid="buy-api-balance"
      header={<h2 className="font-serif text-lg font-semibold text-(--el-text)">{t('title')}</h2>}
    >
      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        <FormField
          htmlFor="api-balance-amount"
          label={t('amountLabel')}
          helperText={t('amountHelper', { minimum: formatUsdCents(minimumCents, locale) })}
          error={fieldError}
        >
          <Input
            id="api-balance-amount"
            inputMode="decimal"
            autoComplete="off"
            placeholder="10.00"
            value={amount}
            disabled={!canBuy || submitting}
            onChange={(e) => {
              setAmount(e.target.value);
              setRefusal(null);
            }}
            addonStart={<span className="text-(--el-text-secondary)">$</span>}
            aria-invalid={fieldError ? true : undefined}
          />
        </FormField>

        {preview.kind === 'ok' ? (
          <dl
            aria-live="polite"
            data-testid="buy-preview"
            className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1 rounded-(--radius-card) border border-(--el-border-soft) bg-(--el-surface) px-(--spacing-control-x-12) py-(--spacing-control-y-8) font-sans text-sm"
          >
            <dt className="text-(--el-text-secondary)">{t('previewReceive')}</dt>
            <dd className="text-right tabular-nums text-(--el-text)">
              {formatUsdCents(preview.amountCents, locale)}
            </dd>
            <dt className="text-(--el-text-secondary)">{t('previewFee')}</dt>
            <dd className="text-right tabular-nums text-(--el-text)">
              {formatUsdCents(preview.feeCents, locale)}
            </dd>
            <dt className="border-t border-(--el-border-soft) pt-1 font-medium text-(--el-text)">
              {t('previewTotal')}
            </dt>
            <dd className="border-t border-(--el-border-soft) pt-1 text-right font-medium tabular-nums text-(--el-text)">
              {formatUsdCents(preview.totalCents, locale)}
            </dd>
          </dl>
        ) : null}

        {noticeText ? (
          <Notice
            tone="rose"
            role="alert"
            testId="buy-notice"
            icon={<TriangleAlert className="h-4 w-4" />}
          >
            {noticeText}
          </Notice>
        ) : null}

        <div className="flex items-center gap-3">
          <Button type="submit" variant="primary" loading={submitting} disabled={!canSubmit}>
            {submitting ? t('continuing') : t('continue')}
          </Button>
          <span className="font-sans text-xs text-(--el-text-secondary)">{t('checkoutNote')}</span>
        </div>
      </form>
    </Card>
  );
}
