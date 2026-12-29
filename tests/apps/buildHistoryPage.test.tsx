// @vitest-environment happy-dom
// MOTIR-13586 — the Change history list and the Build history page's read error.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { ChangeHistoryEntryDTO, ChangeHistoryPageDTO } from '@/lib/dto/directChange';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { renderWithIntl } from '../helpers/renderWithIntl';

const stubs = vi.hoisted(() => ({ refresh: vi.fn(), readPage: vi.fn() }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: stubs.refresh }),
}));
vi.mock('@/app/(authed)/apps/_actions', () => ({
  readBuildHistoryPageAction: stubs.readPage,
}));

import { BuildHistoryReadError } from '@/app/(authed)/apps/history/_components/BuildHistoryReadError';
import {
  ChangeHistoryList,
  outcomeOf,
} from '@/app/(authed)/apps/history/_components/ChangeHistoryList';

const copy = en.apps.history;

beforeEach(() => vi.resetAllMocks());
afterEach(() => cleanup());

let n = 0;
const change = (over: Partial<ChangeHistoryEntryDTO> = {}): ChangeHistoryEntryDTO => ({
  kind: 'change',
  id: `change-${++n}`,
  requestedByUserId: 'user-1',
  requestedByName: 'Dana',
  changeText: `Change ${n}`,
  at: new Date('2026-12-20T09:30:00.000Z'),
  outcome: 'live',
  creditsSpent: 41,
  ...over,
});
const build = (over: Partial<ChangeHistoryEntryDTO> = {}): ChangeHistoryEntryDTO => ({
  kind: 'build',
  id: 'build-1',
  requestedByUserId: 'user-1',
  requestedByName: 'Dana',
  changeText: null,
  at: new Date('2026-12-01T08:00:00.000Z'),
  outcome: null,
  creditsSpent: null,
  ...over,
});
const page = (
  entries: ChangeHistoryEntryDTO[],
  nextCursor: string | null = null,
): ChangeHistoryPageDTO => ({ entries, hasMore: nextCursor !== null, nextCursor });

const show = (first: ChangeHistoryPageDTO, intl = {}) =>
  renderWithIntl(<ChangeHistoryList first={first} />, { ...intl, timeZone: 'UTC' } as never);
const rows = () => screen.queryAllByRole('listitem');
const more = () =>
  screen.queryByRole('button', { name: copy.showMore }) as HTMLButtonElement | null;
const press = (button: HTMLElement) => act(async () => void fireEvent.click(button));

describe('the Change history', () => {
  it('is a labelled section, and says so when there is nothing yet', () => {
    show(page([]));
    const section = screen.getByTestId('change-history');
    expect(section.tagName).toBe('SECTION');
    const label = document.getElementById(section.getAttribute('aria-labelledby')!)!;
    expect(label.textContent).toBe(copy.listLabel);
    expect(screen.getByText(copy.empty)).toBeTruthy();
    expect(rows()).toHaveLength(0);
    expect(more()).toBeNull();
    expect(screen.queryByText(copy.endOfList)).toBeNull();
  });

  it('shows the first build alone with the line that no change was asked for yet', () => {
    show(page([build()]));
    expect(rows()).toHaveLength(1);
    expect(within(rows()[0]!).getByText(copy.outcome.buildLive)).toBeTruthy();
    expect(within(rows()[0]!).getByText('Dana')).toBeTruthy();
    expect(screen.getByText(copy.emptyChanges)).toBeTruthy();
    expect(screen.queryByText(copy.empty)).toBeNull();
    expect(screen.queryByText(copy.endOfList)).toBeNull();
  });

  it('draws each entry with who, what, when, how it ended and what it cost, in the read’s order', () => {
    const entries = [
      change({ changeText: 'Add a fee.', outcome: null, creditsSpent: null }),
      change({ changeText: 'Add a due date.', outcome: 'live', creditsSpent: 41 }),
      change({ changeText: 'Rename a screen.', outcome: 'failed', creditsSpent: 23 }),
      change({ changeText: 'Take payments.', outcome: 'refused', creditsSpent: null }),
      change({
        changeText: 'Add a report.',
        outcome: 'stopped_for_no_credit',
        creditsSpent: 18,
        requestedByName: null,
      }),
      build(),
    ];
    show(page(entries));
    expect(rows().map((row) => row.getAttribute('data-entry'))).toEqual([
      'change',
      'change',
      'change',
      'change',
      'change',
      'build',
    ]);
    const labels = rows().map((row) => {
      const what = row.querySelector('p')!.textContent;
      const pill = [
        copy.outcome.changeLive,
        copy.outcome.failed,
        copy.outcome.refused,
        copy.outcome.stopped,
        copy.outcome.buildLive,
      ].find((label) => within(row).queryByText(label));
      return [what, pill ?? null, row.querySelector('[data-credits]')?.textContent ?? null];
    });
    expect(labels.slice(0, 5)).toEqual([
      // Still running, or going online: no outcome is claimed for it.
      ['Add a fee.', null, null],
      ['Add a due date.', copy.outcome.changeLive, '41 credits'],
      ['Rename a screen.', copy.outcome.failed, '23 credits'],
      ['Take payments.', copy.outcome.refused, null],
      ['Add a report.', copy.outcome.stopped, '18 credits'],
    ]);
    expect(labels[5]![1]).toBe(copy.outcome.buildLive);
    // A person who is gone leaves no name; the time is machine-readable.
    expect(rows()[4]!.querySelector('[data-who]')).toBeNull();
    expect(rows()[1]!.querySelector('time')!.getAttribute('datetime')).toBe(
      '2026-12-20T09:30:00.000Z',
    );
    expect(rows()[1]!.querySelector('time')!.textContent).toContain('2026');
    // The last page: no Show more, and the end line.
    expect(more()).toBeNull();
    expect(screen.getByText(copy.endOfList)).toBeTruthy();
    expect(screen.queryByText(copy.emptyChanges)).toBeNull();
  });

  it('maps every outcome the read can answer, and none for one it does not know', () => {
    expect(outcomeOf(build())?.key).toBe('buildLive');
    expect(outcomeOf(change({ outcome: 'live' }))?.key).toBe('changeLive');
    // One label for both stops: at a person's request, and for no credit.
    for (const outcome of ['stopped', 'stopped_for_no_credit'] as const) {
      expect(outcomeOf(change({ outcome }))).toEqual({ key: 'stopped', severity: 'warning' });
    }
    expect(outcomeOf(change({ outcome: null }))).toBeNull();
    expect(outcomeOf(change({ outcome: 'later' as never }))).toBeNull();
  });

  it('appends the next page on Show more, sending only the cursor, one press at a time', async () => {
    let answer!: (value: unknown) => void;
    stubs.readPage.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const shown = change({ changeText: 'Newest.' });
    show(page([shown], 'cursor-1'));
    expect(screen.queryByText(copy.endOfList)).toBeNull();
    await press(more()!);
    expect(more()!.disabled).toBe(true);
    fireEvent.click(more()!);
    expect(stubs.readPage.mock.calls).toEqual([['cursor-1']]);

    // An entry the first page already showed is not drawn twice.
    await act(async () =>
      answer({ ok: true, page: page([shown, change({ changeText: 'Older.' })], 'cursor-2') }),
    );
    expect(rows().map((row) => row.querySelector('p')!.textContent)).toEqual(['Newest.', 'Older.']);
    expect(more()!.disabled).toBe(false);

    stubs.readPage.mockResolvedValue({ ok: true, page: page([build()]) });
    await press(more()!);
    expect(stubs.readPage.mock.calls[1]).toEqual(['cursor-2']);
    expect(rows()).toHaveLength(3);
    expect(more()).toBeNull();
    expect(screen.getByText(copy.endOfList)).toBeTruthy();
  });

  it.each([
    ['a typed failure', () => Promise.resolve({ ok: false, code: 'FAILED' })],
    ['a call that did not go through', () => Promise.reject(new Error('network'))],
  ])('keeps the rows shown and offers Try again after %s', async (_name, fail) => {
    stubs.readPage.mockImplementationOnce(fail);
    show(page([change({ changeText: 'Newest.' })], 'cursor-1'));
    await press(more()!);
    expect(rows()).toHaveLength(1);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(copy.loadError.title);
    expect(screen.queryByText(copy.empty)).toBeNull();
    expect(more()).toBeNull();

    stubs.readPage.mockResolvedValue({ ok: true, page: page([build()]) });
    await press(within(alert).getByRole('button', { name: copy.loadError.retry }));
    expect(stubs.readPage.mock.calls).toEqual([['cursor-1'], ['cursor-1']]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it('renders in Chinese from the zh catalogue', () => {
    show(page([change({ outcome: 'failed', creditsSpent: 23 }), build()]), {
      locale: 'zh',
      messages: zh,
    });
    const z = zh.apps.history;
    expect(screen.getByText(z.outcome.failed)).toBeTruthy();
    expect(screen.getByText(z.outcome.buildLive)).toBeTruthy();
    expect(screen.getByText(z.endOfList)).toBeTruthy();
    expect(rows()[0]!.querySelector('[data-credits]')!.textContent).toBe('23 额度');
    expect(screen.queryByText(copy.outcome.failed)).toBeNull();
  });
});

describe('the read error', () => {
  it('says the history could not be loaded, and reads the page again on Try again', async () => {
    renderWithIntl(<BuildHistoryReadError />);
    expect(screen.getByText(copy.loadError.title)).toBeTruthy();
    expect(screen.getByText(copy.loadError.body)).toBeTruthy();
    expect(screen.queryByText(copy.empty)).toBeNull();
    await press(screen.getByRole('button', { name: copy.loadError.retry }));
    expect(stubs.refresh).toHaveBeenCalledTimes(1);
  });
});
