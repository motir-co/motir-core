// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import type { ReleaseCardsReviewDto, ReleaseReviewCardDto } from '@/lib/dto/releases';
import type { SprintDto } from '@/lib/dto/sprints';
import type { WorkItemSummaryDto } from '@/lib/dto/workItems';
import type { WorkflowDto } from '@/lib/dto/workflows';
import type { PermissionKey } from '@/lib/permissions/catalog';

// Setting a release from the backlog's selection (Story MOTIR-7139 · MOTIR-13918): who is
// offered what, and what the rows show after a save. The review, the refusals and the
// messages are the shared action's, and `items-selection.test.tsx` covers them.

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  list: vi.fn(),
  review: vi.fn(),
  save: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/backlog',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/app/(authed)/_components/CreateIssueProvider', () => ({
  useCreateIssue: () => ({ openCreateIssue: vi.fn(), canCreate: true, issuesChangedAt: 0 }),
  useNotifyIssuesChanged: () => () => {},
}));
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@/lib/releases/client', () => ({ releasesClient: { list: mocks.list } }));
vi.mock('@/lib/releases/cardReleaseClient', () => ({
  cardReleaseClient: { review: mocks.review, save: mocks.save },
}));

import { ProjectAccessProvider } from '@/app/(authed)/_components/ProjectAccessProvider';
import { BacklogContainer } from '@/app/(authed)/backlog/_components/BacklogContainer';

const status = (key: string, label: string, category: string) => ({
  id: key,
  key,
  label,
  category,
});
const workflow = {
  statuses: [
    status('todo', 'To do', 'todo'),
    status('in_progress', 'In progress', 'in_progress'),
    status('in_review', 'In review', 'in_progress'),
    status('done', 'Done', 'done'),
  ],
  transitions: [],
  policyMode: 'open',
} as unknown as WorkflowDto;

const card = (key: number, over: Partial<WorkItemSummaryDto> = {}) =>
  ({
    id: `w${key}`,
    key,
    parentId: null,
    kind: 'task',
    identifier: `APP-${key}`,
    title: `Item ${key}`,
    status: 'in_review',
    priority: 'medium',
    assigneeId: null,
    position: 'a0',
    estimateMinutes: null,
    storyPoints: null,
    archivedAt: null,
    obsolescence: null,
    obsolescenceNoteMd: null,
    subject: null,
    ...over,
  }) as WorkItemSummaryDto;

const SPRINT = {
  id: 's1',
  name: 'Sprint 1',
  goal: null,
  state: 'planned',
  startDate: null,
  endDate: null,
  completedAt: null,
  sequence: 1,
  issueCount: 1,
  committedPoints: null,
  committedIssueCount: null,
} as SprintDto;

/** The stored lists. A test changes them to what a later read answers. */
let stored: { backlog: WorkItemSummaryDto[]; sprint: WorkItemSummaryDto[] };
let pageSize: number;
let peeked: Record<string, string>;
let reads: string[];
let broken: boolean;

function installFetch() {
  global.fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    reads.push(url);
    const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as Response;
    const page = (rows: WorkItemSummaryDto[]) => {
      const from = Number(new URL(url, 'http://x').searchParams.get('cursor') ?? 0);
      const next = from + pageSize;
      return ok({
        items: rows.slice(from, next),
        nextCursor: next < rows.length ? String(next) : null,
        totalCount: rows.length,
      });
    };
    if (broken) return { ok: false, status: 500, json: async () => ({}) } as Response;
    if (url.startsWith('/api/work-items/peek'))
      return ok({ status: peeked[new URL(url, 'http://x').searchParams.get('key')!] });
    if (url.includes('/issues')) return page(stored.sprint);
    if (url.startsWith('/api/sprints')) return ok({ sprints: [SPRINT] });
    if (url.startsWith('/api/backlog')) return page(stored.backlog);
    return ok({});
  }) as unknown as typeof fetch;
}

const line = (key: number): ReleaseReviewCardDto => ({
  id: `w${key}`,
  key: `APP-${key}`,
  title: `Item ${key}`,
  kind: 'task',
  status: 'in_review',
  pickedParentId: null,
});
const lists = (over: Partial<ReleaseCardsReviewDto> = {}): ReleaseCardsReviewDto => ({
  added: [],
  skippedDone: [],
  leaving: [],
  keepsStatus: [],
  movesToToDo: [],
  parentsToToDo: [],
  unchanged: [],
  cleared: [],
  ...over,
});
const ok = <T,>(data: T) => ({ ok: true, data });

async function open(
  permissions: PermissionKey[],
  { live = true }: { live?: boolean } = {},
): Promise<void> {
  renderWithIntl(
    <ProjectAccessProvider permissions={permissions}>
      <BacklogContainer
        workflow={workflow}
        members={[]}
        projectName="App"
        liveProjectKey={live ? 'APP' : null}
      />
    </ProjectAccessProvider>,
  );
  await screen.findByTestId('backlog-row-APP-1');
  await screen.findByTestId('backlog-row-APP-5');
}
const row = (key: number) => screen.getByTestId(`backlog-row-APP-${key}`);
const tick = (key: number) => fireEvent.click(screen.getByTestId(`backlog-row-check-APP-${key}`));
const bar = () => screen.queryByTestId('backlog-selection-bar');
const action = () => within(bar()!).queryByRole('combobox', { name: 'Set release' });
const statusOf = (key: number) =>
  ['To do', 'In progress', 'In review', 'Done'].find((label) =>
    within(row(key)).queryByText(label),
  );
const order = () =>
  screen.getAllByTestId(/^backlog-row-APP-\d+$/).map((el) => el.dataset['testid']!.slice(16));

async function save(confirm: RegExp) {
  fireEvent.click(action()!);
  fireEvent.click(await screen.findByRole('option', { name: /1\.0/ }));
  const dialog = await screen.findByRole('dialog');
  return within(dialog).findByRole('button', { name: confirm });
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  stored = { backlog: [card(1), card(2), card(3)], sprint: [card(5), card(6)] };
  pageSize = 50;
  peeked = {};
  reads = [];
  broken = false;
  installFetch();
  mocks.list.mockResolvedValue(
    ok([
      {
        id: 'r1',
        version: '1.0',
        releaseDate: '2999-02-01',
        description: null,
        stage: 'planned',
        open: true,
      },
    ]),
  );
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('who is offered what', () => {
  it('edit alone: the boxes and the release, and no move, drag or menu', async () => {
    await open(['work_item:edit']);
    expect(screen.queryByTestId('backlog-row-menu-APP-1')).toBeNull();
    expect(row(1).querySelector('.cursor-grab')).toBeNull();
    expect(row(1).getAttribute('aria-roledescription')).toBeNull();
    tick(1);
    tick(5);
    expect(screen.getByTestId('backlog-selection-count').textContent).toContain('2');
    expect(action()).toBeTruthy();
    expect(within(bar()!).queryByText(/Move to/)).toBeNull();
  });

  it('moves alone: the selection as it was, with no release', async () => {
    await open(['sprint:manage']);
    tick(1);
    expect(within(bar()!).getByText(/Move to sprint/)).toBeTruthy();
    expect(action()).toBeNull();
  });

  it('both: the release beside the moves, also where a move is not offered', async () => {
    await open(['sprint:manage', 'work_item:edit']);
    tick(1);
    expect(within(bar()!).getByText(/Move to sprint/)).toBeTruthy();
    expect(within(bar()!).queryByText(/Move to backlog/)).toBeNull();
    expect(action()).toBeTruthy();
    tick(5);
    expect(within(bar()!).getByText(/Move to backlog/)).toBeTruthy();
    expect(action()).toBeTruthy();
  });

  it('neither, or edit on a project that is not live: nothing to tick and no bar', async () => {
    await open([]);
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(row(1));
    expect(bar()).toBeNull();
    cleanup();
    await open(['work_item:edit'], { live: false });
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(row(1));
    expect(bar()).toBeNull();
    cleanup();
    await open(['sprint:manage', 'work_item:edit'], { live: false });
    tick(1);
    expect(action()).toBeNull();
  });
});

describe('after a save', () => {
  it('sends the whole selection and shows the new statuses in place, in every list', async () => {
    const moved = lists({
      added: [line(1), line(5), line(6)],
      movesToToDo: [line(1), line(6)],
      parentsToToDo: [line(2)],
    });
    mocks.review.mockResolvedValue(ok(moved));
    mocks.save.mockResolvedValue(ok(moved));
    await open(['work_item:edit', 'sprint:manage']);
    const before = order();
    tick(1);
    tick(5);
    fireEvent.click(await save(/Move 2 to To Do and add/));
    await waitFor(() => expect(bar()).toBeNull());
    expect(mocks.save).toHaveBeenCalledWith('APP', {
      cardIds: ['w1', 'w5'],
      releaseId: 'r1',
      skipDone: true,
      confirmedCardIds: ['w1', 'w6'],
    });
    expect([1, 2, 3, 5, 6].map(statusOf)).toEqual([
      'To do',
      'To do',
      'In review',
      'In review',
      'To do',
    ]);
    expect(order()).toEqual(before);
    // The list of the first ticked card takes the focus the bar had.
    await waitFor(() => expect(document.activeElement?.contains(row(1))).toBe(true));
    expect(document.activeElement?.getAttribute('role')).toBe('list');
  });

  it('shows what a parent became a little later, and keeps every loaded row', async () => {
    const moved = lists({ added: [line(1)], movesToToDo: [line(1)] });
    mocks.review.mockResolvedValue(ok(moved));
    mocks.save.mockResolvedValue(ok(moved));
    pageSize = 2;
    await open(['work_item:edit']);
    tick(1);
    const confirm = await save(/Move 1 to To Do and add/);
    vi.useFakeTimers();
    await act(async () => fireEvent.click(confirm));
    // Card 1 and card 2 no longer match the filter; a new card came before the rest.
    stored.backlog = [card(9), card(3)];
    stored.sprint = [card(5, { status: 'in_progress' }), card(6)];
    peeked = { 'APP-2': 'in_progress' };
    reads = [];
    await act(async () => vi.advanceTimersByTimeAsync(1_500));
    expect([1, 2, 5, 6].map(statusOf)).toEqual([
      'To do',
      'In progress',
      'In progress',
      'In review',
    ]);
    expect(screen.queryByTestId('backlog-row-APP-9')).toBeNull();
    expect(reads.filter((url) => url.includes('peek'))).toEqual(['/api/work-items/peek?key=APP-2']);

    // A later read that fails leaves the rows as they are.
    broken = true;
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect([1, 2, 5, 6].map(statusOf)).toEqual([
      'To do',
      'In progress',
      'In progress',
      'In review',
    ]);
  });

  it('a failed save changes no row and keeps the selection', async () => {
    mocks.review.mockResolvedValue(ok(lists({ added: [line(1)] })));
    mocks.save.mockResolvedValue({ ok: false, refusal: { kind: 'failed' } });
    await open(['work_item:edit']);
    tick(1);
    fireEvent.click(await save(/Add 1 item/));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(statusOf(1)).toBe('In review');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByTestId('backlog-selection-count').textContent).toContain('1');
  });
});
