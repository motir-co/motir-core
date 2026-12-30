// @vitest-environment happy-dom
// MOTIR-13752 — Stop build over a stubbed route and a fake clock, on the page's header for a
// first build and in a change's own turn, and what each surface says once the job stopped.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import type { GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import type { ChangeRunReadingDto } from '@/lib/dto/changeRun';
import { STALL_MS } from '@/lib/hooks/useGeneratingPlanPoll';
import { POLL_MS } from '@/lib/live/sources/planPollSource';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { buildReading } from '../helpers/buildReading';
import { changeReading, goingOnlineReading } from '../helpers/changeReading';
import { renderWithIntl } from '../helpers/renderWithIntl';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh }),
}));
vi.mock('@/app/(authed)/apps/_actions', () => ({
  tryAgainAction: vi.fn(),
  makePlanAction: vi.fn(),
  retryDeployAction: vi.fn(),
}));

import {
  BuildProgressView,
  type BuildProgressViewProps,
} from '@/app/(authed)/apps/_components/BuildProgressView';
import {
  ChangeRunStatus,
  type ChangeRunStatusProps,
} from '@/app/(authed)/apps/_components/ChangeRunStatus';

const copy = en.apps.stop;

interface Stop {
  url: string;
  body: unknown;
  answer: (status: number) => Promise<void>;
  drop: () => Promise<void>;
}
let stops: Stop[];
/** What the page's poll answers next; held open while null. */
let polled: GenerationJobProgressDto | ChangeRunReadingDto | null;
let polls: number;

beforeEach(() => {
  vi.useFakeTimers();
  refresh.mockReset();
  stops = [];
  polled = null;
  polls = 0;
  vi.stubGlobal(
    'fetch',
    (url: string, init: { method?: string; body?: string; signal?: AbortSignal } = {}) =>
      new Promise((resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        if (init.method !== 'POST') {
          if (!url.endsWith('/progress')) return;
          polls += 1;
          if (polled) resolve({ ok: true, json: async () => polled });
          return;
        }
        const settle = (run: () => void) =>
          act(async () => {
            run();
            await vi.advanceTimersByTimeAsync(1);
          });
        stops.push({
          url,
          body: init.body,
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
const press = async (button: HTMLElement) => {
  await act(async () => {
    button.focus();
    fireEvent.click(button);
    await vi.advanceTimersByTimeAsync(1);
  });
};

const showBuild = (
  initialReading: GenerationJobProgressDto,
  over: Partial<BuildProgressViewProps> = {},
  intl = {},
) =>
  renderWithIntl(
    <BuildProgressView
      projectId="project-1"
      buildRecordId="build-1"
      jobId={initialReading.jobId}
      outcome="launched"
      failureMessage={null}
      initialReading={initialReading}
      initialChangeRun={null}
      idea="A booking page"
      deploy={null}
      running={null}
      appExpired={false}
      canDeploy
      canCreateProject
      {...over}
    />,
    intl,
  );
const showChange = (
  initial: ChangeRunReadingDto,
  over: Partial<ChangeRunStatusProps> = {},
  intl = {},
) =>
  renderWithIntl(
    <ChangeRunStatus
      projectId="project-1"
      buildRecordId="build-1"
      initial={initial}
      startedJobId={null}
      canDeploy
      appExpired={false}
      onStarted={vi.fn()}
      onSettled={vi.fn()}
      {...over}
    />,
    intl,
  );

const control = () => screen.queryByRole('button', { name: copy.label });
const dialog = () => screen.queryByRole('dialog');
const inDialog = (name: string) => within(dialog()!).getByRole('button', { name });
const openIt = async () => {
  await press(control()!);
  return dialog()!;
};

/** The two surfaces, with a job each at its second stage. */
const SURFACES = [
  ['a first build', (canDeploy = true) => showBuild(buildReading(2), { canDeploy }), 'job-1'],
  ['a change', (canDeploy = true) => showChange(changeReading(2), { canDeploy }), 'change-job-1'],
] as const;

describe('where Stop build is offered', () => {
  const BUILD_STATES = [
    ['queued', true],
    ['running', true],
    ['stalled', true],
    ['succeeded', false],
    ['failed', false],
    ['stopped_for_no_credit', false],
    ['stopped', false],
    ['paused', false],
  ] as const;

  it.each(BUILD_STATES)('a first build that is %s: %s', (state, offered) => {
    showBuild(buildReading(2, { state }));
    expect(control() !== null).toBe(offered);
  });

  it.each([
    ['queued', 'queued', true],
    ['running', 'running', true],
    ['running', 'stalled', true],
    ['failed', 'failed', false],
    ['stopped_for_no_credit', 'stopped_for_no_credit', false],
    ['stopped', 'stopped', false],
  ] as const)('a change that is %s and reads %s: %s', (status, state, offered) => {
    showChange(changeReading(2, { status, state }));
    expect(control() !== null).toBe(offered);
  });

  it('a written change on its way online has no job left to stop', () => {
    showChange(goingOnlineReading());
    expect(control()).toBeNull();
  });

  it.each(SURFACES)('%s offers a person who may not deploy nothing in its place', (_name, show) => {
    show(false);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText(copy.label)).toBeNull();
    expect(screen.queryByText(en.apps.deploy.whoCan)).toBeNull();
  });
});

describe.each(SURFACES)('asking to stop %s', (_name, show, jobId) => {
  it('asks once, says what a stop does and sends nothing', async () => {
    show();
    const box = await openIt();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(within(box).getByRole('heading').textContent).toBe(copy.confirmTitle);
    expect(within(box).getByText(copy.confirmBody)).toBeTruthy();
    expect(document.activeElement).toBe(inDialog(copy.cancel));
    expect(stops).toHaveLength(0);
  });

  it.each([
    ['Cancel', () => press(inDialog(copy.cancel))],
    ['the close control', () => press(inDialog(en.common.close))],
    [
      'Escape',
      () =>
        act(async () => {
          fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
          await vi.advanceTimersByTimeAsync(1);
        }),
    ],
  ])('%s closes it, sends nothing and gives focus back', async (_way, leave) => {
    show();
    await openIt();
    await leave();
    await pass(1);
    expect(dialog()).toBeNull();
    expect(stops).toHaveLength(0);
    expect(document.activeElement).toBe(control());
  });

  it('sends one request, cannot be left while it is out, and claims nothing after', async () => {
    show();
    await openIt();
    await press(inDialog(copy.confirmAction));
    await press(inDialog(copy.confirmAction));
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({
      url: `/api/generation-jobs/${jobId}/stop`,
      body: undefined,
    });
    expect(inDialog(copy.confirmAction).getAttribute('aria-busy')).toBe('true');
    await press(inDialog(en.common.close));
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(dialog()).not.toBeNull();

    await stops[0]!.answer(200);
    await pass(1);
    expect(dialog()).toBeNull();
    expect(screen.queryByText(copy.stoppedHeading)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(document.activeElement).toBe(control());
  });

  it.each([403, 404, 409, 'dropped', 'unanswered'] as const)(
    'a stop that comes back %s is said under the control, and can be asked again',
    async (end) => {
      show();
      await openIt();
      await press(inDialog(copy.confirmAction));
      if (end === 'dropped') await stops[0]!.drop();
      else if (end === 'unanswered') await pass(STALL_MS);
      else await stops[0]!.answer(end);

      expect(dialog()).toBeNull();
      const alert = screen.getByRole('alert');
      expect(alert.textContent).toContain(copy.actionFailed);
      const follows = control()!.compareDocumentPosition(alert);
      expect(follows & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const stages = document.querySelector('[data-stage]')!;
      expect(alert.compareDocumentPosition(stages) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(document.activeElement).toBe(within(alert).getByRole('button'));

      // A retry that fails again is announced again.
      await press(within(alert).getByRole('button', { name: copy.retry }));
      expect(stops).toHaveLength(2);
      expect(dialog()).toBeNull();
      expect(control()!.getAttribute('aria-busy')).toBe('true');
      await stops[1]!.answer(500);
      const again = screen.getByRole('alert');
      expect(again).not.toBe(alert);
      expect(document.activeElement).toBe(within(again).getByRole('button'));

      await press(within(again).getByRole('button'));
      await press(within(again).getByRole('button'));
      expect(stops).toHaveLength(3);
      expect(stops[2]!.url).toBe(stops[0]!.url);
      await stops[2]!.answer(200);
      expect(screen.queryByRole('alert')).toBeNull();
      expect(document.activeElement).toBe(control());
    },
  );

  it('says the pending state in words to a person who asked for less motion', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce') }));
    show();
    await openIt();
    await press(inDialog(copy.confirmAction));
    const busy = inDialog(en.common.loading);
    expect(busy.getAttribute('aria-busy')).toBe('true');
    expect(busy.querySelector('[class*="animate-"]')).toBeNull();
  });
});

it('forgets a failed ask once the job takes no stop, so it does not come back later', async () => {
  showBuild(buildReading(2));
  await openIt();
  await press(inDialog(copy.confirmAction));
  await stops[0]!.answer(500);
  polled = buildReading(2, { state: 'paused' });
  await pass(POLL_MS);
  expect(control()).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  polled = buildReading(3);
  await pass(POLL_MS);
  expect(control()).not.toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

describe('a first build a person stopped', () => {
  const stopped = (over: Partial<GenerationJobProgressDto> = {}) =>
    buildReading(3, {
      status: 'stopped',
      state: 'stopped',
      reason: 'stored English',
      endedAt: '2026-12-23T10:05:00.000Z',
      creditsSpent: 41,
      stoppedByName: 'Mara Lindqvist',
      ...over,
    });
  const notice = () => document.querySelector<HTMLElement>('[data-stopped="stopped"]')!;

  it('says what finished, what it cost and who stopped it, as neither success nor failure', () => {
    showBuild(stopped());
    expect(notice().getAttribute('role')).toBe('status');
    expect(within(notice()).getByRole('heading', { level: 1 }).textContent).toBe(
      copy.stoppedHeading,
    );
    const { reading_idea, designing_domain } = en.apps.progress.stage;
    const lines = notice().textContent!;
    expect(lines).toContain(
      copy.stoppedFinished.replace('{stages}', `${reading_idea} and ${designing_domain}`),
    );
    expect(lines).toContain('41 credits');
    expect(lines).toContain(copy.stoppedBy.replace('{name}', 'Mara Lindqvist'));
    expect(lines).not.toContain('stored English');
    expect(notice().querySelector('.lucide-pause')).not.toBeNull();
    expect(notice().querySelector('.lucide-triangle-alert')).toBeNull();
    expect(
      screen.queryByText(en.apps.progress.stage.writing_schema, { selector: 'h1' }),
    ).toBeNull();
    const marks = [...document.querySelectorAll<HTMLElement>('[data-stage]')].map(
      (row) => row.dataset.mark,
    );
    expect(marks).toEqual(['done', 'done', 'stopped', 'waiting', 'waiting', 'waiting']);
  });

  it('keeps the shipped ways on, and names who can to a person who may not create a project', () => {
    showBuild(stopped());
    const names = () => screen.queryAllByRole('button').map((button) => button.textContent);
    expect(names()).toEqual([en.apps.stopped.tryAgain, en.apps.stopped.makePlan]);
    cleanup();
    showBuild(stopped(), { canCreateProject: false, canDeploy: false });
    expect(names()).toEqual([]);
    expect(notice()).not.toBeNull();
    expect(screen.getByText(en.shell.project.whoCanCreate)).toBeTruthy();
  });

  it('has words for no finished stage and no figure, and leaves an unnamed person out', () => {
    showBuild(stopped({ events: [], currentStage: null, creditsSpent: null, stoppedByName: null }));
    const lines = notice().textContent!;
    expect(lines).toContain(copy.stoppedFinishedNone);
    expect(lines).toContain(copy.stoppedCostUnknown);
    expect(lines).not.toContain(copy.stoppedBy.replace('{name}.', '').trim());
  });

  it('arrives from the poll, which then ends', async () => {
    showBuild(buildReading(2));
    polled = stopped();
    await pass(POLL_MS);
    expect(notice()).not.toBeNull();
    expect(polls).toBe(1);
    await pass(POLL_MS * 4);
    expect(polls).toBe(1);
  });

  it('reads in Chinese', () => {
    showBuild(stopped(), {}, { locale: 'zh', messages: zh });
    const { reading_idea, designing_domain } = zh.apps.progress.stage;
    expect(notice().textContent).toContain(zh.apps.stop.stoppedHeading);
    expect(notice().textContent).toContain(`${reading_idea}和${designing_domain}`);
  });
});

describe('a change a person stopped', () => {
  const stopped = (reached: number, over: Partial<ChangeRunReadingDto> = {}) =>
    changeReading(reached, {
      status: 'stopped',
      state: 'stopped',
      endedAt: '2026-12-27T10:05:00.000Z',
      creditsSpent: 23,
      stoppedByName: 'Mara Lindqvist',
      ...over,
    });
  const note = () => document.querySelector<HTMLElement>('[data-run-note="stopped_by_person"]')!;

  it('keeps the four rows and says it under them, with no control', () => {
    showChange(stopped(3));
    const rows = [...document.querySelectorAll<HTMLElement>('[data-stage]')];
    expect(rows.map((row) => row.dataset.mark)).toEqual(['done', 'done', 'stopped', 'waiting']);
    expect(screen.queryByText(en.apps.progress.current)).toBeNull();
    expect(note().getAttribute('role')).toBe('status');
    const { change_entities_schema, change_screens } = en.apps.change.stage;
    expect([...note().querySelectorAll('p')].map((line) => line.textContent)).toEqual([
      copy.stoppedHeading,
      copy.stoppedFinished.replace('{stages}', `${change_entities_schema} and ${change_screens}`),
      copy.stoppedCost.replace('{credits}', '23'),
      copy.stoppedBy.replace('{name}', 'Mara Lindqvist'),
      en.apps.change.run.previousVersion,
    ]);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(
      rows.at(-1)!.compareDocumentPosition(note()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('has words for a run stopped before anything finished or was recorded, for any reader', () => {
    showChange(stopped(1, { creditsSpent: null, stoppedByName: null }), { canDeploy: false });
    expect([...note().querySelectorAll('p')].map((line) => line.textContent)).toEqual([
      copy.stoppedHeading,
      copy.stoppedFinishedNone,
      copy.stoppedCostUnknown,
      en.apps.change.run.previousVersion,
    ]);
  });

  it('arrives from the poll, which then ends, and has the page read itself once', async () => {
    showChange(changeReading(2));
    polled = stopped(2);
    await pass(POLL_MS);
    expect(note()).not.toBeNull();
    expect(refresh).toHaveBeenCalledOnce();
    await pass(POLL_MS * 4);
    expect(polls).toBe(1);
  });
});
