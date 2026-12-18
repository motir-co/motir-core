// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import type { SelfServePurchaseDTO } from '@/lib/dto/selfServeApi';

/**
 * API keys — the two client islands (MOTIR-12940 · design/api-keys P9–P11): the buy
 * form and the purchases list. The server actions are mocked; what is proved here
 * is what the person SEES and what is NOT called — the preview comes from the
 * action (the form holds no fee rule), a purchase below the minimum never reaches
 * `startApiBalancePurchase`, every refusal is the catalogue's own sentence, and the
 * Checkout return marker is read once and stripped.
 */

const previewApiBalancePurchase = vi.hoisted(() => vi.fn());
const startApiBalancePurchase = vi.hoisted(() => vi.fn());
vi.mock('@/app/(authed)/settings/organization/api-keys/actions', () => ({
  previewApiBalancePurchase,
  startApiBalancePurchase,
}));

const refresh = vi.hoisted(() => vi.fn());
const replace = vi.hoisted(() => vi.fn());
let search = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, replace }),
  usePathname: () => '/settings/organization/api-keys',
  useSearchParams: () => new URLSearchParams(search),
}));

const { BuyApiBalanceForm } =
  await import('@/app/(authed)/settings/organization/api-keys/_components/BuyApiBalanceForm');
const { ApiBalancePurchasesList } =
  await import('@/app/(authed)/settings/organization/api-keys/_components/ApiBalancePurchasesList');
const { SELF_SERVE_MIN_PURCHASE_CENTS } = await import('@/lib/selfServeApi/fee');

const assign = vi.fn();
const realLocation = window.location;

beforeEach(() => {
  search = '';
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...realLocation, assign },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation });
});

const FEE = {
  1000: { ok: true, amountCents: 1000, feeCents: 80, totalCents: 1080 },
  10000: { ok: true, amountCents: 10000, feeCents: 550, totalCents: 10550 },
} as const;

function arrangePreview() {
  previewApiBalancePurchase.mockImplementation(async (cents: keyof typeof FEE) => {
    return FEE[cents] ?? { ok: false, reason: 'above_maximum' };
  });
}

const amountInput = () => screen.getByLabelText('Amount (US dollars)') as HTMLInputElement;
const type = (value: string) => fireEvent.change(amountInput(), { target: { value } });
const button = () => screen.getByRole('button', { name: /Continue to checkout|Opening checkout/ });

describe('BuyApiBalanceForm — the amount, fee and total before paying', () => {
  it('names the minimum the service states, not a literal of its own', () => {
    render(<BuyApiBalanceForm canBuy minimumCents={SELF_SERVE_MIN_PURCHASE_CENTS} />);
    expect(screen.getByText(/Minimum \$5\.00\. Motir adds a fee/)).toBeTruthy();
    cleanup();
    render(<BuyApiBalanceForm canBuy minimumCents={2500} />);
    expect(screen.getByText(/Minimum \$25\.00\./)).toBeTruthy();
  });

  it('shows $10.00 → fee $0.80, total $10.80 from the preview action', async () => {
    arrangePreview();
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    expect(button().hasAttribute('disabled')).toBe(true);
    type('10');
    const preview = await screen.findByTestId('buy-preview');
    expect(previewApiBalancePurchase).toHaveBeenCalledWith(1000);
    expect(preview.textContent).toContain('$10.00');
    expect(preview.textContent).toContain('$0.80');
    expect(preview.textContent).toContain('$10.80');
    expect(button().hasAttribute('disabled')).toBe(false);
  });

  it('shows $100.00 → a $5.50 fee', async () => {
    arrangePreview();
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    type('100.00');
    const preview = await screen.findByTestId('buy-preview');
    expect(within(preview).getByText('$5.50')).toBeTruthy();
    expect(within(preview).getByText('$105.50')).toBeTruthy();
  });

  it('refuses an amount below the minimum in words, asks nothing and starts nothing', async () => {
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    type('3');
    expect(screen.getByText('The smallest purchase is $5.00.')).toBeTruthy();
    expect(button().hasAttribute('disabled')).toBe(true);
    fireEvent.submit(button().closest('form')!);
    await new Promise((r) => setTimeout(r, 350));
    expect(previewApiBalancePurchase).not.toHaveBeenCalled();
    expect(startApiBalancePurchase).not.toHaveBeenCalled();
  });

  it('says an amount above one payment is too large, from the preview refusal', async () => {
    arrangePreview();
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    type('999999.99');
    expect(
      await screen.findByText('That is more than one payment can be. Enter a smaller amount.'),
    ).toBeTruthy();
    expect(button().hasAttribute('disabled')).toBe(true);
  });

  it('ignores a slower answer for an amount that has since changed', async () => {
    let release: (v: unknown) => void = () => {};
    previewApiBalancePurchase.mockImplementationOnce(() => new Promise((r) => (release = r)));
    previewApiBalancePurchase.mockImplementation(async () => FEE[10000]);
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    type('10');
    await waitFor(() => expect(previewApiBalancePurchase).toHaveBeenCalledTimes(1));
    type('100');
    await screen.findByText('$105.50');
    release(FEE[1000]);
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('$10.80')).toBeNull();
  });

  it('says so, and opens no Checkout, when the preview cannot reach the service', async () => {
    previewApiBalancePurchase.mockResolvedValue({ ok: false, reason: 'unavailable' });
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    type('10');
    const notice = await screen.findByTestId('buy-notice');
    expect(notice.textContent).toContain('Buying API balance isn’t available right now.');
    expect(screen.queryByTestId('buy-preview')).toBeNull();
    fireEvent.submit(button().closest('form')!);
    expect(startApiBalancePurchase).not.toHaveBeenCalled();
  });

  it('a thrown preview is the same unavailable notice', async () => {
    previewApiBalancePurchase.mockRejectedValue(new Error('network'));
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    type('10');
    expect((await screen.findByTestId('buy-notice')).textContent).toContain('isn’t available');
  });

  it('Continue starts the purchase for the typed amount and hands the browser to Checkout', async () => {
    arrangePreview();
    startApiBalancePurchase.mockResolvedValue({
      ok: true,
      url: 'https://checkout.stripe.test/c/1',
    });
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    type('10');
    await screen.findByTestId('buy-preview');
    fireEvent.click(button());
    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://checkout.stripe.test/c/1'));
    expect(startApiBalancePurchase).toHaveBeenCalledWith(1000);
    expect(screen.getByRole('button', { name: /Opening checkout/ })).toBeTruthy();
  });

  it.each([
    ['org_closing', 'This organization is closing, so API balance can’t be bought.'],
    ['forbidden', 'Only organization owners and admins can buy API balance.'],
    ['unavailable', 'Buying API balance isn’t available right now. Nothing was charged.'],
  ])('says `%s` in the catalogue’s own words and keeps the form usable', async (reason, text) => {
    arrangePreview();
    startApiBalancePurchase.mockResolvedValue({ ok: false, reason });
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    type('10');
    await screen.findByTestId('buy-preview');
    fireEvent.click(button());
    expect((await screen.findByTestId('buy-notice')).textContent).toContain(text);
    expect(assign).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText('Opening checkout…')).toBeNull());
  });

  it('a refusal for the amount itself lands under the field', async () => {
    arrangePreview();
    startApiBalancePurchase.mockResolvedValue({ ok: false, reason: 'above_maximum' });
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    type('10');
    await screen.findByTestId('buy-preview');
    fireEvent.click(button());
    expect(
      await screen.findByText('That is more than one payment can be. Enter a smaller amount.'),
    ).toBeTruthy();
    startApiBalancePurchase.mockResolvedValue({ ok: false, reason: 'below_minimum' });
    type('10.00');
    fireEvent.click(button());
    expect(await screen.findByText('The smallest purchase is $5.00.')).toBeTruthy();
  });

  it('a suspension the page did not know about re-renders the page', async () => {
    arrangePreview();
    startApiBalancePurchase.mockResolvedValue({ ok: false, reason: 'suspended' });
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    type('10');
    await screen.findByTestId('buy-preview');
    fireEvent.click(button());
    expect((await screen.findByTestId('buy-notice')).textContent).toContain('suspended');
    expect(refresh).toHaveBeenCalled();
  });

  it('a thrown start is the unavailable notice, and the person can try again', async () => {
    arrangePreview();
    startApiBalancePurchase.mockRejectedValue(new Error('network'));
    render(<BuyApiBalanceForm canBuy minimumCents={500} />);
    type('10');
    await screen.findByTestId('buy-preview');
    fireEvent.click(button());
    expect((await screen.findByTestId('buy-notice')).textContent).toContain('isn’t available');
    await waitFor(() => expect(button().hasAttribute('disabled')).toBe(false));
  });

  it('a viewer without the right can type nothing and start nothing', () => {
    render(<BuyApiBalanceForm canBuy={false} minimumCents={500} />);
    expect(amountInput().disabled).toBe(true);
    expect(button().hasAttribute('disabled')).toBe(true);
    fireEvent.submit(button().closest('form')!);
    expect(startApiBalancePurchase).not.toHaveBeenCalled();
  });

  it.each(['abc', '1.234', ''])(
    'treats %j as no amount: no preview, no error, no start',
    async (text) => {
      render(<BuyApiBalanceForm canBuy minimumCents={500} />);
      type(text);
      expect(button().hasAttribute('disabled')).toBe(true);
      expect(screen.queryByText('The smallest purchase is $5.00.')).toBeNull();
      await new Promise((r) => setTimeout(r, 300));
      expect(previewApiBalancePurchase).not.toHaveBeenCalled();
    },
  );
});

const row = (over: Partial<SelfServePurchaseDTO>): SelfServePurchaseDTO => ({
  id: 'p',
  amountCents: 1000,
  feeCents: 80,
  totalCents: 1080,
  status: 'open',
  createdAt: '2026-12-17T10:00:00.000Z',
  paidAt: null,
  ...over,
});

describe('ApiBalancePurchasesList', () => {
  it('renders one row per purchase with amount, fee, total, status and dates', () => {
    render(
      <ApiBalancePurchasesList
        hasMore={false}
        purchases={[
          row({ id: 'a', status: 'open' }),
          row({
            id: 'b',
            status: 'paid',
            amountCents: 10_000,
            feeCents: 550,
            totalCents: 10_550,
            createdAt: '2026-12-12T10:00:00.000Z',
            paidAt: '2026-12-12T10:05:00.000Z',
          }),
          row({ id: 'c', status: 'expired', createdAt: '2026-11-02T10:00:00.000Z' }),
        ]}
      />,
    );
    const rows = screen.getAllByTestId('purchase-row');
    expect(rows).toHaveLength(3);
    expect(rows[0]!.textContent).toContain('Dec 17, 2026');
    expect(rows[0]!.textContent).toContain('$10.00');
    expect(rows[0]!.textContent).toContain('$0.80');
    expect(rows[0]!.textContent).toContain('$10.80');
    // Open reads as Pending, with no paid date.
    expect(within(rows[0]!).getByText('Pending')).toBeTruthy();
    expect(rows[0]!.querySelectorAll('td')[5]!.textContent).toBe('—');
    // Paid reads as Paid, with its paid date.
    expect(within(rows[1]!).getByText('Paid')).toBeTruthy();
    expect(rows[1]!.querySelectorAll('td')[5]!.textContent).toBe('Dec 12, 2026');
    expect(rows[1]!.textContent).toContain('$105.50');
    // Expired reads as Expired.
    expect(within(rows[2]!).getByText('Expired')).toBeTruthy();
  });

  it('an unparsable date is a dash, never "Invalid Date"', () => {
    render(
      <ApiBalancePurchasesList hasMore={false} purchases={[row({ createdAt: 'not a date' })]} />,
    );
    expect(screen.getByTestId('purchase-row').querySelectorAll('td')[0]!.textContent).toBe('—');
  });

  it('an org with no purchases sees the empty state, pointing at the buy form', () => {
    render(<ApiBalancePurchasesList hasMore={false} purchases={[]} />);
    expect(screen.getByText('No purchases yet')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Buy API balance' }).getAttribute('href')).toBe('#buy');
  });

  it('a failed read is the error state with a retry — never the empty one', () => {
    render(<ApiBalancePurchasesList hasMore={false} purchases={null} />);
    expect(screen.getByText('Your purchases couldn’t be loaded')).toBeTruthy();
    expect(screen.queryByText('No purchases yet')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /try again|retry/i }));
    expect(refresh).toHaveBeenCalled();
  });

  it('Load more asks the page for twenty more rows', () => {
    render(
      <ApiBalancePurchasesList
        hasMore
        purchases={Array.from({ length: 20 }, (_, i) => row({ id: `p${i}` }))}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(replace).toHaveBeenCalledWith('/settings/organization/api-keys?purchases=40', {
      scroll: false,
    });
  });

  it('no Load more button when nothing is left', () => {
    render(<ApiBalancePurchasesList hasMore={false} purchases={[row({})]} />);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  });

  describe('the Checkout return marker', () => {
    it('shows the pending note, re-reads, and strips the marker from the address', async () => {
      search = 'checkout=success';
      render(<ApiBalancePurchasesList hasMore={false} purchases={[row({})]} />);
      expect((await screen.findByTestId('purchases-pending-note')).textContent).toContain(
        'Your payment is being confirmed.',
      );
      expect(replace).toHaveBeenCalledWith('/settings/organization/api-keys', { scroll: false });
    });

    it('keeps the other query values when it strips the marker', async () => {
      search = 'purchases=40&checkout=success';
      render(<ApiBalancePurchasesList hasMore={false} purchases={[row({})]} />);
      await waitFor(() =>
        expect(replace).toHaveBeenCalledWith('/settings/organization/api-keys?purchases=40', {
          scroll: false,
        }),
      );
    });

    it('a cancelled Checkout strips the marker and says nothing', async () => {
      search = 'checkout=cancel';
      render(<ApiBalancePurchasesList hasMore={false} purchases={[row({})]} />);
      await waitFor(() =>
        expect(replace).toHaveBeenCalledWith('/settings/organization/api-keys', { scroll: false }),
      );
      expect(screen.queryByTestId('purchases-pending-note')).toBeNull();
    });

    it('no marker, no note and no navigation', () => {
      render(<ApiBalancePurchasesList hasMore={false} purchases={[row({})]} />);
      expect(screen.queryByTestId('purchases-pending-note')).toBeNull();
      expect(replace).not.toHaveBeenCalled();
    });

    it('an unknown marker value is left alone', () => {
      search = 'checkout=banana';
      render(<ApiBalancePurchasesList hasMore={false} purchases={[row({})]} />);
      expect(replace).not.toHaveBeenCalled();
    });
  });
});
