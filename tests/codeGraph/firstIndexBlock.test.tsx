// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import type { CodeFirstIndexDTO } from '@/lib/dto/codeContext';

// A REPOSITORY'S FIRST INDEX ON THE /code ROW (MOTIR-12758), against design
// MOTIR-12757 (design/code-context §19, `code-context--first-index-stages.mock.html`):
// the step list, the running and failed blocks, Resume and its refusals, and the
// refresher. The server action and the router are mocked at their seams.

const { refresh, resumeAction } = vi.hoisted(() => ({
  refresh: vi.fn(),
  resumeAction: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/app/(authed)/code/_actions', () => ({ resumeFirstIndexAction: resumeAction }));

const { FirstIndexBlock, FirstIndexRefresher, FIRST_INDEX_REFRESH_MS } =
  await import('@/app/(authed)/code/_components/FirstIndexBlock');

const REF = 'moooon/web';
const COMMIT = 'c'.repeat(40);

const running = (
  overrides: Partial<Extract<CodeFirstIndexDTO, { state: 'running' }>> = {},
): CodeFirstIndexDTO => ({
  state: 'running',
  commit: COMMIT,
  stage: 'parse',
  startedAt: '2026-12-09T10:00:00.000Z',
  count: { done: 1200, total: 4000 },
  ...overrides,
});

const failed = (
  overrides: Partial<Extract<CodeFirstIndexDTO, { state: 'failed' }>> = {},
): CodeFirstIndexDTO => ({
  state: 'failed',
  commit: COMMIT,
  failedStage: 'load',
  resumeFrom: 'load',
  restart: false,
  reason: 'load_failed',
  message: 'the load ran out of time',
  failedAt: '2026-12-09T10:20:00.000Z',
  ...overrides,
});

const stepStates = () =>
  screen
    .getByRole('list', { name: 'Indexing steps' })
    .querySelectorAll('.sr-only')
    .values()
    .map((n) => n.textContent)
    .toArray();

beforeEach(() => {
  resumeAction.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('FirstIndexBlock — running', () => {
  it('marks the steps before the stage done and names each state in words', () => {
    render(<FirstIndexBlock repoRef={REF} view={running()} canResume />);
    expect(stepStates()).toEqual([
      'Download: done',
      'Parse files: in progress',
      'Build the graph: not started',
      'Load the graph: not started',
      'Build search: not started',
    ]);
    expect(screen.getByText(/1,200 of 4,000 files parsed\./)).toBeTruthy();
    expect(screen.getByText(/Started /)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('counts load files on the load stage', () => {
    render(
      <FirstIndexBlock
        repoRef={REF}
        view={running({ stage: 'load', count: { done: 3, total: 9 } })}
        canResume
      />,
    );
    expect(screen.getByText(/3 of 9 load files loaded\./)).toBeTruthy();
  });

  it('a stage without a count, and a queued first index, say only that it waits', () => {
    render(
      <FirstIndexBlock
        repoRef={REF}
        view={running({ stage: 'build', count: null, startedAt: null })}
        canResume
      />,
    );
    expect(screen.getByText('Waiting to start.')).toBeTruthy();
    expect(screen.queryByText(/parsed|loaded/)).toBeNull();
  });

  it('a count on an uncounted stage is not drawn', () => {
    render(
      <FirstIndexBlock
        repoRef={REF}
        view={running({ stage: 'search', count: { done: 1, total: 2 } })}
        canResume
      />,
    );
    expect(screen.queryByText(/of 2/)).toBeNull();
  });
});

describe('FirstIndexBlock — failed', () => {
  it('says where it stopped and why, and offers Resume from that step', () => {
    render(<FirstIndexBlock repoRef={REF} view={failed()} canResume />);
    expect(stepStates()[3]).toBe('Load the graph: stopped here');
    expect(screen.getByText('Indexing stopped at “Load the graph”.')).toBeTruthy();
    expect(screen.getByText('load_failed').tagName).toBe('CODE');
    expect(
      screen.getByText(
        'Resuming continues from “Load the graph”; the steps before it are not run again.',
      ),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume from “Load the graph”' })).toBeTruthy();
  });

  it('an expired attempt offers to start again', () => {
    render(
      <FirstIndexBlock
        repoRef={REF}
        view={failed({ failedStage: 'build', resumeFrom: 'fetch', restart: true })}
        canResume
      />,
    );
    expect(screen.getByText(/has expired/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start indexing again' })).toBeTruthy();
  });

  it('a reader without the key gets no button, and is told who can', () => {
    render(<FirstIndexBlock repoRef={REF} view={failed()} canResume={false} />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(
      screen.getByText('Someone who manages this project’s repositories can resume it.'),
    ).toBeTruthy();
  });

  it('a failure with no reason draws no reason line', () => {
    render(
      <FirstIndexBlock repoRef={REF} view={failed({ reason: null, failedAt: null })} canResume />,
    );
    expect(screen.queryByText(/It failed/)).toBeNull();
  });

  it('Resume calls the action for this row and re-reads the page', async () => {
    render(<FirstIndexBlock repoRef={REF} view={failed()} canResume />);
    fireEvent.click(screen.getByRole('button', { name: /Resume from/ }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(resumeAction).toHaveBeenCalledWith(REF);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['already_running', 'indexing is already running.', true],
    ['nothing_to_resume', 'there is nothing left to resume.', true],
    ['forbidden', 'only someone who manages this project’s repositories can resume it.', true],
    ['unavailable', 'the code graph didn’t answer. Try again.', false],
  ] as const)('a %s refusal says so (refresh: %s)', async (reason, sentence, refreshes) => {
    resumeAction.mockResolvedValue({ ok: false, reason });
    render(<FirstIndexBlock repoRef={REF} view={failed()} canResume />);
    fireEvent.click(screen.getByRole('button', { name: /Resume from/ }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(`Couldn’t resume: ${sentence}`);
    expect(refresh).toHaveBeenCalledTimes(refreshes ? 1 : 0);
  });

  it('pressing again clears the refusal and shows the pending label', async () => {
    resumeAction.mockResolvedValueOnce({ ok: false, reason: 'unavailable' });
    render(<FirstIndexBlock repoRef={REF} view={failed()} canResume />);
    fireEvent.click(screen.getByRole('button', { name: /Resume from/ }));
    await screen.findByRole('alert');
    // The refusal and the button's own label come back in the same commit.
    expect(screen.getByRole('button', { name: /Resume from/ })).toBeTruthy();

    let settle: (v: unknown) => void = () => {};
    resumeAction.mockReturnValueOnce(new Promise((r) => (settle = r)));
    fireEvent.click(screen.getByRole('button', { name: /Resume from/ }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(screen.getByRole('button').textContent).toContain('Resuming…');
    await act(async () => settle({ ok: true }));
  });
});

describe('FirstIndexRefresher', () => {
  it('re-reads the rows on its interval while the tab is visible, and stops when hidden', () => {
    vi.useFakeTimers();
    const view = render(<FirstIndexRefresher />);
    vi.advanceTimersByTime(FIRST_INDEX_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(1);

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(FIRST_INDEX_REFRESH_MS * 3);
    expect(refresh).toHaveBeenCalledTimes(1);

    visibility.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(FIRST_INDEX_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(2);

    view.unmount();
    vi.advanceTimersByTime(FIRST_INDEX_REFRESH_MS * 2);
    expect(refresh).toHaveBeenCalledTimes(2);
    visibility.mockRestore();
  });

  it('starts nothing in a hidden tab', () => {
    vi.useFakeTimers();
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    render(<FirstIndexRefresher />);
    vi.advanceTimersByTime(FIRST_INDEX_REFRESH_MS * 2);
    expect(refresh).not.toHaveBeenCalled();
    visibility.mockRestore();
  });
});
