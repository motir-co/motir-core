// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';

/**
 * API keys — the usage view's client section (MOTIR-12942 · design/api-keys P16). The
 * server action is mocked; what is proved is what the person SEES: the service's own
 * figures formatted (never re-derived), "no usage" / "spend could not be read" / "the
 * read failed" as three different states, the inline range refusals that send no read,
 * and a superseded response being discarded.
 */

const load = vi.hoisted(() => vi.fn());
vi.mock('@/app/(authed)/settings/organization/api-keys/usageActions', () => ({
  loadSelfServeUsage: load,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the usage section', () => {
  const figures = {
    status: 'figures' as const,
    totals: { costMicroUsd: 4_530_000, calls: 1330 },
    keys: [
      { keyId: '7', name: 'ci-bot', prefix: 'sk-Ab3dE', costMicroUsd: 4_100_000, calls: 1204 },
      { keyId: '4821', name: null, prefix: null, costMicroUsd: 430_000, calls: 126 },
    ],
    models: [
      { model: 'm-large', costMicroUsd: 3_600_000, calls: 402 },
      { model: 'm-small', costMicroUsd: 930_000, calls: 928 },
    ],
  };
  const OPENING = { start: '2026-11-18', end: '2026-12-17' };

  async function section(first: unknown = figures) {
    load.mockResolvedValue(first);
    const { SelfServeUsageSection } =
      await import('@/app/(authed)/settings/organization/api-keys/_components/SelfServeUsageSection');
    const view = render(<SelfServeUsageSection initialRange={OPENING} />);
    return view;
  }
  const start = () => screen.getByLabelText('Start date') as HTMLInputElement;
  const end = () => screen.getByLabelText('End date') as HTMLInputElement;
  const apply = () => fireEvent.click(screen.getByRole('button', { name: 'Apply' }));

  it('opens on the last 30 days and reads that window once', async () => {
    await section();
    expect(start().value).toBe('2026-11-18');
    expect(end().value).toBe('2026-12-17');
    await screen.findByTestId('usage-figures');
    expect(load).toHaveBeenCalledTimes(1);
    expect(load).toHaveBeenCalledWith(OPENING);
  });

  it('shows the service’s dollars per key, per model and in total — formatted, not summed', async () => {
    await section();
    await screen.findByTestId('usage-figures');
    const rows = screen.getAllByTestId('usage-key-row');
    expect(within(rows[0]!).getByText('ci-bot')).toBeTruthy();
    expect(within(rows[0]!).getByText('sk-Ab3dE')).toBeTruthy();
    expect(within(rows[0]!).getByText('$4.10')).toBeTruthy();
    expect(within(rows[0]!).getByText('1,204')).toBeTruthy();
    // a key the list no longer holds reads as a revoked key, never the bare id
    expect(within(rows[1]!).getByText(/Key 4821/)).toBeTruthy();
    expect(within(rows[1]!).getByText('Revoked')).toBeTruthy();
    expect(within(rows[1]!).queryByText('4821')).toBeNull();
    expect(screen.getByTestId('usage-total-spend').textContent).toBe('$4.53');
    expect(screen.getByTestId('usage-total-calls').textContent).toBe('1,330');
    const models = screen.getAllByTestId('usage-model-row');
    expect(within(models[0]!).getByText('$3.60')).toBeTruthy();
    // the figures are not re-derived: a total that is NOT the rows' sum is shown as given
    cleanup();
    await section({ ...figures, totals: { costMicroUsd: 9_990_000, calls: 5 } });
    await screen.findByTestId('usage-figures');
    expect(screen.getByTestId('usage-total-spend').textContent).toBe('$9.99');
  });

  it('shows sub-cent spend rather than rounding it to $0.00', async () => {
    await section({
      ...figures,
      keys: [{ keyId: '7', name: 'k', prefix: null, costMicroUsd: 3_100, calls: 1 }],
      models: [],
    });
    await screen.findByTestId('usage-figures');
    expect(screen.getByText('$0.0031')).toBeTruthy();
  });

  it('announces loading, and shows a skeleton — not zero, not empty — until the first answer', async () => {
    let resolve!: (v: unknown) => void;
    load.mockReturnValue(new Promise((r) => (resolve = r)));
    const { SelfServeUsageSection } =
      await import('@/app/(authed)/settings/organization/api-keys/_components/SelfServeUsageSection');
    render(<SelfServeUsageSection initialRange={OPENING} />);
    expect(screen.getByTestId('usage-loading')).toBeTruthy();
    expect(screen.getByTestId('usage-live').textContent).toBe('Loading usage');
    expect(screen.queryByTestId('usage-empty')).toBeNull();
    expect(screen.queryByText('$0.00')).toBeNull();
    await act(async () => resolve(figures));
    expect(screen.getByTestId('usage-live').textContent).toBe('');
  });

  it('renders the empty state — and only it — for a window with no usage', async () => {
    await section({ status: 'empty' });
    expect(await screen.findByText('No usage in this range')).toBeTruthy();
    expect(screen.queryByTestId('usage-error')).toBeNull();
    expect(screen.queryByTestId('usage-unavailable')).toBeNull();
    expect(screen.queryByText('$0.00')).toBeNull();
  });

  it('renders spend that could not be read as its own state, never empty and never $0.00', async () => {
    await section({ status: 'unavailable' });
    expect(await screen.findByText('Usage isn’t available right now')).toBeTruthy();
    expect(screen.queryByText('No usage in this range')).toBeNull();
    expect(screen.queryByText('$0.00')).toBeNull();
  });

  it('renders a failed read as an error with a retry that re-reads the selected window', async () => {
    await section({ status: 'error' });
    expect(await screen.findByText('Usage couldn’t be loaded')).toBeTruthy();
    expect(screen.queryByTestId('usage-figures')).toBeNull();
    load.mockResolvedValue(figures);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByTestId('usage-figures');
    expect(load).toHaveBeenLastCalledWith(OPENING);
  });

  it.each([
    ['forbidden', 'Only organization owners and admins can see usage.'],
    ['suspended', 'This organization is suspended, so usage isn’t shown.'],
    ['unavailable', 'Usage isn’t available on this deployment.'],
  ])('a `%s` refusal carries no figures', async (reason, text) => {
    await section({ status: 'refused', reason });
    expect((await screen.findByTestId('usage-refused')).textContent).toBe(text);
    expect(screen.queryByTestId('usage-figures')).toBeNull();
  });

  it('reads the chosen window on Apply', async () => {
    await section();
    await screen.findByTestId('usage-figures');
    fireEvent.change(start(), { target: { value: '2026-12-01' } });
    fireEvent.change(end(), { target: { value: '2026-12-10' } });
    load.mockResolvedValue({ status: 'empty' });
    apply();
    await screen.findByText('No usage in this range');
    expect(load).toHaveBeenLastCalledWith({ start: '2026-12-01', end: '2026-12-10' });
  });

  it('keeps the figures on screen, dimmed, while the next window loads', async () => {
    await section();
    await screen.findByTestId('usage-figures');
    let resolve!: (v: unknown) => void;
    load.mockReturnValue(new Promise((r) => (resolve = r)));
    fireEvent.change(end(), { target: { value: '2026-12-10' } });
    apply();
    const figs = await screen.findByTestId('usage-figures');
    expect(figs.getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByTestId('usage-empty')).toBeNull();
    await act(async () => resolve({ status: 'empty' }));
    expect(await screen.findByText('No usage in this range')).toBeTruthy();
  });

  it('discards a response for a window the person has already moved past', async () => {
    await section();
    await screen.findByTestId('usage-figures');
    const pending: Array<(v: unknown) => void> = [];
    load.mockImplementation(() => new Promise((r) => pending.push(r)));
    fireEvent.change(end(), { target: { value: '2026-12-10' } });
    apply();
    fireEvent.change(end(), { target: { value: '2026-12-05' } });
    // the button is busy while a read is in flight; Enter in a field still submits
    fireEvent.submit(start().closest('form')!);
    // the SECOND answer arrives first, then the stale FIRST one
    await act(async () => pending[1]!({ status: 'empty' }));
    await act(async () => pending[0]!({ status: 'unavailable' }));
    expect(screen.getByText('No usage in this range')).toBeTruthy();
    expect(screen.queryByText('Usage isn’t available right now')).toBeNull();
  });

  it.each([
    [{ start: '2025-01-01', end: '2026-12-17' }, 'A range can cover at most 366 days.'],
    [
      { start: '2026-12-10', end: '2026-12-01' },
      'The start date must be on or before the end date.',
    ],
    [{ start: '2026-12-10', end: '2099-01-05' }, 'The end date can’t be after today.'],
    [{ start: '', end: '2026-12-01' }, 'Enter both a start date and an end date.'],
  ])('refuses %j inline, sends no read and leaves the figures in place', async (range, message) => {
    await section();
    await screen.findByTestId('usage-figures');
    load.mockClear();
    fireEvent.change(start(), { target: { value: range.start } });
    fireEvent.change(end(), { target: { value: range.end } });
    apply();
    expect(screen.getByText(message)).toBeTruthy();
    expect(load).not.toHaveBeenCalled();
    expect(screen.getByTestId('usage-figures')).toBeTruthy();
    expect(screen.queryByTestId('usage-empty')).toBeNull();
  });

  it('clears a refusal once a valid range is applied', async () => {
    await section();
    await screen.findByTestId('usage-figures');
    fireEvent.change(end(), { target: { value: '2099-01-05' } });
    apply();
    expect(screen.getByText('The end date can’t be after today.')).toBeTruthy();
    fireEvent.change(end(), { target: { value: '2026-12-10' } });
    load.mockResolvedValue(figures);
    apply();
    await waitFor(() =>
      expect(screen.queryByText('The end date can’t be after today.')).toBeNull(),
    );
  });

  it('shows the server’s own refusal of a range the browser let through', async () => {
    await section();
    await screen.findByTestId('usage-figures');
    load.mockResolvedValue({ status: 'range_refused', reason: 'tooLong' });
    fireEvent.change(end(), { target: { value: '2026-12-10' } });
    apply();
    expect(await screen.findByText('A range can cover at most 366 days.')).toBeTruthy();
    expect(screen.getByTestId('usage-figures')).toBeTruthy();
  });

  it('treats a thrown action as a failed read', async () => {
    load.mockRejectedValue(new Error('network'));
    const { SelfServeUsageSection } =
      await import('@/app/(authed)/settings/organization/api-keys/_components/SelfServeUsageSection');
    render(<SelfServeUsageSection initialRange={OPENING} />);
    expect(await screen.findByText('Usage couldn’t be loaded')).toBeTruthy();
  });
});
