// @vitest-environment happy-dom
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import type { ReleaseCardsReviewDto, ReleaseReviewCardDto } from '@/lib/dto/releases';
import type { ProjectTreeRowDto, TreeLevelDto, WorkItemTreeRowDto } from '@/lib/dto/workItems';
import type { WorkflowDto } from '@/lib/dto/workflows';

// The items list's selection (Story MOTIR-7139 · MOTIR-13917), per
// `design/releases/releases--add-cards.mock.html` panels 6 and 13: ticking in both views,
// the bar, one save, and what the list shows afterwards. The calls are stubbed at the two
// clients, which have their own suites.

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  toast: vi.fn(),
  roots: vi.fn(),
  children: vi.fn(),
  folder: vi.fn(),
  list: vi.fn(),
  review: vi.fn(),
  save: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }),
  usePathname: () => '/items',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/app/(authed)/items/actions', () => ({
  listRootIssuesAction: mocks.roots,
  listChildIssuesAction: mocks.children,
  listFolderLevelAction: mocks.folder,
}));
vi.mock('@/app/(authed)/items/[key]/edit/actions', () => ({
  updateIssueAction: vi.fn(),
  changeStatusAction: vi.fn(),
}));
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock('@/lib/releases/client', () => ({ releasesClient: { list: mocks.list } }));
vi.mock('@/lib/releases/cardReleaseClient', () => ({
  cardReleaseClient: { review: mocks.review, save: mocks.save },
}));
// The tick is a real one, so a save reaches the tree the way it does in the app.
vi.mock('@/app/(authed)/_components/CreateIssueProvider', async () => {
  const { createContext, createElement, useContext, useState } = await import('react');
  const Tick = createContext({ issuesChangedAt: 0, notify: () => {} });
  return {
    TickProvider: ({ children }: { children: React.ReactNode }) => {
      const [issuesChangedAt, set] = useState(0);
      return createElement(
        Tick.Provider,
        { value: { issuesChangedAt, notify: () => set((n) => n + 1) } },
        children,
      );
    },
    useCreateIssue: () => useContext(Tick),
    useNotifyIssuesChanged: () => useContext(Tick).notify,
  };
});

import * as createIssue from '@/app/(authed)/_components/CreateIssueProvider';
import { ProjectAccessProvider } from '@/app/(authed)/_components/ProjectAccessProvider';
import { IssueListTable } from '@/app/(authed)/items/_components/IssueListTable';
import { IssueTreeSkeleton } from '@/app/(authed)/items/_components/IssueTreeSkeleton';
import { IssueTreeStaticTable } from '@/app/(authed)/items/_components/IssueTreeStaticTable';
import { IssueTreeTable } from '@/app/(authed)/items/_components/IssueTreeTable';
import { ItemsSelectionProvider } from '@/app/(authed)/items/_components/ItemsSelection';
import { makeRowShaper } from '@/app/(authed)/items/_components/issueRows';
import { EMPTY_FILTER } from '@/lib/issues/issueListFilter';

const { TickProvider } = createIssue as unknown as {
  TickProvider: (props: { children: React.ReactNode }) => ReactElement;
};

const status = (key: string, label: string, category: 'todo' | 'in_progress') => ({
  id: key,
  projectId: 'p1',
  key,
  label,
  category,
  color: null,
  position: key,
  isInitial: key === 'todo',
});
const workflow = {
  statuses: [status('todo', 'To Do', 'todo'), status('in_review', 'In Review', 'in_progress')],
  transitions: [],
  policyMode: 'restricted',
} as unknown as WorkflowDto;
const sort = { column: 'key', direction: 'asc' } as const;

const item = (key: number, over: Partial<WorkItemTreeRowDto> = {}): WorkItemTreeRowDto => ({
  id: `w${key}`,
  key,
  parentId: null,
  kind: 'task',
  type: null,
  identifier: `APP-${key}`,
  title: `Item ${key}`,
  status: 'todo',
  ciState: null,
  fixReason: null,
  priority: 'medium',
  assigneeId: null,
  reporterId: 'u1',
  dueDate: null,
  estimateMinutes: null,
  storyPoints: null,
  updatedAt: '2026-06-01T00:00:00.000Z',
  hasDescription: false,
  obsolescence: null,
  obsolescenceNoteMd: null,
  hasChildren: false,
  ...over,
});
const FOLDER: ProjectTreeRowDto = {
  kind: 'folder',
  id: 'f1',
  parentId: null,
  parentFolderId: null,
  name: 'Ideas',
  position: 'a',
  hasChildren: false,
};
const level = (rows: ProjectTreeRowDto[], hasMore = false): TreeLevelDto => ({
  rows,
  hasMore,
  total: rows.length,
});
const shape = makeRowShaper(workflow, [], 'en');
const page = (...rows: WorkItemTreeRowDto[]) => (
  <IssueListTable
    rows={rows.map((row) => shape(row, {}, {}))}
    sort={sort}
    filter={EMPTY_FILTER}
    pagination={{ total: rows.length, page: 1, pageSize: 50 }}
  />
);
const tree = (initialLevel: TreeLevelDto) => (
  <IssueTreeTable
    initialLevel={initialLevel}
    sort={sort}
    filter={EMPTY_FILTER}
    workflow={workflow}
    members={[]}
  />
);
const withSelection = (table: ReactElement, key = 'list') => (
  <TickProvider>
    <ProjectAccessProvider permissions={['work_item:edit']}>
      <ItemsSelectionProvider key={key} projectKey="APP">
        {table}
      </ItemsSelectionProvider>
    </ProjectAccessProvider>
  </TickProvider>
);

const V1 = {
  id: 'r1',
  version: '1.0',
  releaseDate: '2999-02-01',
  description: null,
  stage: 'planned',
  open: true,
};
const ok = <T,>(data: T) => ({ ok: true, data });
const refused = (refusal: object) => ({ ok: false, refusal });
const line = (key: string): ReleaseReviewCardDto => ({
  id: key,
  key,
  title: `Title of ${key}`,
  kind: 'task',
  status: 'todo',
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

const box = (key: number) => screen.getByRole('checkbox', { name: new RegExp(`^APP-${key} `) });
const ticked = () =>
  screen
    .queryAllByRole('checkbox', { checked: true })
    .map((el) => el.getAttribute('aria-label')!.split(' ')[0]);
const bar = () => screen.queryByTestId('items-selection-bar');
/** Pick from the bar, and wait for the review. */
async function choose(option: string | RegExp) {
  fireEvent.click(within(bar()!).getByRole('combobox', { name: 'Set release' }));
  fireEvent.click(await screen.findByRole('option', { name: option }));
  return screen.findByRole('dialog');
}
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.list.mockResolvedValue(ok([V1]));
  mocks.review.mockResolvedValue(ok(lists({ added: [line('APP-1')] })));
});
afterEach(cleanup);

describe('ticking in the list view', () => {
  it('ticks single cards, says which and whether, and counts them in the bar', () => {
    renderWithIntl(withSelection(page(item(1), item(2), item(3))));
    expect(bar()).toBeNull();
    expect(screen.getAllByRole('checkbox')).toHaveLength(3);
    expect(screen.getByRole('columnheader', { name: 'Select' })).toBeTruthy();

    expect(box(1).getAttribute('aria-label')).toBe('APP-1 Item 1, Not selected');
    fireEvent.click(box(1));
    expect(box(1).getAttribute('aria-label')).toBe('APP-1 Item 1, Selected');
    fireEvent.click(box(3));
    expect(ticked()).toEqual(['APP-1', 'APP-3']);
    expect(screen.getByRole('region', { name: '2 work items selected' })).toBe(bar());
    // Beside the count, the bar has the release and the way out, and no other action.
    expect(within(bar()!).getAllByRole('button')).toHaveLength(1);
    expect(within(bar()!).getAllByRole('combobox')).toHaveLength(1);

    fireEvent.click(box(1));
    expect(ticked()).toEqual(['APP-3']);
    press('Clear');
    expect(ticked()).toEqual([]);
    expect(bar()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('table'));
  });

  it('does not open the card, and the rest of the row still does', () => {
    renderWithIntl(withSelection(page(item(1))));
    const opened = vi.spyOn(window.history, 'pushState');
    fireEvent.click(box(1));
    expect(opened).not.toHaveBeenCalled();
    const link = screen.getByRole('link', { name: 'APP-1 Item 1' });
    expect(link.getAttribute('href')).toBe('/items/APP-1');
    // The tick is a tab stop of its own here.
    expect(box(1).getAttribute('tabindex')).toBeNull();
  });

  it('keeps the ticks over a page turn and a sort, and loses them with the filter or the view', () => {
    const { rerender } = renderWithIntl(withSelection(page(item(1), item(2))));
    fireEvent.click(box(1));
    rerender(withSelection(page(item(3), item(4))));
    expect(ticked()).toEqual([]);
    expect(within(bar()!).getByText('1 selected')).toBeTruthy();
    fireEvent.click(box(4));
    expect(within(bar()!).getByText('2 selected')).toBeTruthy();
    rerender(withSelection(page(item(2), item(1))));
    expect(ticked()).toEqual(['APP-1']);
    rerender(withSelection(page(item(1), item(2)), 'another filter'));
    expect(ticked()).toEqual([]);
    expect(bar()).toBeNull();
  });
});

describe('ticking in the tree view', () => {
  it('ticks the focused row with Space, and leaves the ticks out of the tab order', () => {
    renderWithIntl(withSelection(tree(level([FOLDER, item(1, { hasChildren: true }), item(2)]))));
    const row = screen.getByTestId('issue-row-APP-1');
    expect(row.getAttribute('aria-selected')).toBe('false');
    expect(box(1).getAttribute('tabindex')).toBe('-1');
    expect(screen.getByRole('treegrid').getAttribute('aria-multiselectable')).toBe('true');

    row.focus();
    fireEvent.keyDown(row, { key: ' ' });
    expect(row.getAttribute('aria-selected')).toBe('true');
    expect(ticked()).toEqual(['APP-1']);
    // A control inside the row has its own Space.
    fireEvent.keyDown(within(row).getByRole('button', { name: 'Expand row' }), { key: ' ' });
    expect(ticked()).toEqual(['APP-1']);
    fireEvent.keyDown(row, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(screen.getByTestId('issue-row-APP-2'));
  });

  it('has nothing to tick on a folder', () => {
    renderWithIntl(withSelection(tree(level([FOLDER, item(1)]))));
    const folder = screen.getByTestId('folder-row-f1');
    expect(within(folder).queryByRole('checkbox')).toBeNull();
    expect(folder.getAttribute('aria-selected')).toBeNull();
    fireEvent.keyDown(folder, { key: ' ' });
    expect(bar()).toBeNull();
  });

  it('ticks a parent alone, and keeps its tick and its child’s while it is closed', async () => {
    mocks.children.mockResolvedValue({ ok: true, level: level([item(9, { parentId: 'w1' })]) });
    renderWithIntl(withSelection(tree(level([item(1, { hasChildren: true })]))));
    fireEvent.click(box(1));
    press('Expand row');
    await screen.findByTestId('issue-row-APP-9');
    expect(ticked()).toEqual(['APP-1']);
    expect(within(bar()!).getByText('1 selected')).toBeTruthy();
    fireEvent.click(box(9));
    press('Collapse row');
    expect(within(bar()!).getByText('2 selected')).toBeTruthy();
    press('Expand row');
    expect(ticked()).toEqual(['APP-1', 'APP-9']);
  });

  it('can tick a parent that a filtered tree only keeps for its match', () => {
    const rows = [
      {
        id: 'w1',
        data: shape(item(1), {}, {}),
        children: [{ id: 'w2', data: shape(item(2), {}, {}) }],
      },
    ];
    renderWithIntl(withSelection(<IssueTreeStaticTable rows={rows} />));
    fireEvent.click(box(1));
    expect(ticked()).toEqual(['APP-1']);
  });
});

describe('without a selection', () => {
  it('draws both views as they were, and Space scrolls as before', () => {
    renderWithIntl(
      <TickProvider>
        {page(item(1))}
        {tree(level([item(2)]))}
      </TickProvider>,
    );
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Select' })).toBeNull();
    const row = screen.getByTestId('issue-row-APP-2');
    expect(row.getAttribute('aria-selected')).toBeNull();
    expect(row.style.gridTemplateColumns).toMatch(/^minmax/);
    expect(fireEvent.keyDown(row, { key: ' ' })).toBe(true);
  });

  it('the loading table has the tick track when the table it stands in for does', () => {
    const { container } = renderWithIntl(<IssueTreeSkeleton selectable />);
    const grids = [...container.querySelectorAll<HTMLElement>('.grid')];
    expect(grids.length).toBeGreaterThan(1);
    for (const grid of grids) {
      expect(grid.style.gridTemplateColumns).toMatch(/^1rem /);
      expect(grid.children).toHaveLength(
        grid.style.gridTemplateColumns.match(/px|rem,|1rem /g)!.length,
      );
    }
  });
});

describe('saving a selection', () => {
  it('reviews every time, saves all of it at once, then empties it and reads the list again', async () => {
    mocks.review.mockResolvedValue(
      ok(lists({ added: [line('APP-1')], movesToToDo: [line('APP-1'), line('APP-7')] })),
    );
    mocks.save.mockResolvedValue(ok(lists({ added: [line('APP-1'), line('APP-7')] })));
    const { rerender } = renderWithIntl(withSelection(page(item(1))));
    fireEvent.click(box(1));
    rerender(withSelection(page(item(2))));
    fireEvent.click(box(2));
    const dialog = await choose(/1\.0/);
    expect(mocks.review).toHaveBeenCalledWith('APP', {
      cardIds: ['w1', 'w2'],
      change: { releaseId: 'r1' },
    });
    const confirm = await within(dialog).findByRole('button', { name: 'Move 2 to To Do and add' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(bar()).toBeNull());
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith('APP', {
      cardIds: ['w1', 'w2'],
      releaseId: 'r1',
      skipDone: true,
      confirmedCardIds: ['APP-1', 'APP-7'],
    });
    expect(mocks.toast).toHaveBeenCalledWith({
      variant: 'success',
      title: '2 items added to 1.0',
      description: undefined,
    });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(ticked()).toEqual([]);
    // The bar has gone with the selection, so the focus goes to the table.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('table')));
  });

  it('reads the list again later when parents have to follow cards that moved', async () => {
    const save = async (saved: Partial<ReleaseCardsReviewDto>) => {
      mocks.refresh.mockClear();
      mocks.save.mockResolvedValueOnce(ok(lists({ added: [line('APP-1')], ...saved })));
      fireEvent.click(box(1));
      const dialog = await choose(/1\.0/);
      const confirm = await within(dialog).findByRole('button', { name: 'Add 1 item' });
      vi.useFakeTimers();
      try {
        await act(async () => fireEvent.click(confirm));
        const atOnce = mocks.refresh.mock.calls.length;
        await act(async () => vi.advanceTimersByTime(10_000));
        return [atOnce, mocks.refresh.mock.calls.length];
      } finally {
        vi.useRealTimers();
      }
    };
    renderWithIntl(withSelection(page(item(1))));
    expect(await save({ movesToToDo: [line('APP-1')] })).toEqual([1, 3]);
    expect(await save({})).toEqual([1, 1]);
  });

  it('clears after a review too, and names five skipped cards before it counts', async () => {
    const done = ['A-1', 'A-2', 'A-3', 'A-4', 'A-5', 'A-6', 'A-7'].map(line);
    mocks.review.mockResolvedValue(ok(lists({ cleared: [line('APP-1')] })));
    mocks.save.mockResolvedValue(ok(lists({ cleared: [line('APP-1')], skippedDone: done })));
    renderWithIntl(withSelection(page(item(1))));
    fireEvent.click(box(1));
    const dialog = await choose('No release');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Clear 1 item' }));
    await waitFor(() => expect(mocks.toast).toHaveBeenCalled());
    expect(mocks.save.mock.calls[0]![1]).toMatchObject({ releaseId: null, skipDone: true });
    expect(mocks.toast.mock.calls[0]![0]).toMatchObject({
      title: 'Release cleared on 1 item',
      description: 'Skipped because done: A-1, A-2, A-3, A-4, A-5 and 2 more.',
    });
  });

  it('a cancelled review saves nothing, keeps the ticks and gives the focus back', async () => {
    renderWithIntl(withSelection(page(item(1))));
    fireEvent.click(box(1));
    const dialog = await choose(/1\.0/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('combobox', { name: 'Set release' })),
    );
    expect(mocks.save).not.toHaveBeenCalled();
    expect(ticked()).toEqual(['APP-1']);
    // What is open may have changed meanwhile.
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it('a failure keeps the review and the ticks, and sends the same again', async () => {
    mocks.save
      .mockResolvedValueOnce(refused({ kind: 'failed' }))
      .mockResolvedValueOnce(ok(lists({ added: [line('APP-1')] })));
    renderWithIntl(withSelection(page(item(1))));
    fireEvent.click(box(1));
    const dialog = await choose(/1\.0/);
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Add 1 item' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(bar()).toBeNull());
    expect(mocks.save.mock.calls[1]).toEqual(mocks.save.mock.calls[0]);
  });

  it('a refusal says why with no second attempt, and the same ticks can choose again', async () => {
    mocks.save.mockResolvedValue(
      refused({
        kind: 'notOpen',
        code: 'RELEASE_NOT_OPEN',
        nextOpenRelease: { ...V1, id: 'r2', version: '2.0' },
      }),
    );
    renderWithIntl(withSelection(page(item(1))));
    fireEvent.click(box(1));
    const dialog = await choose(/1\.0/);
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Add 1 item' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('The next open release is 2.0');
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
    // The corner's close and the footer's.
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Close' }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(ticked()).toEqual(['APP-1']);
    expect(mocks.toast).not.toHaveBeenCalled();
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it('asks again when more started work would move, and confirms that too', async () => {
    const more = lists({
      added: [line('APP-1')],
      movesToToDo: [line('APP-1'), line('APP-7')],
    });
    mocks.review.mockResolvedValue(
      ok(lists({ added: [line('APP-1')], movesToToDo: [line('APP-1')] })),
    );
    mocks.save
      .mockResolvedValueOnce(
        refused({ kind: 'moveUnconfirmed', code: 'RELEASE_MOVE_UNCONFIRMED', review: more }),
      )
      .mockResolvedValueOnce(ok(more));
    renderWithIntl(withSelection(page(item(1))));
    fireEvent.click(box(1));
    const dialog = await choose(/1\.0/);
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Move 1 to To Do and add' }));
    const again = await within(dialog).findByRole('button', { name: 'Move 2 to To Do and add' });
    expect(within(dialog).getByText('New')).toBeTruthy();
    fireEvent.click(again);
    await waitFor(() => expect(bar()).toBeNull());
    expect(mocks.save.mock.calls.map(([, input]) => input.confirmedCardIds)).toEqual([
      ['APP-1'],
      ['APP-1', 'APP-7'],
    ]);
  });
});

describe('the tree after a save', () => {
  it('reads every open level again, keeps what was loaded, and drops the closed ones', async () => {
    const child = (key: number, over = {}) => item(key, { parentId: 'w1', ...over });
    const parent = (over = {}) => item(1, { hasChildren: true, ...over });
    // Two pages of children under the open parent, and one level that is closed again.
    mocks.children.mockImplementation(({ parentId, offset }) =>
      Promise.resolve({
        ok: true,
        level:
          parentId === 'w2'
            ? level([item(20, { parentId: 'w2' })])
            : offset === 0
              ? { rows: [child(11, { status: 'in_review' })], hasMore: true, total: 2 }
              : { rows: [child(12)], hasMore: false, total: 2 },
        pending: offset === 0 ? { w11: { kind: 'merge_approval', mine: true } } : {},
      }),
    );
    renderWithIntl(
      withSelection(tree(level([parent({ status: 'in_review' }), item(2, { hasChildren: true })]))),
    );
    const open = (key: number, name: string) =>
      fireEvent.click(
        within(screen.getByTestId(`issue-row-APP-${key}`)).getByRole('button', { name }),
      );
    open(1, 'Expand row');
    fireEvent.click(await screen.findByText('Load more children'));
    await screen.findByTestId('issue-row-APP-12');
    open(2, 'Expand row');
    await screen.findByTestId('issue-row-APP-20');
    open(2, 'Collapse row');

    mocks.children.mockClear().mockImplementation(({ offset }) =>
      Promise.resolve({
        ok: true,
        level:
          offset === 0
            ? { rows: [child(11)], hasMore: true, total: 2 }
            : { rows: [child(12)], hasMore: false, total: 2 },
      }),
    );
    mocks.roots.mockResolvedValue({
      ok: true,
      level: level([parent(), item(2, { hasChildren: true })]),
    });
    mocks.save.mockResolvedValue(ok(lists({ added: [line('APP-1')] })));
    fireEvent.click(box(1));
    const dialog = await choose(/1\.0/);
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Add 1 item' }));

    await waitFor(() => expect(screen.queryByText('In Review')).toBeNull());
    expect(mocks.children.mock.calls.map(([call]) => [call.parentId, call.offset])).toEqual([
      ['w1', 0],
      ['w1', 1],
    ]);
    expect(screen.getByTestId('issue-row-APP-12')).toBeTruthy();
    expect(screen.queryByTestId('issue-row-APP-20')).toBeNull();

    // The closed one reads itself when it is opened.
    await act(async () => open(2, 'Expand row'));
    expect(mocks.children).toHaveBeenLastCalledWith(
      expect.objectContaining({ parentId: 'w2', offset: 0 }),
    );
  });

  it('keeps the rows it has when a level can’t be read again', async () => {
    mocks.roots.mockResolvedValue({ ok: false, error: 'no' });
    mocks.save.mockResolvedValue(ok(lists({ added: [line('APP-1')] })));
    renderWithIntl(withSelection(tree(level([item(1)]))));
    fireEvent.click(box(1));
    const dialog = await choose(/1\.0/);
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Add 1 item' }));
    await waitFor(() => expect(mocks.roots).toHaveBeenCalled());
    const row = screen.getByTestId('issue-row-APP-1');
    await waitFor(() => expect(document.activeElement).toBe(row));
  });
});
