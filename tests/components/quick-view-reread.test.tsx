// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import type { LinkedPullRequestDto } from '@/lib/dto/github';
import type { QuickViewData, QuickViewDevelopment } from '@/lib/dto/quickView';

// MOTIR-13801 — AN OPEN QUICK VIEW KEEPS ITS PULL-REQUEST ROWS CURRENT.
//
// It read its payload once and never again, so a row kept saying "Conflicts with main"
// after a push had resolved the conflict. Every case runs through BOTH drivers' shared
// read (`useQuickViewRead`), rendered into the real panel.

let searchParamsString = 'peek=PROD-7';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/items',
  useSearchParams: () => new URLSearchParams(searchParamsString),
}));

const updateIssueAction = vi.fn();
vi.mock('@/app/(authed)/items/[key]/edit/actions', () => ({
  updateIssueAction: (...args: unknown[]) => updateIssueAction(...args),
  changeStatusAction: vi.fn(),
}));

import { IssueQuickViewController } from '@/app/(authed)/items/_components/IssueQuickViewController';
import { WorkItemQuickView } from '@/components/planning/WorkItemQuickView';
import {
  QUICK_VIEW_REREAD_MS,
  QUICK_VIEW_REREAD_STALL_MS,
} from '@/components/workItems/useQuickViewRead';
import { ReaderRoutesProvider } from '@/lib/visitor/useReaderRoutes';

const PR: LinkedPullRequestDto = {
  id: 'pr-1',
  title: 'Throttle burst traffic',
  repo: 'moooon/acme',
  number: 41,
  state: 'open',
  ci: 'passing',
  headSha: 'sha-old',
  url: 'https://github.com/moooon/acme/pull/41',
  githubReview: null,
  preview: null,
  readerAccess: null,
  requiredApprovals: { state: 'unknown' },
  baseRef: 'main',
  conflicted: true,
};

const DATA: QuickViewData = {
  folderId: null,
  folderPath: [],
  id: 'cmqvitem00000000000000p7',
  identifier: 'PROD-7',
  title: 'Email + password sign-in',
  projectIdentifier: 'PROD',
  workItemRefs: {},
  kind: 'subtask',
  statusLabel: 'In Progress',
  statusCategory: 'in_progress',
  fixReason: 'conflicted',
  descriptionMd: 'Sign in with email and password.',
  explanationMd: null,
  type: 'code',
  executor: 'coding_agent',
  difficulty: null,
  obsolescence: null,
  obsolescenceNoteMd: null,
  assigneeName: 'Marco Ortiz',
  reporterName: 'Alice Chen',
  priority: 'medium',
  labels: [],
  components: [],
  dueLabel: null,
  sprintName: null,
  storyPoints: null,
  estimateLabel: null,
  customFields: [],
  createdAt: '2026-06-02T00:00:00.000Z',
  updatedAt: '2026-06-10T00:00:00.000Z',
  archived: null,
  parent: null,
  readiness: null,
  pullRequests: [PR],
  repoDelivery: [],
  deliveries: [],
  mergeMembers: [],
  fixGate: null,
  hasChildren: false,
  canPlan: true,
  status: 'in_progress',
  assigneeId: null,
  parentId: null,
  sprintId: null,
  dueDate: null,
  estimateMinutes: null,
  workflow: { statuses: [], transitions: [], policyMode: 'restricted' },
  members: [],
  sprints: [],
  projectComponents: [],
  estimation: {
    estimationStatistic: 'story_points',
    pointScale: 'fibonacci',
    customScaleValues: [],
    canEdit: true,
  },
};

const RESOLVED: LinkedPullRequestDto = {
  ...PR,
  ci: 'running',
  headSha: 'sha-new',
  conflicted: false,
};

/** What the re-read answers: the rows as given, and no fix owed unless said. */
function development(
  pr: LinkedPullRequestDto,
  fix: QuickViewDevelopment['fix'] = { fixReason: null, fixGate: null },
): QuickViewDevelopment {
  return { pullRequests: [pr], repoDelivery: [], deliveries: [], mergeMembers: [], fix };
}

const ok = (body: unknown) => ({ ok: true, json: async () => body });
const REREAD_URL = `/api/work-items/${DATA.id}/development`;

/** What the next re-reads answer; a test swaps it. */
let answer: (init?: RequestInit) => Promise<unknown>;
const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>();
const rereads = () => fetchMock.mock.calls.filter(([url]) => url === REREAD_URL).length;

let visibility: DocumentVisibilityState = 'visible';
async function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
}

async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.clearAllMocks();
  searchParamsString = 'peek=PROD-7';
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  answer = async () => ok(development(RESOLVED));
  updateIssueAction.mockResolvedValue({ ok: true, updatedAt: '2026-06-11T00:00:00.000Z' });
  fetchMock.mockImplementation(async (url, init) =>
    url.startsWith('/api/work-items/peek') ? ok(DATA) : answer(init),
  );
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const conflictPill = () => screen.queryByText(/^Conflicts with/);

async function open(ui = <WorkItemQuickView peekKey="PROD-7" onClose={() => {}} />) {
  const view = render(ui);
  await screen.findByText(PR.title);
  return view;
}

const row = (label: string) =>
  screen.getByText(label, { selector: 'dt' }).parentElement as HTMLElement;

describe('an open quick view re-reads its pull requests', () => {
  it.each([
    ['the ?peek= driver', () => <IssueQuickViewController />],
    ['the canvas driver', () => <WorkItemQuickView peekKey="PROD-7" onClose={() => {}} />],
  ])('%s: a resolved conflict gives way to the new commit’s checks', async (_name, ui) => {
    await open(ui());
    expect(conflictPill()).toBeTruthy();
    expect(rereads()).toBe(0);

    await pass(QUICK_VIEW_REREAD_MS);

    expect(conflictPill()).toBeNull();
    expect(screen.getByText('Checks running')).toBeTruthy();
    // The payload itself is read once; only the rows are read again.
    expect(fetchMock.mock.calls.filter(([url]) => url.includes('/peek?'))).toHaveLength(1);
  });

  it('keeps reading: the CI state and then the pull request’s own state reach the row', async () => {
    await open();
    await pass(QUICK_VIEW_REREAD_MS);
    expect(screen.getByText('Checks running')).toBeTruthy();

    answer = async () => ok(development({ ...RESOLVED, ci: 'failing' }));
    await pass(QUICK_VIEW_REREAD_MS);
    expect(screen.getByText('Checks failing')).toBeTruthy();
    expect(screen.queryByText('Merged')).toBeNull();

    answer = async () => ok(development({ ...RESOLVED, state: 'merged', ci: 'passing' }));
    await pass(QUICK_VIEW_REREAD_MS);
    expect(screen.getByText('Merged')).toBeTruthy();
  });

  it('clears the header’s To fix tag with the conflict, and raises it again', async () => {
    await open();
    expect(screen.getAllByText(/^To fix/).length).toBeGreaterThan(0);

    await pass(QUICK_VIEW_REREAD_MS);
    expect(screen.queryByText(/^To fix/)).toBeNull();

    answer = async () => ok(development(PR, { fixReason: 'conflicted', fixGate: null }));
    await pass(QUICK_VIEW_REREAD_MS);
    expect(screen.getAllByText(/^To fix/).length).toBeGreaterThan(0);
  });
});

describe('a re-read does not disturb the open view', () => {
  it('leaves an editor open, then a saved edit standing', async () => {
    await open();
    fireEvent.click(within(row('Priority')).getByRole('button', { name: 'Edit Priority' }));
    await screen.findByRole('option', { name: 'High' });

    await pass(QUICK_VIEW_REREAD_MS);
    expect(conflictPill()).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: 'High' }));
    await waitFor(() => expect(updateIssueAction).toHaveBeenCalledTimes(1));

    answer = async () => ok(development({ ...RESOLVED, ci: 'passing' }));
    await pass(QUICK_VIEW_REREAD_MS);
    expect(screen.getByText('Checks passing')).toBeTruthy();
    expect(within(row('Priority')).getByText('High')).toBeTruthy();
  });

  it('shows the content, not the loading state, while a re-read is out', async () => {
    answer = () => new Promise(() => {});
    await open();
    await pass(QUICK_VIEW_REREAD_MS);
    expect(rereads()).toBe(1);
    expect(screen.getByText(DATA.title)).toBeTruthy();
    expect(screen.getByText(PR.title)).toBeTruthy();
  });

  it.each<[string, () => Promise<unknown>]>([
    ['a refusal', async () => ({ ok: false, json: async () => ({ code: 'NOT_FOUND' }) })],
    ['a network error', async () => Promise.reject(new TypeError('Failed to fetch'))],
    ['an empty body', async () => ok(null)],
    ['a body without the fix facts', async () => ok({ ...development(RESOLVED), fix: undefined })],
  ])('%s keeps what is shown, and the next read is still made', async (_name, failure) => {
    answer = failure;
    await open();
    await pass(QUICK_VIEW_REREAD_MS);
    expect(rereads()).toBe(1);
    expect(conflictPill()).toBeTruthy();
    expect(screen.getByText(DATA.title)).toBeTruthy();

    answer = async () => ok(development(RESOLVED));
    await pass(QUICK_VIEW_REREAD_MS);
    expect(conflictPill()).toBeNull();
  });

  it('an answer that moved nothing changes nothing', async () => {
    answer = async () => ok(development(PR, { fixReason: 'conflicted', fixGate: null }));
    const { container } = await open();
    const before = container.ownerDocument.body.innerHTML;
    await pass(QUICK_VIEW_REREAD_MS);
    expect(rereads()).toBe(1);
    expect(container.ownerDocument.body.innerHTML).toBe(before);
  });
});

describe('when it reads', () => {
  it('abandons a read that hangs, and never runs two at once', async () => {
    answer = (init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError')));
      });
    await open();
    await pass(QUICK_VIEW_REREAD_MS);
    await setVisibility('visible');
    expect(rereads()).toBe(1);

    answer = async () => ok(development(RESOLVED));
    await pass(QUICK_VIEW_REREAD_STALL_MS + QUICK_VIEW_REREAD_MS);
    expect(rereads()).toBe(2);
    expect(conflictPill()).toBeNull();
  });

  it('is quiet in a hidden tab, and reads at once when the tab is shown again', async () => {
    await open();
    await setVisibility('hidden');
    await pass(QUICK_VIEW_REREAD_MS * 4);
    expect(rereads()).toBe(0);

    await setVisibility('visible');
    expect(rereads()).toBe(1);
    await waitFor(() => expect(conflictPill()).toBeNull());
  });

  it('a read that ends in a hidden tab times no other', async () => {
    let finish: (value: unknown) => void = () => {};
    answer = () => new Promise((resolve) => (finish = resolve));
    await open();
    await pass(QUICK_VIEW_REREAD_MS);
    await setVisibility('hidden');
    await act(async () => finish(ok(development(RESOLVED))));
    await pass(QUICK_VIEW_REREAD_MS * 4);
    expect(rereads()).toBe(1);
  });

  it('stops when the view is closed, aborting the read that is out', async () => {
    let signal: AbortSignal | null | undefined;
    answer = (init) => {
      signal = init?.signal;
      return new Promise(() => {});
    };
    const view = await open();
    await pass(QUICK_VIEW_REREAD_MS);
    expect(signal?.aborted).toBe(false);

    view.rerender(<WorkItemQuickView peekKey={null} onClose={() => {}} />);
    expect(signal?.aborted).toBe(true);
    await setVisibility('visible');
    await pass(QUICK_VIEW_REREAD_MS * 4);
    expect(rereads()).toBe(1);
  });

  it('an answer that lands after the close is dropped and times no other read', async () => {
    let finish: (value: unknown) => void = () => {};
    answer = () => new Promise((resolve) => (finish = resolve));
    const view = await open();
    await pass(QUICK_VIEW_REREAD_MS);
    view.rerender(<WorkItemQuickView peekKey={null} onClose={() => {}} />);
    await act(async () => finish(ok(development(RESOLVED))));
    await pass(QUICK_VIEW_REREAD_MS * 4);
    expect(rereads()).toBe(1);
  });

  it('a swap to another item stops reading the first', async () => {
    const view = await open();
    fetchMock.mockImplementation(async (url: string) =>
      url.startsWith('/api/work-items/peek')
        ? ok({ ...DATA, id: 'other-id', identifier: 'PROD-8', title: 'Another item' })
        : ok(development(RESOLVED)),
    );
    view.rerender(<WorkItemQuickView peekKey="PROD-8" onClose={() => {}} />);
    await screen.findByText('Another item');
    await pass(QUICK_VIEW_REREAD_MS);
    expect(rereads()).toBe(0);
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/work-items/other-id/development',
      expect.anything(),
    );
    expect(conflictPill()).toBeNull();
  });

  it('never re-reads for a Visitor, whose view carries no pull request', async () => {
    render(
      <ReaderRoutesProvider identifier="PROD">
        <WorkItemQuickView peekKey="PROD-7" onClose={() => {}} />
      </ReaderRoutesProvider>,
    );
    await screen.findByText(DATA.title);
    await pass(QUICK_VIEW_REREAD_MS * 2);
    expect(rereads()).toBe(0);
  });
});
