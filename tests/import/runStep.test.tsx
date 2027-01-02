// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import en from '@/messages/en.json';
import { RunStep } from '@/app/(onboarding)/onboarding/import/_components/RunStep';
import type {
  ConnectionConfig,
  Mapping,
  RunProgress,
} from '@/app/(onboarding)/onboarding/import/_components/importClient';

// A finished run names the issues the source gave incomplete (MOTIR-13865):
// they are not failures, and nothing else on the screen mentions them.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Item = Extract<RunProgress, { type: 'item' }>;

function item(externalId: string, extra: Partial<Item> = {}): Item {
  return { type: 'item', externalId, plan: 'create', workItemKey: null, warnings: [], ...extra };
}

/** The run route's answer: a line per issue, then the summary. */
function finishedRun(items: Item[], failed = 0): Response {
  const counts = { created: items.length - failed, updated: 0, skipped: 0, failed };
  const status = failed > 0 ? 'partially_failed' : 'succeeded';
  const lines = [...items, { type: 'summary', counts, status }];
  return new Response(lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
}

/** An answer whose connection is cut after these issues. */
function cutRun(items: Item[]): Response {
  const lines = items.map((l) => `${JSON.stringify(l)}\n`).join('');
  return new Response(
    new ReadableStream(
      {
        start: (controller) => controller.enqueue(new TextEncoder().encode(lines)),
        pull: (controller) => controller.error(new Error('cut')),
      },
      { highWaterMark: 1 },
    ),
  );
}

/** Render the step against one answer per attempt; the last one repeats. */
function renderAttempts(...attempts: Array<() => Response>) {
  let attempt = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => attempts[Math.min(attempt++, attempts.length - 1)]!()),
  );
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <RunStep
        importId="imp-1"
        connection={{} as ConnectionConfig}
        mapping={{} as Mapping}
        project={{ id: 'p1', name: 'Pay' }}
        confirmCount={1}
      />
    </NextIntlClientProvider>,
  );
}

function renderRun(items: Item[], failed = 0) {
  renderAttempts(() => finishedRun(items, failed));
}

describe('RunStep: issues that arrived incomplete', () => {
  it('names each one with the reason when the run succeeded', async () => {
    renderRun([item('PAY-1'), item('PAY-2', { notes: ['comments unavailable: 502', 'no title'] })]);

    const section = await screen.findByRole('region', { name: '1 issue arrived incomplete' });
    expect(within(section).getByText('PAY-2')).toBeTruthy();
    expect(within(section).getByText('comments unavailable: 502; no title')).toBeTruthy();
    expect(within(section).queryByText('PAY-1')).toBeNull();
    expect(screen.getByText('Imported 2 issues into Pay')).toBeTruthy();
  });

  it('names them beside a partial failure, and leaves out the issue that failed', async () => {
    renderRun(
      [
        item('PAY-1', { notes: ['comments unavailable'] }),
        item('PAY-2', { notes: ['comments unavailable'], error: 'boom' }),
      ],
      1,
    );

    const section = await screen.findByRole('region', { name: '1 issue arrived incomplete' });
    expect(within(section).getByText('PAY-1')).toBeTruthy();
    expect(within(section).queryByText('PAY-2')).toBeNull();
  });

  it('starts the list again on a retry', async () => {
    renderRun([item('PAY-1', { notes: ['no title'] }), item('PAY-2', { error: 'boom' })], 1);
    await screen.findByText('PAY-1');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    const section = await screen.findByRole('region', { name: '1 issue arrived incomplete' });
    expect(within(section).getAllByText('PAY-1')).toHaveLength(1);
  });

  // MOTIR-13886: an attempt that was cut off never listed its incomplete issues,
  // so the attempt after it has to.
  it('names an issue still incomplete after a retry of a run that was cut off', async () => {
    const notes = ['comments unavailable: 502'];
    renderAttempts(
      () => cutRun([item('PAY-1', { notes })]),
      () => finishedRun([item('PAY-1', { plan: 'skip', notes })]),
    );
    await screen.findByText('Import failed');

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    const section = await screen.findByRole('region', { name: '1 issue arrived incomplete' });
    expect(within(section).getAllByText('PAY-1')).toHaveLength(1);
  });

  it('says nothing when every issue arrived whole', async () => {
    renderRun([item('PAY-1', { warnings: ['no status match'] })]);

    await screen.findByText('Imported 1 issue into Pay');
    expect(screen.queryByText(/arrived incomplete/)).toBeNull();
  });
});
