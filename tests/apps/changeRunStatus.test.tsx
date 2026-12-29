// @vitest-environment happy-dom
// MOTIR-13585 — the Change run status over a stubbed progress route and a fake clock.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { ChangeRunReadingDto } from '@/lib/dto/changeRun';
import type { DirectChangeThreadReadDto } from '@/lib/dto/directChangeThread';
import { STALL_MS } from '@/lib/hooks/useGeneratingPlanPoll';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { CHANGE_RUN_STAGES } from '@/lib/hosting/changeRunState';
import { POLL_MS } from '@/lib/live/sources/planPollSource';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { buildReading } from '../helpers/buildReading';
import {
  changeReading,
  deployFailedReading,
  goingOnlineReading,
  jobFailedReading,
  liveReading,
} from '../helpers/changeReading';
import { holdFramePages } from '../helpers/holdFramePages';
import { renderWithIntl } from '../helpers/renderWithIntl';

const stubs = vi.hoisted(() => ({ refresh: vi.fn(), retryDeploy: vi.fn() }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: stubs.refresh }),
}));
vi.mock('@/app/(authed)/apps/_actions', () => ({
  tryAgainAction: vi.fn(),
  makePlanAction: vi.fn(),
  retryDeployAction: stubs.retryDeploy,
}));

import { BuildProgressView } from '@/app/(authed)/apps/_components/BuildProgressView';
import {
  BILLING_SETTINGS_HREF,
  ChangeRunStatus,
  type ChangeRunStatusProps,
} from '@/app/(authed)/apps/_components/ChangeRunStatus';
import {
  changeRunPhaseOf,
  isSettledChangeRun,
} from '@/app/(authed)/apps/_components/changeRunPhase';

const copy = en.apps.change;
const marker = en.apps.progress.marker;

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
  signal: AbortSignal;
  answer: (json: unknown) => Promise<void>;
  refuse: (status: number, json?: unknown) => Promise<void>;
  drop: () => Promise<void>;
}
let calls: Call[];
/** Lets an abandoned read answer late, so the order guard is what drops it. */
let abortRejects: boolean;
/** What the conversation's own read answers; held open when null. */
let threadView: DirectChangeThreadReadDto | null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse('2026-12-27T10:01:00.000Z'));
  stubs.refresh.mockReset();
  stubs.retryDeploy.mockReset();
  onSettled.mockReset();
  holdFramePages();
  calls = [];
  abortRejects = true;
  threadView = null;
  vi.stubGlobal(
    'fetch',
    (url: string, init: { signal?: AbortSignal; method?: string; body?: string } = {}) => {
      // The preview frame's own probe of the app is another surface's test.
      if (!url.startsWith('/api/')) return new Promise(() => {});
      if (url.startsWith('/api/apps/change?')) {
        return threadView
          ? Promise.resolve({ ok: true, json: async () => threadView })
          : new Promise(() => {});
      }
      return new Promise((resolve, reject) => {
        const settle = (run: () => void) =>
          act(async () => {
            run();
            await vi.advanceTimersByTimeAsync(0);
          });
        init.signal?.addEventListener('abort', () => {
          if (abortRejects) reject(new Error('aborted'));
        });
        calls.push({
          url,
          method: init.method ?? 'GET',
          body: init.body ? (JSON.parse(init.body) as Record<string, unknown>) : null,
          signal: init.signal ?? new AbortController().signal,
          answer: (json) => settle(() => resolve({ ok: true, json: async () => json })),
          refuse: (status, json = {}) =>
            settle(() => resolve({ ok: false, status, json: async () => json })),
          drop: () => settle(() => reject(new Error('network'))),
        });
      });
    },
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const onStarted = vi.fn();
const onSettled = vi.fn();
const show = (
  initial: ChangeRunReadingDto | null,
  over: Partial<ChangeRunStatusProps> = {},
  intl = {},
) =>
  renderWithIntl(
    <div role="log">
      <ChangeRunStatus
        projectId="project-1"
        buildRecordId="build-1"
        initial={initial}
        startedJobId={null}
        canDeploy
        appExpired={false}
        onStarted={onStarted}
        onSettled={onSettled}
        {...over}
      />
    </div>,
    intl,
  );
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const turn = () => screen.getByTestId('change-run-status');
const state = () => turn().dataset.state;
/** The stage rows alone: the activity list below them draws items of its own. */
const rows = () =>
  within(turn())
    .getAllByRole('listitem')
    .filter((row) => row.dataset.stage !== undefined);
const marks = () => rows().map((row) => within(row).getByRole('img').getAttribute('aria-label'));
const currentRows = () =>
  rows()
    .filter((row) => row.getAttribute('aria-current') === 'step')
    .map((row) => row.dataset.stage);
const retryButton = () => screen.queryByRole('button', { name: copy.run.retry });
const progressUrl = (jobId: string) => `/api/generation-jobs/${jobId}/progress`;

describe('changeRunPhaseOf', () => {
  it('reads nothing, and a status or a deploy state it does not know, as unreadable', () => {
    const unknownStatus = changeReading(1, { status: 'rolled_back' as never });
    const unknownDeploy = goingOnlineReading({
      deploy: { id: 'd', state: 'rolled_back' as never, failureReason: null },
    });
    for (const reading of [null, unknownStatus, unknownDeploy]) {
      expect(changeRunPhaseOf(reading)).toEqual({
        state: 'unreadable',
        rows: [],
        failingStage: null,
      });
    }
  });

  it('is live only where the job succeeded AND its commit’s deploy is online', () => {
    expect(changeRunPhaseOf(liveReading()).state).toBe('live');
    // The server's word alone is not enough: neither a job still running, nor a deploy
    // that is not online, reads live whatever `state` says.
    expect(changeRunPhaseOf(changeReading(3, { state: 'live' })).state).toBe('running');
    expect(changeRunPhaseOf(goingOnlineReading({ state: 'live' })).state).toBe('running');
    expect(changeRunPhaseOf(goingOnlineReading({ state: 'live', deploy: null })).state).toBe(
      'running',
    );
  });

  it.each([
    ['queued', changeReading(0, { status: 'queued', state: 'queued' }), 'queued'],
    ['queued and silent', changeReading(0, { status: 'queued', state: 'stalled' }), 'stalled'],
    ['running', changeReading(2), 'running'],
    ['running and silent', changeReading(2, { state: 'stalled' }), 'stalled'],
    ['going online', goingOnlineReading(), 'running'],
    ['going online and silent', goingOnlineReading({ state: 'stalled' }), 'stalled'],
    ['succeeded with no deploy yet', goingOnlineReading({ deploy: null }), 'running'],
    ['a failed job', jobFailedReading(2), 'failed'],
    ['a failed deploy', deployFailedReading(), 'failed'],
    [
      'stopped for no credit',
      changeReading(1, { status: 'stopped_for_no_credit', state: 'stopped_for_no_credit' }),
      'stopped_for_no_credit',
    ],
    ['stopped by a person', changeReading(2, { status: 'stopped', state: 'stopped' }), 'stopped'],
    ['paused at 80%', changeReading(2, { status: 'paused', state: 'paused' }), 'paused'],
  ] as const)('places %s', (_name, reading, expected) => {
    const phase = changeRunPhaseOf(reading);
    expect(phase.state).toBe(expected);
    expect(phase.rows.map((row) => row.stage)).toEqual(CHANGE_RUN_STAGES);
    expect(isSettledChangeRun(phase.state)).toBe(
      ['live', 'failed', 'stopped_for_no_credit', 'stopped'].includes(expected),
    );
  });

  it('marks where a stopped run stopped, what it finished, and nothing after', () => {
    const stoppedAt = (reached: number) =>
      changeRunPhaseOf(changeReading(reached, { status: 'stopped', state: 'stopped' }));
    const { rows, failingStage } = stoppedAt(2);
    expect(rows.map((row) => row.mark)).toEqual(['done', 'stopped', 'waiting', 'waiting']);
    expect(failingStage).toBe('change_screens');
    // A run that reported nothing stopped at its first stage.
    expect(stoppedAt(0).rows.map((row) => row.mark)).toEqual([
      'stopped',
      'waiting',
      'waiting',
      'waiting',
    ]);
  });

  it('places a paused run at no stage, with the one it has not begun still waiting', () => {
    const { rows, failingStage } = changeRunPhaseOf(
      changeReading(2, { status: 'paused', state: 'paused' }),
    );
    expect(rows.map((row) => row.mark)).toEqual(['done', 'waiting', 'waiting', 'waiting']);
    expect(rows.some((row) => row.current)).toBe(false);
    expect(failingStage).toBeNull();
  });

  it('names the stage a run ended at, the first one for a run that reported none', () => {
    expect(changeRunPhaseOf(jobFailedReading(2)).failingStage).toBe('change_screens');
    expect(changeRunPhaseOf(jobFailedReading(0)).failingStage).toBe('change_entities_schema');
    expect(changeRunPhaseOf(deployFailedReading()).failingStage).toBe('deploy');
    expect(changeRunPhaseOf(changeReading(2)).failingStage).toBeNull();
    expect(changeRunPhaseOf(jobFailedReading(0)).rows[0]).toEqual({
      stage: 'change_entities_schema',
      mark: 'failed',
      current: true,
    });
  });
});

describe('the four rows', () => {
  it('shows nothing at all for an app with no current change', () => {
    show(null);
    expect(screen.queryByTestId('change-run-status')).toBeNull();
    expect(screen.getByRole('log').textContent).toBe('');
    expect(calls).toHaveLength(0);
  });

  it('lists the four stages in order, every row waiting while the change is queued', () => {
    show(changeReading(0, { status: 'queued', state: 'queued' }));
    expect(rows().map((row) => row.dataset.stage)).toEqual(CHANGE_RUN_STAGES);
    expect(rows().map((row) => row.querySelector('p')!.textContent)).toEqual([
      copy.stage.change_entities_schema,
      copy.stage.change_screens,
      copy.stage.change_domain_logic,
      copy.stage.deploy,
    ]);
    expect(marks()).toEqual(Array(4).fill(marker.waiting));
    expect(currentRows()).toEqual([]);
    expect(state()).toBe('queued');
    expect(within(turn()).getByText(copy.run.queued)).toBeTruthy();
    expect(turn().closest('[data-turn="assistant"]')!.getAttribute('data-kind')).toBe('change_run');
  });

  it('marks the stage the last stored event names as current, with its Now line', () => {
    show(changeReading(2));
    expect(marks()).toEqual([marker.done, marker.inProgress, marker.waiting, marker.waiting]);
    expect(currentRows()).toEqual(['change_screens']);
    expect(within(rows()[1]!).getByText(en.apps.progress.current)).toBeTruthy();
    expect(within(turn()).getByText(copy.run.running)).toBeTruthy();
    // The list is named by the state line, so the marks are read with what the run is doing.
    const list = rows()[0]!.closest('ol')!;
    expect(document.getElementById(list.getAttribute('aria-labelledby')!)!.textContent).toBe(
      copy.run.running,
    );
  });

  it('reads stalled with the row it last reached still current', () => {
    show(changeReading(2, { state: 'stalled' }));
    expect(state()).toBe('stalled');
    expect(currentRows()).toEqual(['change_screens']);
    expect(marks()[1]).toBe(marker.inProgress);
    expect(turn().textContent).toContain(
      copy.run.stalled.replace('{stage}', copy.stage.change_screens),
    );
    expect(turn().querySelector('[role="alert"]')).toBeNull();
  });

  it('names the first stage for a change that stalled before it reported any', () => {
    show(changeReading(0, { status: 'queued', state: 'stalled' }));
    expect(turn().textContent).toContain(
      copy.run.stalled.replace('{stage}', copy.stage.change_entities_schema),
    );
    expect(currentRows()).toEqual([]);
  });

  it('says the stages in the reader’s language, never the stored English', () => {
    show(changeReading(3), {}, { locale: 'zh', messages: zh });
    const z = zh.apps.change;
    expect(rows().map((row) => row.querySelector('p')!.textContent)).toEqual([
      z.stage.change_entities_schema,
      z.stage.change_screens,
      z.stage.change_domain_logic,
      z.stage.deploy,
    ]);
    expect(turn().textContent).toContain(z.run.running);
    expect(turn().textContent).not.toContain('stored English');
    expect(marks()[0]).toBe(zh.apps.progress.marker.done);
  });
});

describe.each([
  ['en', en],
  ['zh', zh],
] as const)('every deploy state, in %s', (locale, messages) => {
  const m = messages.apps;
  const intl = { locale, messages };

  it('reads going online as the change in progress, with the deploy row current', () => {
    show(goingOnlineReading(), {}, intl);
    expect(state()).toBe('running');
    expect(currentRows()).toEqual(['deploy']);
    const { done, inProgress } = m.progress.marker;
    expect(marks()).toEqual([done, done, done, inProgress]);
    expect(turn().textContent).toContain(m.change.run.running);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('reads online as live, with Open app at the app’s own page', () => {
    show(liveReading({ creditsSpent: 12 }), {}, intl);
    expect(state()).toBe('live');
    expect(marks()).toEqual(Array(4).fill(m.progress.marker.done));
    expect(currentRows()).toEqual([]);
    expect(turn().textContent).toContain(m.change.run.live);
    expect(turn().textContent).toContain(m.change.run.liveBody.replace('{credits}', '12'));
    expect(screen.getByRole('link', { name: m.progress.openApp }).getAttribute('href')).toBe(
      builtAppPageHref('build-1'),
    );
    expect(calls).toHaveLength(0);
  });

  it('reads failed as the deploy stage failing, with the cause in words', () => {
    show(deployFailedReading(), {}, intl);
    expect(state()).toBe('failed');
    expect(marks().at(-1)).toBe(m.progress.marker.failed);
    const alert = within(turn()).getByRole('alert');
    expect(alert.textContent).toContain(
      m.change.run.failedHeading.replace('{stage}', m.change.stage.deploy),
    );
    expect(turn().querySelector('[data-deploy-cause]')!.textContent).toBe(
      m.stopped.reason.replace('{reason}', m.deploy.reason.releaseFailed),
    );
  });

  it('renders no string that names a repository or a prototype', () => {
    for (const reading of [changeReading(1), liveReading(), deployFailedReading()]) {
      const { unmount } = show(reading, {}, intl);
      expect(turn().textContent).not.toMatch(/repositor|prototype|仓库|原型/i);
      unmount();
    }
  });
});

describe('a live change', () => {
  it('shows no credit count while the reading carries none', () => {
    show(liveReading());
    expect(turn().textContent).toContain(copy.run.liveBodyNoCredits);
    expect(turn().textContent).not.toMatch(/credits/i);
  });

  it('offers no way into an app whose build record is not known', () => {
    show(liveReading(), { buildRecordId: null });
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('offers no put-it-online control in any state', () => {
    for (const reading of [goingOnlineReading(), liveReading()]) {
      const { unmount } = show(reading);
      expect(screen.queryByRole('button')).toBeNull();
      unmount();
    }
  });
});

describe('a failed change', () => {
  it('shows the credits the reading carries and that the app stays on its previous version', () => {
    show(jobFailedReading(2, { creditsSpent: 7 }));
    const alert = within(turn()).getByRole('alert');
    expect(alert.textContent).toContain(
      copy.run.failedHeading.replace('{stage}', copy.stage.change_screens),
    );
    expect(alert.textContent).toContain(copy.run.failedBody.replace('{credits}', '7'));
    expect(marks()).toEqual([marker.done, marker.failed, marker.waiting, marker.waiting]);
  });

  it('shows the failing stage and the previous-version line with no credit count', () => {
    show(jobFailedReading(1));
    const alert = within(turn()).getByRole('alert');
    expect(alert.textContent).toContain(copy.run.previousVersion);
    expect(alert.textContent).not.toMatch(/credits/i);
  });

  it('draws no control where the reading allows neither retry', () => {
    show(jobFailedReading(2));
    expect(screen.queryByRole('button')).toBeNull();
    expect(turn().querySelector('[data-who-can]')).toBeNull();
  });

  it('says who can, in the control’s place, to a person who may not deploy', () => {
    show(deployFailedReading(), { canDeploy: false });
    expect(screen.queryByRole('button')).toBeNull();
    expect(turn().querySelector('[data-who-can]')!.textContent).toBe(en.apps.deploy.whoCan);
  });

  it('asks for the change again and follows the new change job', async () => {
    show(jobFailedReading(2, { canRetryChange: true }));
    fireEvent.click(retryButton()!);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: '/api/apps/change/retry',
      method: 'POST',
      body: { changeJobId: 'change-job-1', projectId: 'project-1' },
    });
    // One press at a time.
    fireEvent.click(retryButton()!);
    expect(calls).toHaveLength(1);

    await calls[0]!.answer({ changeId: 'change-2', jobId: 'change-job-2' });
    expect(onStarted).toHaveBeenCalled();
    // The new job has no reading yet: it is read at once, and nothing is guessed meanwhile.
    expect(calls[1]!.url).toBe(progressUrl('change-job-2'));
    expect(screen.queryByTestId('change-run-status')).toBeNull();
    await calls[1]!.answer(
      changeReading(0, { jobId: 'change-job-2', status: 'queued', state: 'queued' }),
    );
    expect(state()).toBe('queued');
    expect(turn().dataset.job).toBe('change-job-2');
    await pass(POLL_MS);
    expect(calls[2]!.url).toBe(progressUrl('change-job-2'));
  });

  it.each([
    [402, { code: 'no_credit' }, copy.refusal.noCreditBody],
    [402, { code: 'budget_exhausted' }, copy.refusal.budgetBody],
  ])('says a %s refusal of the retry in the conversation’s words', async (status, body, line) => {
    show(jobFailedReading(2, { canRetryChange: true }));
    fireEvent.click(retryButton()!);
    await calls[0]!.refuse(status, body);
    expect(within(turn()).getByRole('alert').textContent).toContain(line);
    expect(state()).toBe('failed');
  });

  it('shows who can in the control’s place when the retry is refused by the permission', async () => {
    show(jobFailedReading(2, { canRetryChange: true }));
    fireEvent.click(retryButton()!);
    await calls[0]!.refuse(403, { code: 'WORKSPACE_PERMISSION_DENIED' });
    expect(retryButton()).toBeNull();
    expect(turn().querySelector('[data-who-can]')!.textContent).toBe(en.apps.deploy.whoCan);
  });

  it.each([
    ['is refused for another reason', (call: Call) => call.refuse(500)],
    ['does not go through', (call: Call) => call.drop()],
    ['answers without a job', (call: Call) => call.answer({})],
  ])('offers the same call again when the retry %s', async (_name, end) => {
    show(jobFailedReading(2, { canRetryChange: true }));
    fireEvent.click(retryButton()!);
    await end(calls[0]!);
    expect(screen.getByText(copy.actionFailed)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: copy.retry }));
    expect(calls[1]).toMatchObject({ url: '/api/apps/change/retry', method: 'POST' });
  });

  it('offers nothing and names nobody once the app has expired', () => {
    show(deployFailedReading({ canRetryDeploy: true }), { appExpired: true, canDeploy: false });
    expect(screen.queryByRole('button')).toBeNull();
    expect(turn().querySelector('[data-who-can]')).toBeNull();
  });

  it('has the conversation read again when the retry finds the app expired', async () => {
    show(jobFailedReading(2, { canRetryChange: true }));
    fireEvent.click(retryButton()!);
    await calls[0]!.refuse(409, { code: 'change_app_expired' });
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(copy.actionFailed)).toBeNull();
  });

  it('puts the change’s own deploy online again, then reads where the run is', async () => {
    stubs.retryDeploy.mockResolvedValue({ ok: true });
    show(deployFailedReading({ canRetryDeploy: true }));
    await act(async () => {
      fireEvent.click(retryButton()!);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(stubs.retryDeploy).toHaveBeenCalledWith('change-deploy-1');
    expect(calls[0]!.url).toBe(progressUrl('change-job-1'));
    await calls[0]!.answer(goingOnlineReading());
    expect(state()).toBe('running');
    expect(currentRows()).toEqual(['deploy']);
    // The run is moving again, so the clock reads it again.
    await pass(POLL_MS);
    expect(calls[1]!.url).toBe(progressUrl('change-job-1'));
  });

  it('shows who can in the control’s place when the deploy retry is refused', async () => {
    stubs.retryDeploy.mockResolvedValue({ ok: false, code: 'FORBIDDEN' });
    show(deployFailedReading({ canRetryDeploy: true }));
    await act(async () => {
      fireEvent.click(retryButton()!);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(retryButton()).toBeNull();
    expect(turn().querySelector('[data-who-can]')!.textContent).toBe(en.apps.deploy.whoCan);
    expect(calls).toHaveLength(0);
  });

  it('offers the deploy retry again when the call did not go through', async () => {
    stubs.retryDeploy.mockResolvedValue({ ok: false, code: 'FAILED' });
    show(deployFailedReading({ canRetryDeploy: true }));
    await act(async () => {
      fireEvent.click(retryButton()!);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(en.apps.deploy.actionFailed)).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: en.apps.deploy.retry }));
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(stubs.retryDeploy).toHaveBeenCalledTimes(2);
  });
});

describe('a change stopped for no credit', () => {
  const stopped = (over: Partial<ChangeRunReadingDto> = {}) =>
    changeReading(2, {
      status: 'stopped_for_no_credit',
      state: 'stopped_for_no_credit',
      ...over,
    });

  it('names the stage, the previous version and where to top up, with no placeholder count', () => {
    show(stopped());
    expect(state()).toBe('stopped_for_no_credit');
    expect(marks()).toEqual([marker.done, marker.stopped, marker.waiting, marker.waiting]);
    const alert = within(turn()).getByRole('alert');
    expect(alert.textContent).toContain(en.apps.stopped.noCredit);
    expect(alert.textContent).toContain(
      copy.run.stoppedBodyNoCredits.replace('{stage}', copy.stage.change_screens),
    );
    expect(alert.textContent).not.toMatch(/credits were spent|\d/);
    expect(screen.getByRole('link', { name: copy.run.topUp }).getAttribute('href')).toBe(
      BILLING_SETTINGS_HREF,
    );
    expect(BILLING_SETTINGS_HREF).toBe('/settings/organization/billing');
    expect(screen.queryByRole('button')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it('shows the credits spent once the change record carries a figure', () => {
    show(stopped({ creditsSpent: 18 }));
    expect(within(turn()).getByRole('alert').textContent).toContain(
      copy.run.stoppedBody.replace('{stage}', copy.stage.change_screens).replace('{credits}', '18'),
    );
  });
});

describe('the poll', () => {
  it('reads on the cadence, keeps going past a succeeded job, and stops once it reads live', async () => {
    show(changeReading(1));
    expect(calls).toHaveLength(0);
    await pass(POLL_MS);
    expect(calls[0]).toMatchObject({ url: progressUrl('change-job-1'), method: 'GET' });
    await calls[0]!.answer(changeReading(3));
    expect(currentRows()).toEqual(['change_domain_logic']);

    await pass(POLL_MS);
    await calls[1]!.answer(goingOnlineReading({ deploy: null }));
    expect(currentRows()).toEqual(['deploy']);
    await pass(POLL_MS);
    await calls[2]!.answer(goingOnlineReading());
    expect(state()).toBe('running');
    // While the change's deploy goes online the page reads its own render again too.
    stubs.refresh.mockClear();
    await pass(POLL_MS);
    expect(stubs.refresh).toHaveBeenCalled();
    expect(calls).toHaveLength(4);

    stubs.refresh.mockClear();
    await calls[3]!.answer(liveReading());
    expect(state()).toBe('live');
    // The page reads itself once more, which is how the preview opens the new version.
    expect(stubs.refresh).toHaveBeenCalledTimes(1);
    await pass(POLL_MS * 4);
    expect(calls).toHaveLength(4);
    expect(stubs.refresh).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['failed', jobFailedReading(1)],
    [
      'stopped for no credit',
      changeReading(1, { status: 'stopped_for_no_credit', state: 'stopped_for_no_credit' }),
    ],
  ])('stops once it reads %s', async (_name, last) => {
    show(changeReading(1));
    await pass(POLL_MS);
    await calls[0]!.answer(last);
    await pass(POLL_MS * 3);
    expect(calls).toHaveLength(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('does not poll a run the server already rendered as settled', async () => {
    show(liveReading());
    await pass(POLL_MS * 3);
    expect(calls).toHaveLength(0);
    expect(stubs.refresh).not.toHaveBeenCalled();
    expect(onSettled).not.toHaveBeenCalled();
  });

  it('keeps the last reading through a failed tick', async () => {
    show(changeReading(2));
    await pass(POLL_MS);
    await calls[0]!.refuse(500);
    expect(currentRows()).toEqual(['change_screens']);
    await pass(POLL_MS);
    await calls[1]!.drop();
    expect(currentRows()).toEqual(['change_screens']);
    expect(screen.queryByTestId('change-run-read-error')).toBeNull();
  });

  it('sends no read behind one in flight, abandons one out past the stall, and drops its late answer', async () => {
    abortRejects = false;
    show(changeReading(1));
    await pass(POLL_MS);
    await pass(POLL_MS * 2);
    expect(calls).toHaveLength(1);
    await pass(STALL_MS);
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls).toHaveLength(2);
    await calls[1]!.answer(changeReading(3));
    await calls[0]!.answer(changeReading(2));
    expect(currentRows()).toEqual(['change_domain_logic']);
  });

  it('aborts the read that is out on unmount', async () => {
    const { unmount } = show(changeReading(1));
    await pass(POLL_MS);
    unmount();
    expect(calls[0]!.signal.aborted).toBe(true);
    await pass(POLL_MS * 3);
    expect(calls).toHaveLength(1);
  });

  it('aborts the old change’s read and follows the new one when the change changes', async () => {
    const { rerender } = show(changeReading(1));
    await pass(POLL_MS);
    rerender(
      <div role="log">
        <ChangeRunStatus
          projectId="project-1"
          buildRecordId="build-1"
          initial={changeReading(1)}
          startedJobId="change-job-2"
          canDeploy
          appExpired={false}
          onStarted={onStarted}
          onSettled={onSettled}
        />
      </div>,
    );
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(calls[1]!.url).toBe(progressUrl('change-job-2'));
    await calls[1]!.answer(changeReading(2, { jobId: 'change-job-2' }));
    expect(turn().dataset.job).toBe('change-job-2');

    // The server's next render names a newer change still: that one is followed.
    rerender(
      <div role="log">
        <ChangeRunStatus
          projectId="project-1"
          buildRecordId="build-1"
          initial={liveReading({ jobId: 'change-job-3' })}
          startedJobId="change-job-2"
          canDeploy
          appExpired={false}
          onStarted={onStarted}
          onSettled={onSettled}
        />
      </div>,
    );
    expect(turn().dataset.job).toBe('change-job-3');
    expect(state()).toBe('live');
  });
});

describe('a reading that cannot be placed', () => {
  it('shows the run status’s own read error, never live, and reads again on Try again', async () => {
    show(liveReading({ deploy: { id: 'd', state: 'rolled_back' as never, failureReason: null } }));
    expect(screen.queryByTestId('change-run-status')).toBeNull();
    const error = screen.getByTestId('change-run-read-error');
    expect(error.textContent).toContain(copy.run.unreadable);
    expect(error.textContent).not.toContain(copy.run.live);
    await pass(POLL_MS * 2);
    expect(calls).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: copy.loadError.retry }));
    expect(calls[0]!.url).toBe(progressUrl('change-job-1'));
    await calls[0]!.answer(liveReading());
    expect(state()).toBe('live');
  });

  it('shows the read error for a change whose first read failed, and recovers', async () => {
    show(null, { startedJobId: 'change-job-9' });
    expect(calls[0]!.url).toBe(progressUrl('change-job-9'));
    expect(screen.getByRole('log').textContent).toBe('');
    await calls[0]!.refuse(500);
    expect(screen.getByTestId('change-run-read-error')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: copy.loadError.retry }));
    await calls.at(-1)!.drop();
    expect(screen.getByTestId('change-run-read-error')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: copy.loadError.retry }));
    await calls.at(-1)!.answer(changeReading(1, { jobId: 'change-job-9' }));
    expect(state()).toBe('running');
  });
});

describe('on the build page', () => {
  const page = (initialChangeRun: ChangeRunReadingDto | null) =>
    renderWithIntl(
      <BuildProgressView
        appExpired={false}
        projectId="project-1"
        buildRecordId="build-1"
        jobId="job-1"
        outcome="launched"
        failureMessage={null}
        initialReading={buildReading(5, { state: 'succeeded', status: 'succeeded' })}
        initialChangeRun={initialChangeRun}
        idea="A booking page"
        deploy={{ id: 'deploy-1', state: 'online', failureReason: null, later: null }}
        running={{ releaseId: 'release-1', address: 'app.motir.e2e' }}
        canDeploy
        canCreateProject
      />,
    );
  const emptyThread: DirectChangeThreadReadDto = {
    thread: { id: null, turns: [] },
    runningChange: null,
    canSend: true,
    appExpired: false,
    confirmableSummaryTurnId: null,
  };
  const frame = () => document.querySelector('iframe');

  it('is the thread log’s last entry from the server’s own reading, beside the running version', async () => {
    threadView = emptyThread;
    page(changeReading(2));
    await pass(0);
    const log = screen.getByRole('log');
    expect(log.getAttribute('aria-live')).toBe('polite');
    const entries = Array.from(log.children);
    expect(entries.at(-1)!.contains(turn())).toBe(true);
    expect(currentRows()).toEqual(['change_screens']);
    // The app's existing version stays in the preview while the change runs, and the first
    // build's own header and stages do not move.
    expect(frame()!.getAttribute('src')).toContain('app.motir.e2e');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      en.apps.deploy.heading.online,
    );
    expect(document.querySelector('[data-deploy="failed"]')).toBeNull();
  });

  it('keeps the first build’s page as it is while a change’s own deploy has failed', async () => {
    threadView = emptyThread;
    page(deployFailedReading({ canRetryDeploy: true }));
    await pass(0);
    expect(state()).toBe('failed');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      en.apps.deploy.heading.online,
    );
    expect(document.querySelector('[data-deploy="failed"]')).toBeNull();
    expect(frame()!.getAttribute('src')).toContain('app.motir.e2e');
  });

  it('follows the change the conversation says is running when the page rendered none', async () => {
    threadView = {
      ...emptyThread,
      runningChange: {
        changeId: 'change-5',
        jobId: 'change-job-5',
        jobStatus: 'running',
        changeText: 'Add a due date.',
      },
    };
    page(null);
    await pass(0);
    expect(calls[0]!.url).toBe(progressUrl('change-job-5'));
    await calls[0]!.answer(changeReading(1, { jobId: 'change-job-5' }));
    expect(turn().dataset.job).toBe('change-job-5');
  });

  it('offers Confirm again without a reload once a retried older change has ended', async () => {
    const summary = {
      id: 'turn-2',
      sequenceNumber: 2,
      role: 'assistant' as const,
      kind: 'change_summary' as const,
      text: 'Add a due date to every invoice.',
      questions: [],
      outOfScope: [],
      jobId: 'reply-1',
      createdAt: '2026-12-27T10:00:00.000Z',
    };
    const thread = { id: 'thread-1', turns: [summary] };
    threadView = { ...emptyThread, thread };
    page(goingOnlineReading());
    await pass(0);
    expect(screen.queryByRole('button', { name: copy.summary.confirm })).toBeNull();
    threadView = { ...emptyThread, thread, confirmableSummaryTurnId: summary.id };
    await pass(POLL_MS);
    await calls[0]!.answer(liveReading());
    await pass(0);
    expect(state()).toBe('live');
    expect(screen.getByRole('button', { name: copy.summary.confirm })).toBeTruthy();
  });

  it('draws no run status before the conversation is read, and none for an app never changed', async () => {
    page(changeReading(2));
    expect(screen.queryByTestId('change-run-status')).toBeNull();
    cleanup();
    threadView = emptyThread;
    page(null);
    await pass(0);
    expect(screen.getByRole('log')).toBeTruthy();
    expect(screen.queryByTestId('change-run-status')).toBeNull();
  });
});
