// @vitest-environment happy-dom
// MOTIR-13278 — the stopped states inside the progress view, with the two actions stubbed.
import { cloneElement, Component, type ReactNode } from 'react';
import { redirect } from 'next/navigation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { POLL_MS } from '@/lib/live/sources/planPollSource';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { buildReading } from '../helpers/buildReading';
import { renderWithIntl } from '../helpers/renderWithIntl';

const stubs = vi.hoisted(() => ({
  refresh: vi.fn(),
  tryAgainAction: vi.fn(),
  makePlanAction: vi.fn(),
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: stubs.refresh }),
}));
vi.mock('@/app/(authed)/apps/_actions', () => ({
  tryAgainAction: stubs.tryAgainAction,
  makePlanAction: stubs.makePlanAction,
  retryDeployAction: vi.fn(),
}));

import {
  BuildProgressView,
  type BuildProgressViewProps,
} from '@/app/(authed)/apps/_components/BuildProgressView';

const copy = en.apps.stopped;
const fetchStub = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  fetchStub.mockImplementation(() => new Promise(() => {}));
  vi.stubGlobal('fetch', fetchStub);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const view = (over: Partial<BuildProgressViewProps>) => (
  <BuildProgressView
    appExpired={false}
    projectId="project-1"
    initialChangeRun={null}
    buildRecordId="build-1"
    jobId="job-1"
    outcome="launched"
    failureMessage={null}
    initialReading={null}
    idea={null}
    deploy={null}
    running={null}
    // Stop build, which a stalled build still offers, is stopBuild.test.tsx's.
    canDeploy={false}
    canCreateProject
    {...over}
  />
);
const REASON = 'The code writer gave up.';
const job = (
  state: 'failed' | 'stopped_for_no_credit' | 'stalled',
  reason: string | null = REASON,
) => view({ initialReading: buildReading(4, { state, reason }) });
const FACES = {
  failed: job('failed'),
  stopped_for_no_credit: job('stopped_for_no_credit'),
  launch_failed: view({ jobId: null, outcome: 'failed', failureMessage: REASON }),
  stalled: job('stalled'),
};
const HEADINGS = {
  failed: 'generationFailed',
  stopped_for_no_credit: 'noCredit',
  launch_failed: 'launchFailed',
  stalled: 'stalled',
} as const;
type State = keyof typeof FACES;
const STATES = Object.keys(FACES) as State[];
const withReason = (reason: string) => copy.reason.replace('{reason}', reason);
const withStage = (stage: string) => copy.failingStage.replace('{stage}', stage);

describe('each stopped state', () => {
  it.each(STATES)('%s has its own heading, its reason and the two ways on', (state) => {
    const { container } = renderWithIntl(FACES[state]);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(copy[HEADINGS[state]]);
    expect(screen.getByText(withReason(REASON))).toBeTruthy();
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      copy.tryAgain,
      copy.makePlan,
    ]);
    // Neither progress nor success is claimed beside it, and nothing in it moves.
    expect(screen.queryByText(en.apps.progress.starting)).toBeNull();
    expect(screen.queryByText(en.apps.deploy.heading.online)).toBeNull();
    // The deploy is not reached, and the preview says why it is empty.
    expect(container.querySelector('[data-stage="deploy"]')!.getAttribute('data-mark')).toBe(
      'waiting',
    );
    expect(screen.getByText(en.apps.deploy.preview.notOnline)).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.querySelector('[class*="animate-"]')).toBeNull();
    // The stages stay, in the rail that follows it.
    const notice = container.querySelector('[data-stopped]')!;
    const follows = screen
      .getByRole('list', { name: en.apps.progress.stagesLabel })
      .compareDocumentPosition(notice);
    expect(follows & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it.each(STATES)('%s reads in Chinese', (state) => {
    renderWithIntl(FACES[state], { locale: 'zh', messages: zh });
    const words = zh.apps.stopped;
    expect(screen.getByRole('heading').textContent).toBe(words[HEADINGS[state]]);
    expect(screen.getByRole('button', { name: words.tryAgain })).toBeTruthy();
    expect(screen.getByRole('button', { name: words.makePlan })).toBeTruthy();
  });

  it.each(STATES)('%s offers no way on to a person who may not create a project', (state) => {
    for (const [messages, locale] of [
      [en, 'en'],
      [zh, 'zh'],
    ] as const) {
      const { container, unmount } = renderWithIntl(
        cloneElement(FACES[state], { canCreateProject: false }),
        { locale, messages },
      );
      expect(screen.getByText(messages.shell.project.whoCanCreate)).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
      const notice = within(container.querySelector<HTMLElement>('[data-stopped]')!);
      expect(notice.getByRole('heading').textContent).toBe(messages.apps.stopped[HEADINGS[state]]);
      unmount();
    }
  });

  it('interrupts for a stop, and is polite about a stall', () => {
    for (const state of STATES) {
      const { container, unmount } = renderWithIntl(FACES[state]);
      expect(container.querySelector('[data-stopped]')!.getAttribute('role')).toBe(
        state === 'stalled' ? 'status' : 'alert',
      );
      unmount();
    }
  });
});

describe('where it stopped', () => {
  const stage = en.apps.progress.stage.writing_screens;

  it('a failed build names the failing stage and marks it', () => {
    renderWithIntl(FACES.failed);
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText(withStage(stage))).toBeTruthy();
    expect(within(alert).getByText(en.apps.progress.marker.failed)).toBeTruthy();
    const row = screen.getAllByRole('listitem')[3]!;
    expect(within(row).getByRole('img').getAttribute('aria-label')).toBe(
      en.apps.progress.marker.failed,
    );
  });

  it('a stalled build names its current stage and is never called failed', () => {
    const { container } = renderWithIntl(FACES.stalled);
    const notice = within(container.querySelector<HTMLElement>('[data-stopped]')!);
    expect(notice.getByText(en.apps.progress.current)).toBeTruthy();
    expect(notice.getByText(stage)).toBeTruthy();
    expect(screen.queryByText(copy.generationFailed)).toBeNull();
    expect(screen.queryByText(en.apps.progress.marker.failed)).toBeNull();
  });

  it.each(['failed', 'stalled'] as const)(
    'a %s job with no stage and no reason leaves both lines out',
    (state) => {
      renderWithIntl(view({ initialReading: buildReading(0, { state, reason: '  ' }) }));
      expect(document.body.textContent).not.toContain(copy.failingStage.split('{')[0]!.trim());
      expect(document.body.textContent).not.toContain(copy.reason.split('{')[0]!.trim());
      expect(screen.getAllByRole('button')).toHaveLength(2);
    },
  );
});

describe('the poll under a stopped state', () => {
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

  it.each(['failed', 'stopped_for_no_credit', 'launch_failed'] as const)(
    'reads nothing more once %s',
    async (state) => {
      vi.useFakeTimers();
      renderWithIntl(FACES[state]);
      await pass(POLL_MS * 4);
      expect(fetchStub).not.toHaveBeenCalled();
      expect(stubs.refresh).not.toHaveBeenCalled();
    },
  );

  it('goes back to running when a stalled job reports again', async () => {
    vi.useFakeTimers();
    fetchStub.mockResolvedValue({ ok: true, json: async () => buildReading(5) });
    renderWithIntl(FACES.stalled);
    await pass(POLL_MS);
    expect(screen.queryByText(copy.stalled)).toBeNull();
    expect(screen.getByRole('heading').textContent).toBe(en.apps.progress.stage.finishing);
  });
});

describe('the ways on', () => {
  const press = (name: string) =>
    act(async () => void fireEvent.click(screen.getByRole('button', { name })));
  const ways = [
    [copy.tryAgain, 'tryAgainAction', 'makePlanAction'],
    [copy.makePlan, 'makePlanAction', 'tryAgainAction'],
  ] as const;

  it.each(ways)(
    '%s submits its own action with nothing from the page',
    async (name, own, other) => {
      let settle!: () => void;
      stubs[own].mockReturnValue(new Promise<void>((resolve) => (settle = resolve)));
      renderWithIntl(FACES.failed);
      await press(name);
      expect(stubs[own].mock.calls).toEqual([[]]);
      expect(stubs[other]).not.toHaveBeenCalled();
      // One press at a time, whichever control it is.
      for (const button of screen.getAllByRole('button')) {
        expect((button as HTMLButtonElement).disabled).toBe(true);
      }
      await act(async () => settle());
      expect(screen.getAllByRole('alert')).toHaveLength(1);
    },
  );

  it.each(ways)('%s that fails says so, and its retry submits it again', async (name, own) => {
    stubs[own].mockResolvedValueOnce({ ok: false, code: 'FAILED' });
    stubs[own].mockRejectedValueOnce(new Error('offline'));
    renderWithIntl(FACES.stalled);
    await press(name);
    const words = en.onboarding.choice.error;
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText(words.record)).toBeTruthy();
    const retry = () =>
      within(screen.getByRole('alert')).getByRole('button', { name: words.retry });
    expect(document.activeElement).toBe(retry());
    await act(async () => void fireEvent.click(retry()));
    expect(stubs[own]).toHaveBeenCalledTimes(2);
    expect(within(screen.getByRole('alert')).getByText(words.record)).toBeTruthy();
  });

  it('hands a success’s redirect to the router instead of calling it a failure', async () => {
    let caught: unknown = null;
    class Boundary extends Component<{ children: ReactNode }, { gone: boolean }> {
      override state = { gone: false };
      static getDerivedStateFromError(error: unknown) {
        caught = error;
        return { gone: true };
      }
      override render() {
        return this.state.gone ? null : this.props.children;
      }
    }
    vi.spyOn(console, 'error').mockImplementation(() => {});
    stubs.tryAgainAction.mockImplementation(async () => redirect('/onboarding/build/choice-2'));
    renderWithIntl(<Boundary>{FACES.launch_failed}</Boundary>);
    await press(copy.tryAgain);
    expect(String((caught as { digest: string }).digest)).toContain('/onboarding/build/choice-2');
    expect(screen.queryByText(en.onboarding.choice.error.record)).toBeNull();
  });
});

it('a finished build is not stopped by what its record says', () => {
  renderWithIntl(
    view({
      outcome: 'failed',
      initialReading: buildReading(5, { state: 'succeeded' }),
      deploy: { id: 'deploy-1', state: 'online', failureReason: null, later: null },
    }),
  );
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(en.apps.deploy.heading.online);
});
