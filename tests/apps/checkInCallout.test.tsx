// @vitest-environment happy-dom
// MOTIR-13753 — the 80% check-in over a stubbed route and a fake clock, in the page's notices
// for a first build and in a change's own turn.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { STALL_MS } from '@/lib/hooks/useGeneratingPlanPoll';
import { POLL_MS } from '@/lib/live/sources/planPollSource';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { buildReading } from '../helpers/buildReading';
import { changeReading } from '../helpers/changeReading';
import { renderWithIntl } from '../helpers/renderWithIntl';

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock('@/app/(authed)/apps/_actions', () => ({
  tryAgainAction: vi.fn(),
  makePlanAction: vi.fn(),
  retryDeployAction: vi.fn(),
}));

import { BuildProgressView } from '@/app/(authed)/apps/_components/BuildProgressView';
import { ChangeRunStatus } from '@/app/(authed)/apps/_components/ChangeRunStatus';

const copy = en.apps.checkIn;
const progress = en.apps.progress;

interface Sent {
  url: string;
  body: unknown;
  answer: (status: number) => Promise<void>;
  drop: () => Promise<void>;
}
let sent: Sent[];
let polled: unknown;

beforeEach(() => {
  vi.useFakeTimers();
  sent = [];
  polled = null;
  vi.stubGlobal(
    'fetch',
    (url: string, init: { method?: string; body?: string; signal?: AbortSignal } = {}) =>
      new Promise((resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        if (init.method !== 'POST') {
          if (polled && url.endsWith('/progress')) resolve({ ok: true, json: async () => polled });
          return;
        }
        const settle = (run: () => void) =>
          act(async () => {
            run();
            await vi.advanceTimersByTimeAsync(1);
          });
        sent.push({
          url,
          body: JSON.parse(init.body!),
          answer: (status) => settle(() => resolve({ ok: status < 400, status })),
          drop: () => settle(() => reject(new Error('network'))),
        });
      }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const press = (button: HTMLElement) =>
  act(async () => {
    fireEvent.click(button);
    await vi.advanceTimersByTimeAsync(1);
  });

interface Shown {
  canDeploy?: boolean;
  intl?: object;
}
const buildOf = (state: string) =>
  buildReading(3, { state: state as never, status: 'paused', creditsSpent: 80 });
const changeOf = (state: string) =>
  changeReading(2, { status: state as never, state: state as never, creditsSpent: 80 });

const showBuild = (state: string, { canDeploy = true, intl = {} }: Shown = {}) =>
  renderWithIntl(
    <BuildProgressView
      projectId="project-1"
      buildRecordId="build-1"
      jobId="job-1"
      outcome="launched"
      failureMessage={null}
      initialReading={buildOf(state)}
      initialChangeRun={null}
      idea="A booking page"
      deploy={{ id: 'deploy-1', state: 'online', failureReason: null, later: null }}
      running={null}
      appExpired={false}
      canDeploy={canDeploy}
      canCreateProject
    />,
    intl,
  );
const showChange = (state: string, { canDeploy = true, intl = {} }: Shown = {}) =>
  renderWithIntl(
    <ChangeRunStatus
      projectId="project-1"
      buildRecordId="build-1"
      initial={changeOf(state)}
      startedJobId={null}
      canDeploy={canDeploy}
      appExpired={false}
      onStarted={vi.fn()}
      onSettled={vi.fn()}
    />,
    intl,
  );

const callout = () => document.querySelector<HTMLElement>('[data-check-in]');
const keep = () => screen.getByRole('button', { name: copy.keepBuilding });
const finish = () => screen.getByRole('button', { name: copy.finishUp });
const isDisabled = (button: HTMLElement) => (button as HTMLButtonElement).disabled;

const SURFACES = [
  ['a first build', showBuild, 'job-1', buildOf],
  ['a change', showChange, 'change-job-1', changeOf],
] as const;

describe.each(SURFACES)('the check-in of %s', (_name, show, jobId, readingOf) => {
  it('says the pause and offers its two answers', () => {
    show('paused');
    expect(callout()!.getAttribute('role')).toBe('status');
    for (const words of [copy.title, copy.body, copy.pausedStatus]) {
      expect(screen.getAllByText(words)).toHaveLength(1);
    }
    expect(screen.getAllByRole('button')).toEqual([keep(), finish()]);
    expect(sent).toHaveLength(0);
  });

  it.each([
    'queued',
    'running',
    'stalled',
    'succeeded',
    'failed',
    'stopped_for_no_credit',
    'stopped',
  ])('is not there while the job is %s', (state) => {
    show(state);
    expect(callout()).toBeNull();
    expect(screen.queryByText(copy.pausedStatus)).toBeNull();
  });

  it.each([
    ['keep_building', keep, finish],
    ['finish_up', finish, keep],
  ] as const)('sends %s once and holds both controls', async (answer, pressed, other) => {
    show('paused');
    await press(pressed());
    await press(pressed());
    await press(other());
    expect(sent.map(({ url, body }) => ({ url, body }))).toEqual([
      { url: `/api/generation-jobs/${jobId}/check-in`, body: { answer } },
    ]);
    expect(isDisabled(pressed()) && isDisabled(other())).toBe(true);
    expect(pressed().getAttribute('aria-busy')).toBe('true');
    expect(other().getAttribute('aria-busy')).toBeNull();

    // Taken, and still paused until a reading says otherwise.
    await sent[0]!.answer(200);
    expect(callout()).not.toBeNull();
    expect(pressed().getAttribute('aria-busy')).toBe('true');
    polled = readingOf('paused');
    await pass(POLL_MS);
    expect(callout()).not.toBeNull();
    polled = readingOf('running');
    await pass(POLL_MS);
    expect(callout()).toBeNull();
  });

  it('clears when somebody answered elsewhere', async () => {
    show('paused');
    polled = readingOf('running');
    await pass(POLL_MS);
    expect(callout()).toBeNull();
    expect(sent).toHaveLength(0);
  });

  it.each([403, 404, 409, 'dropped', 'unanswered'] as const)(
    'an answer that comes back %s leaves the pause and can be sent again',
    async (end) => {
      show('paused');
      await press(finish());
      if (end === 'dropped') await sent[0]!.drop();
      else if (end === 'unanswered') await pass(STALL_MS);
      else await sent[0]!.answer(end);
      expect(isDisabled(keep()) || isDisabled(finish())).toBe(false);
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toContain(copy.actionFailed);
      const follows = callout()!.compareDocumentPosition(alert);
      expect(follows & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const retry = within(alert).getByRole('button', { name: copy.retry });
      expect(document.activeElement).toBe(retry);

      await press(retry);
      expect(sent[1]).toMatchObject({ body: { answer: 'finish_up' } });
      await sent[1]!.answer(500);
      const again = within(screen.getByRole('alert')).getByRole('button');
      expect(document.activeElement).toBe(again);
      await press(again);
      await sent[2]!.answer(200);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(document.activeElement).toBe(callout());
    },
  );

  it('reads the same to a person who may not deploy, with no answer to give', () => {
    show('paused', { canDeploy: false });
    expect(screen.getByText(copy.body)).toBeTruthy();
    expect(screen.getByText(copy.pausedStatus)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('reads in Chinese, and says a pending answer in words where motion is reduced', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce') }));
    show('paused', { intl: { locale: 'zh', messages: zh } });
    expect(callout()!.textContent).toContain(zh.apps.checkIn.title);
    await press(screen.getByRole('button', { name: zh.apps.checkIn.keepBuilding }));
    const busy = screen.getByRole('button', { name: zh.common.loading });
    expect(busy.getAttribute('aria-busy')).toBe('true');
    expect(callout()!.querySelector('[class*="animate-"]')).toBeNull();
  });
});

it('sits above the preview on a first build, and under the stage rows of a change', () => {
  showBuild('paused');
  const stages = document.querySelector('[data-stage]')!;
  expect(
    callout()!.compareDocumentPosition(stages) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  cleanup();
  showChange('paused');
  const rows = [...document.querySelectorAll<HTMLElement>('[data-stage]')];
  expect(rows.map((row) => row.dataset.mark)).toEqual(['done', 'waiting', 'waiting', 'waiting']);
  expect(screen.queryByText(progress.current)).toBeNull();
  expect(
    rows.at(-1)!.compareDocumentPosition(callout()!) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
});
