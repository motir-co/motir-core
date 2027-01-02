// @vitest-environment happy-dom
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import en from '@/messages/en.json';
import { RunStep } from '@/app/(onboarding)/onboarding/import/_components/RunStep';
import { ImportWizard } from '@/app/(onboarding)/onboarding/import/_components/ImportWizard';
import { IMPORT_RUN_POLL_MS } from '@/app/(onboarding)/onboarding/import/_components/useImportRun';
import type {
  ConnectionConfig,
  ImportState,
  Mapping,
} from '@/app/(onboarding)/onboarding/import/_components/importClient';

// The run step starts an import and then only reads it: the import belongs to its
// background job (MOTIR-13898). The server is a script of answers, one per read.

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Patch = Partial<Omit<ImportState, 'counts' | 'progress'>> & {
  counts?: Partial<ImportState['counts']>;
  progress?: Partial<ImportState['progress']>;
};

function state(patch: Patch = {}): ImportState {
  return {
    id: 'imp-1',
    status: 'running',
    plannedCount: 4,
    stopRequested: false,
    ...patch,
    counts: { created: 0, updated: 0, skipped: 0, failed: 0, ...patch.counts },
    progress: { log: [], incomplete: [], errorCode: null, ...patch.progress },
  };
}

type Answer = ImportState | { http: number; code?: string } | 'offline';

/** `run` and `reads` answer in order; the last read repeats. */
function serve(script: { run?: Answer[]; reads?: Answer[]; stop?: Answer[] }) {
  const calls: string[] = [];
  const reply = (answer: Answer | undefined): Response => {
    if (!answer || answer === 'offline') throw new TypeError('network');
    if ('http' in answer) return Response.json({ code: answer.code }, { status: answer.http });
    return Response.json(answer);
  };
  const reads = [...(script.reads ?? [])];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const call = `${init?.method ?? 'GET'} ${url.replace('/api/import/imp-1', '')}`;
      calls.push(call);
      if (call === 'POST /run') return reply(script.run?.shift());
      if (call === 'POST /stop') return reply(script.stop?.shift());
      return reply(reads.length > 1 ? reads.shift() : reads[0]);
    }),
  );
  return calls;
}

async function pass(ms = 0) {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}
const nextRead = () => pass(IMPORT_RUN_POLL_MS);

const START = { connection: {} as ConnectionConfig, mapping: {} as Mapping };

function element(props: Partial<Parameters<typeof RunStep>[0]> = {}) {
  return (
    <NextIntlClientProvider locale="en" messages={en}>
      <RunStep
        importId="imp-1"
        start={START}
        project={{ id: 'p1', name: 'Pay' }}
        onNewImport={() => {}}
        {...props}
      />
    </NextIntlClientProvider>
  );
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const RUNNING = 'Importing issues from Pay…';

describe('RunStep: following the import', () => {
  it('starts it, shows what each read says, and stops reading once it ended', async () => {
    const calls = serve({
      run: [state()],
      reads: [
        state({
          counts: { created: 1, skipped: 1 },
          progress: {
            log: [
              { externalId: 'PAY-1', plan: 'create', failed: false },
              { externalId: 'PAY-2', plan: 'update', failed: false },
              { externalId: 'PAY-3', plan: 'skip', failed: false },
              { externalId: 'PAY-4', plan: 'create', failed: true },
            ],
          },
        }),
        state({ status: 'succeeded', counts: { created: 3, skipped: 1 } }),
      ],
    });
    render(element());
    await pass();
    expect(screen.getByText('0 / 4')).toBeTruthy();

    await nextRead();
    expect(screen.getByText('2 / 4')).toBeTruthy();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('50');
    expect(screen.getByText('1 created · 0 updated · 0 failed')).toBeTruthy();
    const log = ['PAY-1', 'PAY-2', 'PAY-3', 'PAY-4'].map(
      (id) => screen.getByText(id).previousSibling?.textContent,
    );
    expect(log).toEqual(['create', 'update', 'skip', 'Failed']);

    await nextRead();
    expect(screen.getByText('Imported 3 issues into Pay')).toBeTruthy();
    await nextRead();
    expect(calls).toEqual(['POST /run', 'GET ', 'GET ']);
  });

  it('asks nothing of the server when the page is left', async () => {
    const calls = serve({ run: [state()], reads: [state()] });
    const view = render(element());
    await pass();
    view.unmount();
    await nextRead();
    expect(calls).toEqual(['POST /run']);
  });

  it('starts one import where React mounts the step twice', async () => {
    const calls = serve({ run: [state()], reads: [state()] });
    render(<StrictMode>{element()}</StrictMode>);
    await pass();
    expect(calls.filter((c) => c === 'POST /run')).toHaveLength(1);
    expect(screen.getByText(RUNNING)).toBeTruthy();
  });

  it('follows the import when it is already running elsewhere', async () => {
    serve({
      run: [{ http: 409, code: 'IMPORT_ALREADY_RUNNING' }],
      reads: [state({ counts: { created: 2 } })],
    });
    render(element());
    await pass();
    expect(screen.getByText('2 / 4')).toBeTruthy();
  });

  it('keeps reading through a lost connection', async () => {
    serve({
      run: [state()],
      reads: ['offline', { http: 502 }, state({ status: 'succeeded', counts: { created: 1 } })],
    });
    render(element());
    await pass();
    await nextRead();
    await nextRead();
    expect(screen.getByText(RUNNING)).toBeTruthy();
    await nextRead();
    expect(screen.getByText('Imported 1 issue into Pay')).toBeTruthy();
  });

  it('gives up on an import it may no longer read', async () => {
    serve({ run: [state()], reads: [{ http: 404, code: 'IMPORT_NOT_FOUND' }] });
    render(element());
    await pass();
    await nextRead();
    expect(screen.getByText('Import failed')).toBeTruthy();
  });
});

describe('RunStep: Stop', () => {
  const stopped = state({ status: 'stopped', counts: { created: 1, updated: 1 } });

  it('asks for the stop, and shows the stopped import with what came in', async () => {
    const calls = serve({
      run: [state(), state({ counts: { skipped: 2 } })],
      reads: [stopped],
      stop: [state({ stopRequested: true })],
    });
    render(element());
    await pass();
    fireEvent.click(button('Stop after current batch'));
    expect(button('Stopping…').disabled).toBe(true);

    await nextRead();
    expect(calls).toEqual(['POST /run', 'POST /stop', 'GET ']);
    expect(screen.getByText('Import stopped')).toBeTruthy();
    expect(screen.queryByText('Import failed')).toBeNull();
    expect(screen.getByText(/^Motir got through 2 of 4 issues\./)).toBeTruthy();
    expect(screen.getByText('1 created · 1 updated · 0 failed')).toBeTruthy();
    expect(button('View imported backlog →')).toBeTruthy();

    fireEvent.click(button('Import the rest'));
    await pass();
    expect(screen.getByText('2 / 4')).toBeTruthy();
    expect(button('Stop after current batch').disabled).toBe(false);
  });

  it('can be pressed again when the request did not arrive', async () => {
    serve({ run: [state()], reads: [state()], stop: ['offline'] });
    render(element());
    await pass();
    fireEvent.click(button('Stop after current batch'));
    await pass();
    expect(button('Stop after current batch').disabled).toBe(false);
  });

  it('continues the wizard it is embedded in', async () => {
    const onContinue = vi.fn();
    serve({ run: [stopped] });
    render(element({ onContinue, continueLabel: 'Continue' }));
    await pass();
    fireEvent.click(button('Continue'));
    expect(onContinue).toHaveBeenCalledOnce();
  });
});

describe('RunStep: a run that failed', () => {
  it('shows the failed state, and Retry runs the import again', async () => {
    serve({
      run: [
        state({
          status: 'failed',
          counts: { created: 1 },
          progress: { errorCode: 'CONNECTOR_HTTP' },
        }),
        state({ status: 'succeeded', counts: { created: 1, skipped: 1 } }),
      ],
    });
    render(element());
    await pass();
    expect(screen.getByText('Import failed')).toBeTruthy();
    fireEvent.click(button('Retry'));
    await pass();
    expect(screen.getByText('Imported 1 issue into Pay')).toBeTruthy();
  });

  it.each([
    ['refused at the start', { http: 422, code: 'IMPORT_SOURCE_NOT_CONNECTED' }],
    [
      'ended by its job',
      state({ status: 'failed', progress: { errorCode: 'IMPORT_SOURCE_NOT_CONNECTED' } }),
    ],
  ] as [string, Answer][])('names a source that is not connected: %s', async (_when, answer) => {
    serve({ run: [answer] });
    render(element());
    await pass();
    expect(screen.getByText(en.import.errors.notConnected)).toBeTruthy();
  });

  it('shows the failed state when the import could not be started at all', async () => {
    serve({ run: ['offline'] });
    render(element());
    await pass();
    expect(screen.getByText('Import failed')).toBeTruthy();
  });

  it('counts the failures of a run that read the whole source', async () => {
    serve({
      run: [state({ status: 'partially_failed', counts: { created: 2, skipped: 1, failed: 1 } })],
    });
    render(element());
    await pass();
    expect(screen.getByText('Imported 2 of 3 — 1 issue failed.')).toBeTruthy();
    expect(button('Retry')).toBeTruthy();
  });
});

// A finished run names the issues the source gave incomplete (MOTIR-13865): they are
// not failures, and nothing else on the screen mentions them.
describe('RunStep: issues that arrived incomplete', () => {
  const incomplete = [{ externalId: 'PAY-2', message: 'comments unavailable: 502; no title' }];

  it.each([
    ['succeeded', { created: 2 }],
    ['partially_failed', { created: 2, failed: 1 }],
    ['stopped', { created: 2 }],
  ] as const)('names each one with the reason when the run %s', async (status, counts) => {
    serve({ run: [state({ status, counts, progress: { incomplete } })] });
    render(element());
    await pass();
    const section = screen.getByRole('region', { name: '1 issue arrived incomplete' });
    expect(within(section).getByText('PAY-2')).toBeTruthy();
    expect(within(section).getByText('comments unavailable: 502; no title')).toBeTruthy();
  });

  it('says nothing when every issue arrived whole', async () => {
    serve({ run: [state({ status: 'succeeded', counts: { created: 1 } })] });
    render(element());
    await pass();
    expect(screen.queryByText(/arrived incomplete/)).toBeNull();
  });
});

describe('ImportWizard: opened while an import runs', () => {
  it('opens on the run, and begins a new import from the first step', async () => {
    const calls = serve({
      reads: [
        state({ counts: { created: 1 } }),
        state({ status: 'stopped', counts: { created: 1 } }),
      ],
    });
    const none = { connected: false };
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ImportWizard
          project={{ id: 'p1', name: 'Pay' }}
          statuses={[]}
          connected={{ jira: none, linear: none, github: none, plane: none }}
          existingImportId={null}
          runningImportId="imp-1"
        />
      </NextIntlClientProvider>,
    );
    await pass();
    expect(screen.getByText('1 / 4')).toBeTruthy();
    await nextRead();
    expect(calls).toEqual(['GET ', 'GET ']);

    // The connection details are not on this page, so it cannot import the rest itself.
    fireEvent.click(button('Start a new import'));
    await pass();
    expect(screen.queryByText('Import stopped')).toBeNull();
    expect(screen.getByRole('button', { name: /Next/ })).toBeTruthy();
  });
});
