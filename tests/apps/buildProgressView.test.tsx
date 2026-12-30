// @vitest-environment happy-dom
// MOTIR-13277 — the live progress view over a stubbed poll endpoint and a fake clock.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import type { GenerationJobProgressDto } from '@/lib/dto/buildProgress';
import { STALL_MS } from '@/lib/hooks/useGeneratingPlanPoll';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { GENERATION_STAGE_TEXT, GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import { POLL_MS } from '@/lib/live/sources/planPollSource';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { buildReading, JOB_STARTED_AT } from '../helpers/buildReading';
import { renderWithIntl } from '../helpers/renderWithIntl';

const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh }),
}));

import { formatElapsed } from '@/app/(authed)/apps/_components/BuildElapsedTime';
import {
  BuildProgressView,
  type BuildProgressViewProps,
} from '@/app/(authed)/apps/_components/BuildProgressView';

const copy = en.apps.progress;
const deployCopy = en.apps.deploy;

interface Call {
  url: string;
  signal: AbortSignal;
  answer: (reading: GenerationJobProgressDto) => Promise<void>;
  fail: (status?: number) => Promise<void>;
}
let calls: Call[];
let conversationReads: string[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse(JOB_STARTED_AT) + 65_000);
  refresh.mockReset();
  calls = [];
  conversationReads = [];
  vi.stubGlobal('fetch', (url: string, init: { signal: AbortSignal }) => {
    // The change conversation's own read is held open: it is another surface's test.
    if (url.startsWith('/api/apps/change')) {
      conversationReads.push(url);
      return new Promise(() => {});
    }
    return new Promise((resolve, reject) => {
      const settle = (res: Partial<Response>) =>
        act(async () => {
          resolve(res);
          await vi.advanceTimersByTimeAsync(0);
        });
      init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      calls.push({
        url,
        signal: init.signal,
        answer: (reading) => settle({ ok: true, json: async () => reading }),
        fail: (status = 500) => settle({ ok: false, status }),
      });
    });
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const props = (over: Partial<BuildProgressViewProps> = {}): BuildProgressViewProps => ({
  projectId: 'project-1',
  buildRecordId: 'build-1',
  jobId: 'job-1',
  outcome: 'launched',
  failureMessage: null,
  initialReading: buildReading(0),
  initialChangeRun: null,
  idea: 'A booking page for my dog-walking business',
  deploy: { id: 'deploy-1', state: 'online', failureReason: null, later: null },
  running: { releaseId: 'release-1', address: null },
  appExpired: false,
  canDeploy: true,
  canCreateProject: true,
  ...over,
});
const show = (over: Partial<BuildProgressViewProps> = {}, intl = {}) =>
  renderWithIntl(<BuildProgressView {...props(over)} />, intl);
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const headline = () => screen.getByRole('heading', { level: 1 }).textContent;
/** The stage rows alone: the activity list below them draws items of its own. */
const rows = () => screen.getAllByRole('listitem').filter((row) => row.dataset.stage !== undefined);
const marks = () => rows().map((row) => within(row).getByRole('img').getAttribute('aria-label'));

describe('what the view shows', () => {
  it('is starting before the first event, with every stage waiting', () => {
    show();
    expect(headline()).toBe(copy.starting);
    expect(marks()).toEqual(Array(6).fill(copy.marker.waiting));
    expect(rows().some((row) => row.hasAttribute('aria-current'))).toBe(false);
  });

  it('lists the five stages and the deploy in order, with the reached ones done and the last one current', () => {
    show({ initialReading: buildReading(3) });
    const list = screen.getByRole('list', { name: copy.stagesLabel });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((row) => row.dataset.stage),
    ).toEqual([...GENERATION_STAGES, 'deploy']);
    const { done, inProgress, waiting } = copy.marker;
    expect(marks()).toEqual([done, done, inProgress, waiting, waiting, waiting]);
    const current = rows().filter((row) => row.getAttribute('aria-current') === 'step');
    expect(current.map((row) => row.dataset.stage)).toEqual(['writing_schema']);
    expect(within(current[0]!).getByText(copy.current)).toBeTruthy();
    expect(screen.getAllByText(copy.current)).toHaveLength(1);
    expect(headline()).toBe(copy.stage.writing_schema);
    expect(screen.getAllByRole('status')[0]!.textContent).toBe(copy.stage.writing_schema);
  });

  it('says the stages in the reader’s language, never the stored English', () => {
    show({ initialReading: buildReading(2) }, { locale: 'zh', messages: zh });
    for (const [index, stage] of GENERATION_STAGES.entries()) {
      expect(rows()[index]!.textContent).toContain(zh.apps.progress.stage[stage]);
      expect(document.body.textContent).not.toContain(GENERATION_STAGE_TEXT[stage]);
    }
  });

  it('is ready once the job succeeded, with one way into the app', () => {
    const endedAt = new Date(Date.parse(JOB_STARTED_AT) + 3_723_000).toISOString();
    // A stage the job never reported is finished too, because the build is.
    show({ initialReading: buildReading(3, { state: 'succeeded', endedAt }) });
    expect(headline()).toBe(deployCopy.heading.online);
    const link = screen.getByRole('link', { name: copy.openApp });
    expect(link.getAttribute('href')).toBe(builtAppPageHref('build-1'));
    expect(screen.getAllByRole('link')).toHaveLength(1);
    expect(marks()).toEqual(Array(6).fill(copy.marker.done));
    expect(rows().some((row) => row.hasAttribute('aria-current'))).toBe(false);
    expect(screen.getByRole('timer').textContent).toBe('01:02:03');
  });

  it.each([
    ['failed', copy.marker.failed],
    ['stopped_for_no_credit', copy.marker.stopped],
    ['stopped', copy.marker.stopped],
    ['stalled', copy.marker.inProgress],
  ] as const)('keeps the stages of a %s job and claims nothing beside them', (state, mark) => {
    show({ initialReading: buildReading(2, { state }) });
    expect(marks()[1]).toBe(mark);
    expect(rows()[1]!.getAttribute('aria-current')).toBe('step');
    expect(screen.queryByText(copy.starting)).toBeNull();
    expect(screen.queryByText(deployCopy.heading.online)).toBeNull();
  });

  it('counts the time from the job’s start, each second, and holds it at the end', async () => {
    show({ initialReading: buildReading(1) });
    const timer = screen.getByRole('timer', { name: copy.elapsedLabel });
    expect(timer.textContent).toBe('01:05');
    await pass(2000);
    expect(timer.textContent).toBe('01:07');
    await pass(POLL_MS - 2000);
    const endedAt = new Date(Date.parse(JOB_STARTED_AT) + 66_000).toISOString();
    await calls[0]!.answer(buildReading(5, { state: 'succeeded', endedAt }));
    expect(timer.textContent).toBe('01:06');
    await pass(5000);
    expect(timer.textContent).toBe('01:06');
  });

  it('never counts below zero, and shows hours only once there is one', () => {
    expect(formatElapsed(-5000)).toBe('00:00');
    expect(formatElapsed(59_999)).toBe('00:59');
    expect(formatElapsed(3_600_000)).toBe('01:00:00');
  });

  it('renders the time on the server from the request’s own instant', () => {
    const html = renderToString(
      <NextIntlClientProvider
        locale="en"
        messages={en}
        now={new Date(Date.parse(JOB_STARTED_AT) + 9000)}
      >
        <BuildProgressView {...props({ initialReading: buildReading(1) })} />
      </NextIntlClientProvider>,
    );
    expect(html).toContain('00:09');
  });
});

describe('the poll', () => {
  it('reads the job’s own endpoint on the cadence and moves the view', async () => {
    show();
    expect(calls).toHaveLength(0);
    await pass(POLL_MS);
    expect(calls.map((c) => c.url)).toEqual(['/api/generation-jobs/job-1/progress']);
    await calls[0]!.answer(buildReading(1));
    expect(headline()).toBe(copy.stage.reading_idea);
    await pass(POLL_MS);
    expect(calls).toHaveLength(2);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('never starts a read behind one in flight, and abandons one that hangs', async () => {
    show();
    await pass(POLL_MS * 3);
    expect(calls).toHaveLength(1);
    await pass(STALL_MS);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.signal.aborted).toBe(true);
    await calls[1]!.answer(buildReading(4));
    expect(headline()).toBe(copy.stage.writing_screens);
  });

  it('drops an answer older than the one already shown', async () => {
    // An abort that arrives after the answer did cannot take it back.
    show();
    await pass(POLL_MS + STALL_MS + POLL_MS);
    await calls[1]!.answer(buildReading(4));
    await calls[0]!.answer(buildReading(1));
    expect(headline()).toBe(copy.stage.writing_screens);
  });

  it('keeps the last reading through a failed read, and reads again', async () => {
    show({ initialReading: buildReading(2) });
    await pass(POLL_MS);
    await calls[0]!.fail();
    expect(headline()).toBe(copy.stage.designing_domain);
    expect(screen.queryByText(en.apps.readError.title)).toBeNull();
    await pass(POLL_MS);
    await calls[1]!.answer(buildReading(3));
    expect(headline()).toBe(copy.stage.writing_schema);
  });

  it('shows the read error only when it never had a reading, and leaves it on one', async () => {
    show({ initialReading: null });
    expect(headline()).toBe(copy.starting);
    await pass(POLL_MS);
    await calls[0]!.fail(404);
    fireEvent.click(screen.getByRole('button', { name: en.apps.readError.retry }));
    expect(refresh).toHaveBeenCalledTimes(1);
    await pass(POLL_MS);
    await calls[1]!.answer(buildReading(1));
    expect(screen.queryByText(en.apps.readError.title)).toBeNull();
    expect(headline()).toBe(copy.stage.reading_idea);
  });

  it('mounts the change conversation only once the first build has succeeded', async () => {
    const conversation = () => screen.queryByTestId('change-conversation');
    show({ canDeploy: true });
    expect(conversation()).toBeNull();
    await pass(POLL_MS);
    await calls[0]!.answer(buildReading(4));
    // Nothing of it before the build ends: no composer, no control, no empty place.
    expect(conversation()).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText(en.apps.change.title)).toBeNull();
    expect(conversationReads).toHaveLength(0);
    await pass(POLL_MS);
    await calls[1]!.answer(buildReading(5, { state: 'succeeded', endedAt: JOB_STARTED_AT }));
    expect(conversation()).not.toBeNull();
    expect(conversationReads).toEqual(['/api/apps/change?projectId=project-1']);
    // It sits in the rail under the stages, and leaves the page its one h1.
    const rail = document.querySelector('aside')!;
    expect(rail.contains(conversation())).toBe(true);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it.each(['failed', 'stopped_for_no_credit', 'stalled'] as const)(
    'mounts nothing of the conversation for a build that is %s',
    (state) => {
      show({ initialReading: buildReading(3, { state }) });
      expect(screen.queryByTestId('change-conversation')).toBeNull();
      expect(conversationReads).toHaveLength(0);
    },
  );

  it.each(['succeeded', 'failed', 'stopped_for_no_credit', 'stopped'] as const)(
    'stops when the job is %s',
    async (state) => {
      show();
      await pass(POLL_MS);
      await calls[0]!.answer(buildReading(5, { state, endedAt: JOB_STARTED_AT }));
      await pass(POLL_MS * 4);
      expect(calls).toHaveLength(1);
      cleanup();
      show({ initialReading: buildReading(5, { state, endedAt: JOB_STARTED_AT }) });
      await pass(POLL_MS * 4);
      expect(calls).toHaveLength(1);
      expect(refresh).not.toHaveBeenCalled();
    },
  );

  it('keeps reading a stalled job, which may report again', async () => {
    show({ initialReading: buildReading(2, { state: 'stalled' }) });
    await pass(POLL_MS);
    await calls[0]!.answer(buildReading(3));
    expect(headline()).toBe(copy.stage.writing_schema);
  });

  it('is aborted on unmount', async () => {
    const { unmount } = show();
    await pass(POLL_MS);
    unmount();
    expect(calls[0]!.signal.aborted).toBe(true);
    await pass(POLL_MS * 4);
    expect(calls).toHaveLength(1);
  });

  it('follows a new job, showing that job’s events and dropping the old read', async () => {
    const { rerender } = show({ initialReading: buildReading(4) });
    await pass(POLL_MS);
    rerender(
      <BuildProgressView
        {...props({ jobId: 'job-2', initialReading: buildReading(1, { jobId: 'job-2' }) })}
      />,
    );
    expect(calls[0]!.signal.aborted).toBe(true);
    expect(headline()).toBe(copy.stage.reading_idea);
    await pass(POLL_MS);
    expect(calls[1]!.url).toBe('/api/generation-jobs/job-2/progress');
    await calls[1]!.answer(buildReading(2, { jobId: 'job-2' }));
    expect(headline()).toBe(copy.stage.designing_domain);
  });
});

describe('a build that names no job', () => {
  it('is starting, and reads the page again on the cadence', async () => {
    const { rerender } = show({
      jobId: null,
      buildRecordId: null,
      outcome: null,
      initialReading: null,
    });
    expect(headline()).toBe(copy.starting);
    expect(screen.queryByRole('timer')).toBeNull();
    // One act per tick: React settles the refresh's transition between them.
    await pass(POLL_MS);
    await pass(POLL_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(0);
    rerender(<BuildProgressView {...props()} />);
    await pass(POLL_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(1);
  });

  it('reads nothing once its launch ended failed, and does not say it is starting', async () => {
    show({ jobId: null, outcome: 'failed', failureMessage: 'No room.', initialReading: null });
    expect(screen.queryByText(copy.starting)).toBeNull();
    await pass(POLL_MS * 3);
    expect(refresh).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });
});
