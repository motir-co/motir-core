// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';

// The items list's RELEASE COLUMN (Story MOTIR-7139 · MOTIR-13923), in the list view, the tree
// view and the tree of a filter. `design/releases/releases--read-and-delete.mock.html` panel 7.

const { listRootIssuesAction, listChildIssuesAction, shallowPush, createIssue } = vi.hoisted(
  () => ({
    listRootIssuesAction: vi.fn(),
    listChildIssuesAction: vi.fn(),
    shallowPush: vi.fn(),
    createIssue: { issuesChangedAt: 0 },
  }),
);
vi.mock('next/navigation', () => {
  const router = { push: vi.fn(), refresh: vi.fn() };
  return {
    useRouter: () => router,
    usePathname: () => '/items',
    useSearchParams: () => new URLSearchParams(),
  };
});
vi.mock('@/app/(authed)/items/actions', () => ({ listRootIssuesAction, listChildIssuesAction }));
vi.mock('@/app/(authed)/items/[key]/edit/actions', () => ({
  updateIssueAction: vi.fn(),
  changeStatusAction: vi.fn(),
}));
vi.mock('@/components/ui/Toast', () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock('@/lib/navigation/shallowUrl', () => ({ shallowPush, shallowReplace: vi.fn() }));
vi.mock('@/app/(authed)/_components/CreateIssueProvider', () => ({
  useCreateIssue: () => ({
    open: false,
    setOpen: () => {},
    openCreateIssue: () => {},
    canCreate: true,
    issuesChangedAt: createIssue.issuesChangedAt,
  }),
  useNotifyIssuesChanged: () => () => {},
}));

import { IssueListTable } from '@/app/(authed)/items/_components/IssueListTable';
import { IssueTreeStaticTable } from '@/app/(authed)/items/_components/IssueTreeStaticTable';
import { IssueTreeTable } from '@/app/(authed)/items/_components/IssueTreeTable';
import { toIssueListRows } from '@/app/(authed)/items/_components/issueRows';
import type { FolderTreeRowDto, WorkItemTreeRowDto } from '@/lib/dto/workItems';
import type { WorkflowDto } from '@/lib/dto/workflows';
import { EMPTY_FILTER } from '@/lib/issues/issueListFilter';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  createIssue.issuesChangedAt = 0;
});

const LONG = '2027.1.0-release-candidate.12';
const workflow = {
  statuses: [{ key: 'todo', label: 'To Do', category: 'todo' }],
  transitions: [],
  policyMode: 'open',
} as unknown as WorkflowDto;
const members = [{ userId: 'u1', name: 'Ada Byron', email: 'ada@x.com' }] as never;

function card(key: number, version: string | null, over: Partial<WorkItemTreeRowDto> = {}) {
  return {
    id: `c${key}`,
    parentId: null,
    kind: 'task',
    type: null,
    key,
    identifier: `PROD-${key}`,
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
    release: version
      ? { id: `r-${version}`, version, releaseDate: '2999-01-01', stage: 'planned' }
      : null,
    ...over,
  } as WorkItemTreeRowDto;
}
const CARDS = [
  card(1, '1.4.0', { kind: 'epic' }),
  card(2, null, { kind: 'story' }),
  card(3, LONG, { kind: 'bug' }),
];
const rows = () => toIssueListRows(CARDS, workflow, members);

const list = (releases: boolean) =>
  render(
    <IssueListTable
      rows={rows()}
      sort={{ column: 'key', direction: 'asc' }}
      filter={EMPTY_FILTER}
      pagination={{ total: 3, page: 1, pageSize: 50 }}
      releases={releases}
    />,
  );
const filteredTree = (releases: boolean) =>
  render(
    <IssueTreeStaticTable
      rows={rows().map((data) => ({ id: data.id, data }))}
      releases={releases}
    />,
  );
const treeOf = (level: Array<WorkItemTreeRowDto | FolderTreeRowDto>, releases: boolean) => (
  <IssueTreeTable
    initialLevel={{ rows: level as never, hasMore: false, total: level.length }}
    sort={{ column: 'key', direction: 'asc' }}
    filter={EMPTY_FILTER}
    workflow={workflow}
    members={members}
    releases={releases}
  />
);
const VIEWS = {
  'the list': list,
  'the tree': (releases: boolean) => render(treeOf(CARDS, releases)),
  'the tree of a filter': filteredTree,
};

const heading = () =>
  screen.queryAllByRole('columnheader').find((h) => h.textContent === 'Release');
/** The cell before the last, where the Release column is. */
const cellOf = (key: number) =>
  [...screen.getByTestId(`issue-row-PROD-${key}`).children].at(-2) as HTMLElement;

describe.each(Object.entries(VIEWS))('the Release column in %s', (_, view) => {
  it('shows the version, whole as its tooltip, and the empty value for none', () => {
    view(true);
    expect(cellOf(1).textContent).toBe('1.4.0');
    expect(cellOf(2).textContent).toBe('—');
    const long = within(cellOf(3)).getByTitle(LONG);
    expect(long.textContent).toBe(LONG);
    expect(long.className).toContain('truncate');
    expect(within(cellOf(1)).queryByRole('button')).toBeNull();
  });

  it('has a visible heading that is no button and has no sort state', () => {
    view(true);
    const release = heading()!;
    expect(release.querySelector('.sr-only, button')).toBeNull();
    expect(release.hasAttribute('aria-sort')).toBe(false);
  });

  it('is not there on a project that is not live, whose row is spaced as before', () => {
    view(false);
    expect(heading()).toBeUndefined();
    const row = screen.getByTestId('issue-row-PROD-1');
    expect(row.className).toContain('gap-x-4');
    expect(row.style.gridTemplateColumns).toContain('120px 176px 150px');
  });

  it('makes room with its own widths, and keeps the reporter’s name for a screen reader', () => {
    view(true);
    const row = screen.getByTestId('issue-row-PROD-1');
    expect(row.style.gridTemplateColumns).toBe(
      'minmax(10rem,1fr) 116px var(--issue-priority) 176px var(--issue-reporter) 72px 80px var(--issue-release) 168px',
    );
    const reporter = within(row).getByTitle('Ada Byron');
    expect(within(reporter).getByText('Ada Byron').className).toContain('@max-[1382px]:sr-only');
  });

  it('opens the item when its version is clicked, as the rest of the row does', () => {
    view(true);
    fireEvent.click(within(cellOf(1)).getByTitle('1.4.0'));
    expect(shallowPush).toHaveBeenCalledWith(expect.stringContaining('peek=PROD-1'));
  });
});

describe('the Release column in the tree', () => {
  it('says nothing for a folder', () => {
    const folder = { kind: 'folder', id: 'f1', name: 'Later', position: 'a0', hasChildren: false };
    render(treeOf([folder as never, CARDS[0]!], true));
    const row = screen.getAllByRole('row').find((r) => within(r).queryByText('Later') !== null)!;
    expect([...row.children].slice(1).every((cell) => cell.textContent === '')).toBe(true);
  });

  it('shows the new release on the children that are open, after a save', async () => {
    listChildIssuesAction.mockResolvedValueOnce({
      ok: true,
      level: { rows: [card(5, null, { parentId: 'c1' })], hasMore: false, total: 1 },
    });
    const parent = card(1, null, { hasChildren: true });
    const { rerender } = render(treeOf([parent], true));
    fireEvent.click(screen.getByRole('button', { name: 'Expand row' }));
    await waitFor(() => expect(cellOf(5).textContent).toBe('—'));

    const moved = { ...card(1, '1.4.0'), hasChildren: true };
    listRootIssuesAction.mockResolvedValue({
      ok: true,
      level: { rows: [moved], hasMore: false, total: 1 },
    });
    listChildIssuesAction.mockResolvedValue({
      ok: true,
      level: { rows: [card(5, '1.4.0', { parentId: 'c1' })], hasMore: false, total: 1 },
    });
    createIssue.issuesChangedAt = 1;
    await act(async () => rerender(treeOf([parent], true)));
    await waitFor(() => expect(cellOf(5).textContent).toBe('1.4.0'));
    expect(cellOf(1).textContent).toBe('1.4.0');
  });
});
