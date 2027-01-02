// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import en from '@/messages/en.json';
import { PreviewStep } from '@/app/(onboarding)/onboarding/import/_components/PreviewStep';
import {
  preview,
  type PlanRow,
  type PreviewResult,
  type IssueReason,
} from '@/app/(onboarding)/onboarding/import/_components/importClient';

// The preview names what the source could not give (MOTIR-13865): how many
// issues, which ones, and why — before Confirm, not as failures after it.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function planRow(n: number, plan: PlanRow['plan'] = 'create'): PlanRow {
  return {
    externalId: `ACME-${n}`,
    plan,
    title: `Issue ${n}`,
    kind: 'task',
    warnings: [],
    existingWorkItemId: null,
  };
}

function renderStep(rows: PlanRow[], unread: IssueReason[]) {
  const counts = { create: 0, update: 0, skip: 0 };
  for (const row of rows) counts[row.plan] += 1;
  const result: PreviewResult = { rows, counts, unread };
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <PreviewStep result={result} busy={false} onBack={() => {}} onConfirm={() => {}} />
    </NextIntlClientProvider>,
  );
}

const REFUSED: IssueReason = { externalId: 'PAY-7', message: 'comment thread refused' };

describe('PreviewStep — issues that could not be read', () => {
  it('says how many, which ones and why, and leaves them out of Confirm', () => {
    renderStep([planRow(1)], [REFUSED, { externalId: null, message: 'map failed' }]);

    const region = screen.getByRole('region', { name: '2 issues could not be read' });
    expect(region.textContent).toContain('They will not be imported.');
    const [, first, second] = within(region).getAllByRole('row');
    expect(first!.textContent).toBe('PAY-7comment thread refused');
    expect(second!.textContent).toBe('No IDmap failed');
    expect(screen.getByRole('button', { name: 'Confirm & import 1 issue' })).toBeTruthy();
  });

  it('shows no such section when everything was read', () => {
    renderStep([planRow(1)], []);
    expect(screen.queryByRole('region')).toBeNull();
  });

  it('does not say "No issues found" when the only issues are unreadable', () => {
    renderStep([], [REFUSED]);
    expect(screen.queryByText('No issues found')).toBeNull();
    expect(screen.getByRole('region', { name: '1 issue could not be read' })).toBeTruthy();
    expect(screen.getAllByRole('table')).toHaveLength(1);
    expect((screen.getByRole('button', { name: /^Confirm/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('still says "No issues found" for a source with none', () => {
    renderStep([], []);
    expect(screen.getByText('No issues found')).toBeTruthy();
  });

  it('does not claim every issue is already imported while one is unread', () => {
    renderStep([planRow(1, 'update')], [REFUSED]);
    expect(screen.queryByText(/Every issue is already imported/)).toBeNull();
    cleanup();
    renderStep([planRow(1, 'update')], []);
    expect(screen.getByText(/Every issue is already imported/)).toBeTruthy();
  });

  it('pages the unread list and the plan separately', () => {
    const rows = Array.from({ length: 30 }, (_, i) => planRow(i + 1));
    const unread = Array.from({ length: 26 }, (_, i) => ({
      externalId: `BAD-${i + 1}`,
      message: 'map failed',
    }));
    renderStep(rows, unread);
    const region = screen.getByRole('region');
    expect(within(region).queryByText('BAD-26')).toBeNull();

    fireEvent.click(within(region).getByRole('button', { name: 'Next page' }));
    expect(within(region).getByText('BAD-26')).toBeTruthy();
    expect(region.textContent).toContain('Showing 26–26 of 26');
    expect(screen.getByText('ACME-1')).toBeTruthy(); // the plan stayed on its first page

    fireEvent.click(within(region).getByRole('button', { name: 'Previous page' }));
    expect(within(region).getByText('BAD-1')).toBeTruthy();
  });
});

describe('importClient.preview', () => {
  it('carries the unread issues from the route to the step', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({
        rows: [],
        counts: { create: 0, update: 0, skip: 0 },
        unread: [REFUSED],
      }),
    );
    const result = await preview('imp_1', {} as never, {} as never);
    expect(result.unread).toEqual([REFUSED]);
  });
});
