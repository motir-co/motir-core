// @vitest-environment happy-dom
// MOTIR-13489 — a build that succeeded, by what became of its deploy: the header, the deploy
// row, the preview, and Try again for a person who may deploy.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { directDeployFailureLabel } from '@/lib/hosting/directDeployFailure';
import { POLL_MS } from '@/lib/live/sources/planPollSource';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { buildReading } from '../helpers/buildReading';
import { holdFramePages } from '../helpers/holdFramePages';
import { renderWithIntl } from '../helpers/renderWithIntl';

const stubs = vi.hoisted(() => ({ refresh: vi.fn(), retryDeployAction: vi.fn() }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: stubs.refresh }),
}));
vi.mock('@/app/(authed)/apps/_actions', () => ({
  tryAgainAction: vi.fn(),
  makePlanAction: vi.fn(),
  retryDeployAction: stubs.retryDeployAction,
}));

import {
  BuildProgressView,
  type BuildProgressViewProps,
} from '@/app/(authed)/apps/_components/BuildProgressView';
import type { BuildDeploy } from '@/app/(authed)/apps/_components/buildPhase';

const copy = en.apps.deploy;
const { marker } = en.apps.progress;
const ADDRESS = 'dog-walks--acme.motir.site';
const RUNNING = { releaseId: 'release-1', address: ADDRESS };
const succeeded = buildReading(5, { state: 'succeeded', endedAt: '2026-12-23T10:05:00.000Z' });
const deployed = (state: string, over: Partial<BuildDeploy> = {}) =>
  ({ id: 'deploy-1', state, failureReason: null, later: null, ...over }) as BuildDeploy;
const failed = deployed('failed', { failureReason: 'release_failed' });

const view = (over: Partial<BuildProgressViewProps>) => (
  <BuildProgressView
    appExpired={false}
    projectId="project-1"
    initialChangeRun={null}
    buildRecordId="build-1"
    jobId="job-1"
    outcome="launched"
    failureMessage={null}
    initialReading={succeeded}
    idea={null}
    deploy={null}
    running={null}
    canDeploy
    canCreateProject
    {...over}
  />
);

beforeEach(() => {
  vi.resetAllMocks();
  holdFramePages();
  vi.stubGlobal('fetch', () => new Promise(() => {}));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const show = (over: Partial<BuildProgressViewProps>, intl = {}) => renderWithIntl(view(over), intl);
const headline = () => screen.getByRole('heading', { level: 1 });
const row = () => document.querySelector<HTMLElement>('[data-stage="deploy"]')!;
const rowMark = () => within(row()).getByRole('img').getAttribute('aria-label');
const openApp = () => screen.queryByRole('link', { name: en.apps.progress.openApp });
const frame = () => document.querySelector('iframe');
const retry = () => screen.queryByRole('button', { name: copy.tryAgain });
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const press = (name: string) =>
  act(async () => void fireEvent.click(screen.getByRole('button', { name })));

describe('what each deploy state shows', () => {
  it('going online: nobody is asked for anything, and there is no app to open yet', () => {
    show({ deploy: deployed('going_online') });
    expect(headline().textContent).toBe(copy.heading.goingOnline);
    expect(rowMark()).toBe(marker.inProgress);
    expect(row().getAttribute('aria-current')).toBe('step');
    expect(within(row()).getByText(en.apps.progress.current)).toBeTruthy();
    expect(screen.getByText(copy.preview.expected).getAttribute('role')).toBe('status');
    expect(openApp()).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('online: the running app is the preview, and its address is under the row', () => {
    show({ deploy: deployed('online'), running: RUNNING });
    expect(headline().textContent).toBe(copy.heading.online);
    expect(screen.getByText(copy.ready)).toBeTruthy();
    expect(rowMark()).toBe(marker.done);
    expect(within(row()).getByText(ADDRESS)).toBeTruthy();
    expect(row().hasAttribute('aria-current')).toBe(false);
    expect(frame()!.getAttribute('src')).toBe(`https://${ADDRESS}`);
    expect(screen.getByRole('region', { name: en.apps.appPage.frameRegionName })).toBeTruthy();
    expect(openApp()).toBeTruthy();
  });

  it.each([
    ['its address is not on record', { releaseId: 'release-1', address: null }],
    ['nothing says where it runs', null],
  ])('online, but %s: the app cannot be reached, with no address made up', (_name, running) => {
    show({ deploy: deployed('online'), running });
    expect(headline().textContent).toBe(copy.heading.online);
    expect(screen.getByText(en.apps.appPage.unreachableBodyNoAddress)).toBeTruthy();
    expect(frame()).toBeNull();
  });

  it('a later version going online leaves the running one in the preview', () => {
    show({ deploy: deployed('going_online'), running: RUNNING });
    expect(headline().textContent).toBe(copy.heading.goingOnline);
    expect(frame()).toBeTruthy();
    expect(openApp()).toBeTruthy();
    expect(within(row()).queryByText(ADDRESS)).toBeNull();
  });

  it('opens the new version in the preview once it is live', () => {
    const { rerender } = show({ deploy: deployed('going_online'), running: RUNNING });
    const before = frame();
    rerender(
      view({ deploy: deployed('online'), running: { releaseId: 'release-2', address: ADDRESS } }),
    );
    expect(frame()).not.toBe(before);
    expect(frame()!.getAttribute('src')).toBe(`https://${ADDRESS}`);
  });

  it.each(['image_build_failed', 'release_failed', 'release_in_progress', 'unknown'] as const)(
    'failed with %s: the reason in words, and never success',
    (failureReason) => {
      show({ deploy: deployed('failed', { failureReason }) });
      expect(headline().textContent).toBe(copy.heading.failed);
      expect(rowMark()).toBe(marker.failed);
      const key = directDeployFailureLabel(failureReason).labelKey.split('.')[1] as 'unknown';
      const reason = en.apps.stopped.reason.replace('{reason}', copy.reason[key]);
      expect(within(screen.getByRole('alert')).getByText(reason)).toBeTruthy();
      expect(document.body.textContent).not.toContain(failureReason);
      expect(screen.getByText(copy.preview.notOnline)).toBeTruthy();
      expect(screen.queryByText(copy.ready)).toBeNull();
      expect(screen.queryByText(copy.previousVersion)).toBeNull();
      expect(openApp()).toBeNull();
    },
  );

  it('failed, and the app has expired since: no way to try again, and nobody named who could', () => {
    show({ deploy: { ...deployed('failed') }, running: RUNNING, appExpired: true });
    expect(retry()).toBeNull();
    expect(screen.queryByText(copy.whoCan)).toBeNull();
    expect(screen.queryByText(copy.previousVersion)).toBeNull();
  });

  it('failed over a running app says the previous version still runs, and shows it', () => {
    show({ deploy: failed, running: RUNNING });
    expect(within(screen.getByRole('alert')).getByText(copy.previousVersion)).toBeTruthy();
    expect(frame()).toBeTruthy();
    expect(openApp()).toBeTruthy();
    expect(within(row()).queryByText(ADDRESS)).toBeNull();
  });

  it.each(['failed', 'going_online'])(
    'a later change is online over a first deploy that is %s: the app is ready, with no notice',
    (state) => {
      show({ deploy: { ...failed, ...deployed(state, { later: 'online' }) }, running: RUNNING });
      expect(headline().textContent).toBe(copy.heading.online);
      expect(screen.getByText(copy.ready)).toBeTruthy();
      expect(rowMark()).toBe(marker.done);
      expect(within(row()).getByText(ADDRESS)).toBeTruthy();
      expect(frame()).toBeTruthy();
      expect(openApp()).toBeTruthy();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText(copy.previousVersion)).toBeNull();
      expect(retry()).toBeNull();
    },
  );

  it.each([true, false])(
    'failed, and a later change is not online yet: the reason, with nothing to press (may deploy: %s)',
    (canDeploy) => {
      show({ deploy: { ...failed, later: 'not_online' }, canDeploy });
      expect(headline().textContent).toBe(copy.heading.failed);
      const reason = en.apps.stopped.reason.replace('{reason}', copy.reason.releaseFailed);
      expect(within(screen.getByRole('alert')).getByText(reason)).toBeTruthy();
      expect(retry()).toBeNull();
      expect(screen.queryByText(copy.whoCan)).toBeNull();
    },
  );

  it('a build that was never given a deploy is not online, with no reason made up', () => {
    show({});
    expect(headline().textContent).toBe(copy.heading.failed);
    expect(document.body.textContent).not.toContain(en.apps.stopped.reason.split('{')[0]!.trim());
    expect(retry()).toBeTruthy();
  });

  it('an app that runs with no deploy on record is ready', () => {
    show({ running: RUNNING });
    expect(headline().textContent).toBe(copy.heading.online);
    expect(frame()).toBeTruthy();
  });

  it('a state it does not know is a read error, never the nearest one', () => {
    show({ deploy: deployed('paused'), running: RUNNING });
    expect(screen.getByText(en.apps.readError.title)).toBeTruthy();
    expect(screen.queryByTestId('build-page')).toBeNull();
  });

  it('reads in Chinese, naming no repository or commit in any state', () => {
    const states = [deployed('going_online'), deployed('online'), failed];
    const headings = [zh.apps.deploy.heading.goingOnline, zh.apps.deploy.heading.online];
    headings.push(zh.apps.deploy.heading.failed);
    states.forEach((deploy, i) => {
      const { unmount } = show({ deploy, running: RUNNING }, { locale: 'zh', messages: zh });
      expect(headline().textContent).toBe(headings[i]);
      expect(document.body.textContent).not.toMatch(/仓库|代码库|提交|repositor|commit/i);
      unmount();
    });
  });
});

describe('the page reads itself again', () => {
  it('only while a deploy is going online', async () => {
    vi.useFakeTimers();
    const { rerender } = show({ deploy: deployed('going_online') });
    await pass(POLL_MS);
    await pass(POLL_MS);
    expect(stubs.refresh).toHaveBeenCalledTimes(2);
    rerender(view({ deploy: deployed('online'), running: RUNNING }));
    await pass(POLL_MS * 3);
    expect(stubs.refresh).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['failed', { deploy: failed }],
    ['never deployed', {}],
  ])('not once it is %s', async (_name, over) => {
    vi.useFakeTimers();
    show(over);
    await pass(POLL_MS * 3);
    expect(stubs.refresh).not.toHaveBeenCalled();
  });

  it('for the deploy of a build the poll saw end before the page had read one', async () => {
    vi.useFakeTimers();
    // The job's poll is answered; the change conversation's own read is held open.
    vi.stubGlobal('fetch', (url: string) =>
      url.startsWith('/api/apps/change')
        ? new Promise(() => {})
        : Promise.resolve({ ok: true, json: async () => succeeded }),
    );
    show({ initialReading: buildReading(4) });
    await pass(POLL_MS);
    expect(headline().textContent).toBe(copy.heading.goingOnline);
    await pass(POLL_MS);
    expect(stubs.refresh).toHaveBeenCalled();
  });
});

describe('Try again', () => {
  it('puts the failed deploy online again and reads the page, with focus on the heading', async () => {
    let settle!: (value: unknown) => void;
    stubs.retryDeployAction.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    show({ deploy: failed });
    await press(copy.tryAgain);
    expect(stubs.retryDeployAction.mock.calls).toEqual([['deploy-1']]);
    expect((retry() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(retry()!);
    expect(stubs.retryDeployAction).toHaveBeenCalledTimes(1);
    await act(async () => settle({ ok: true, state: 'going_online' }));
    expect(stubs.refresh).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(headline());
  });

  it('asks for a deploy when the build never got one', async () => {
    stubs.retryDeployAction.mockResolvedValue({ ok: true, state: 'going_online' });
    show({});
    await press(copy.tryAgain);
    expect(stubs.retryDeployAction.mock.calls).toEqual([[null]]);
  });

  it.each(['NOT_MOVABLE', 'NOT_FOUND'])(
    'reads the page again, with no alert, when the deploy already moved (%s)',
    async (code) => {
      stubs.retryDeployAction.mockResolvedValue({ ok: false, code });
      show({ deploy: failed });
      await press(copy.tryAgain);
      expect(stubs.refresh).toHaveBeenCalledTimes(1);
      expect(screen.getAllByRole('alert')).toHaveLength(1);
    },
  );

  it.each([
    ['refused', () => Promise.resolve({ ok: false, code: 'FORBIDDEN' }), copy.refused],
    ['failed', () => Promise.resolve({ ok: false, code: 'FAILED' }), copy.actionFailed],
    ['cut off', () => Promise.reject(new Error('offline')), copy.actionFailed],
  ])('that was %s says so, and Retry makes the same call', async (_name, answer, words) => {
    stubs.retryDeployAction.mockImplementation(answer);
    show({ deploy: failed });
    await press(copy.tryAgain);
    expect(screen.getByText(words)).toBeTruthy();
    expect(stubs.refresh).not.toHaveBeenCalled();
    const again = screen.getByRole('button', { name: copy.retry });
    expect(document.activeElement).toBe(again);
    stubs.retryDeployAction.mockResolvedValue({ ok: true, state: 'going_online' });
    await press(copy.retry);
    expect(stubs.retryDeployAction.mock.calls).toEqual([['deploy-1'], ['deploy-1']]);
    expect(screen.queryByText(words)).toBeNull();
  });

  it('is withheld from a person who may not deploy, who reads who can', () => {
    for (const deploy of [failed, null]) {
      const { unmount } = show({ deploy, canDeploy: false });
      expect(within(screen.getByRole('alert')).getByText(copy.whoCan)).toBeTruthy();
      expect(screen.queryByRole('button')).toBeNull();
      unmount();
    }
  });
});
