// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render as renderRaw, screen, within } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import type { HomeTabCountsDto, HomeWorkItemRowDto } from '@/lib/dto/home';
import type { WorkflowDto } from '@/lib/dto/workflows';
import type { WorkspaceMemberDTO } from '@/lib/dto/workspaces';

// The `/workbench` list row and its five-tab strip (Story MOTIR-2649 ·
// MOTIR-2653, widened by Story MOTIR-4777 · MOTIR-4782) under happy-dom. The
// reads are covered against real Postgres in `tests/integration/workbench/`;
// these cover what only the RENDER can be wrong about — the cells the design
// added, the agent treatment, the Finished column, and the Watching bands.

vi.mock('next-intl/server', async () => {
  const { createTranslator } = await import('next-intl');
  const messages = (await import('@/messages/en.json')).default;
  return {
    getTranslations: async (namespace: 'workbench') =>
      createTranslator({ locale: 'en', messages, namespace }),
  };
});

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/workbench',
  useSearchParams: () => new URLSearchParams(),
}));

import { WorkbenchList } from '@/app/(authed)/workbench/_components/WorkbenchList';
import { WorkbenchTabs } from '@/app/(authed)/workbench/_components/WorkbenchTabs';
import { toWorkbenchRowViews } from '@/app/(authed)/workbench/_components/workbenchRows';
import type { WorkbenchTab } from '@/lib/workbench/tab';

/** The empty state a tab's list draws when it holds nothing (MOTIR-5245). */
const EMPTY = <p>Nothing is waiting</p>;

afterEach(() => {
  cleanup();
  push.mockReset();
});

const MEMBERS: WorkspaceMemberDTO[] = [
  {
    userId: 'u1',
    name: 'Zhu Yue',
    email: 'yue@example.com',
    workspaceRole: 'manager',
    customRole: null,
  },
  {
    userId: 'u2',
    name: 'Mei Lin',
    email: 'mei@example.com',
    workspaceRole: 'member',
    customRole: null,
  },
];

/** The ACTIVE project's workflow — one, since MOTIR-2761 narrowed Home to it.
 *  The per-project MAP this used to be existed because Home spanned projects
 *  that can spell the same status key differently; the rows now share a project,
 *  so they share its workflow the way the `/items` rows do. */
const WORKFLOW = {
  statuses: [
    { key: 'todo', label: 'To Do', category: 'todo' },
    { key: 'in_progress', label: 'In Progress', category: 'in_progress' },
    { key: 'done', label: 'Done', category: 'done' },
    { key: 'cancelled', label: 'Cancelled', category: 'done' },
  ],
} as unknown as WorkflowDto;

function dto(over: Partial<HomeWorkItemRowDto> & { identifier: string }): HomeWorkItemRowDto {
  return {
    id: `wi_${over.identifier}`,
    kind: 'task',
    type: null,
    key: 1,
    title: 'An item',
    status: 'in_progress',
    ciState: null,
    priority: 'medium',
    assigneeId: 'u1',
    reporterId: 'u1',
    executor: null,
    storyPoints: null,
    estimateMinutes: null,
    updatedAt: '2026-08-11T00:00:00.000Z',
    // Null unless a test says otherwise: `completedAt` (MOTIR-4780) is stamped
    // only on entry to a done-category status, and this strip's rows are live.
    completedAt: null,
    // Nothing to fix unless a test says so (MOTIR-6600) — the pair is null together.
    fixReason: null,
    fixDetail: null,
    project: { id: 'p1', identifier: 'MOTIR', name: 'Motir' },
    viewerIsAssignee: true,
    viewerIsReporter: true,
    canContinueHosted: false,
    fixGroupKind: null,
    fixMembers: [],
    resumeState: null,
    resumeRunId: null,
    resumeMembers: [],
    groupHead: null,
    groupMembers: [],
    canFixHosted: false,
    canDismissReview: false,
    reviewVersion: null,
    repairRun: null,
    ...over,
  };
}

/**
 * `pagination` defaults to ONE FULL PAGE of whatever was passed, so a test that
 * is not about paging renders the list it always did — and the pager below it
 * draws its range line with no page nav, which is the single-page state
 * `design/workbench/` Panel 9 draws.
 */
const renderRows = (
  rows: HomeWorkItemRowDto[],
  tab: WorkbenchTab = 'todo',
  pagination?: { total: number; page: number; pageSize: number },
) =>
  render(
    <WorkbenchList
      rows={toWorkbenchRowViews(rows, WORKFLOW, MEMBERS, tab === 'watching')}
      label="To do"
      tab={tab}
      pagination={pagination ?? { total: rows.length, page: 1, pageSize: 25 }}
      empty={EMPTY}
    />,
  );

describe('the Workbench row — the cells the design added', () => {
  it('carries NO project cell or column — the page is one project (MOTIR-2761)', () => {
    renderRows([dto({ identifier: 'MOTIR-1' })]);

    // The chip is gone from the row AND its header from the strip. A column
    // whose every row repeats the project switcher two rows above it is not
    // information — and while it was here it was the visible half of a surface
    // reading across a boundary it should not have crossed.
    expect(within(screen.getByTestId('workbench-row-MOTIR-1')).queryByText('Motir')).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Project' })).toBeNull();
    expect(screen.getAllByRole('columnheader').map((c) => c.textContent)).toEqual([
      'Title',
      'Your role',
      'Assignee',
      'Status',
    ]);
  });

  it('names the reader s relation, and marks BOTH as the one worth spotting', () => {
    renderRows([
      dto({ identifier: 'A-1', viewerIsAssignee: true, viewerIsReporter: false }),
      dto({ identifier: 'R-1', viewerIsAssignee: false, viewerIsReporter: true, assigneeId: 'u2' }),
      dto({ identifier: 'B-1', viewerIsAssignee: true, viewerIsReporter: true }),
    ]);

    expect(within(screen.getByTestId('workbench-row-A-1')).getByText('Assigned')).toBeTruthy();
    expect(within(screen.getByTestId('workbench-row-R-1')).getByText('Reported')).toBeTruthy();

    // `Both` is the only value not derivable from the Assignee cell, and it is
    // the dedupe made visible — so it carries WEIGHT as well as ink, the
    // non-colour redundant cue (finding #35).
    const both = within(screen.getByTestId('workbench-row-B-1')).getByText('Both');
    expect(both.className).toContain('font-medium');
    expect(both.className).toContain('--el-text-strong');
  });

  it('reads "Watching" for an item the reader follows but does not own', () => {
    renderRows(
      [
        dto({
          identifier: 'W-1',
          viewerIsAssignee: false,
          viewerIsReporter: false,
          assigneeId: 'u2',
        }),
      ],
      'watching',
    );
    expect(within(screen.getByTestId('workbench-row-W-1')).getByText('Watching')).toBeTruthy();
  });

  it('resolves every row s status against the ACTIVE project s workflow', () => {
    renderRows([dto({ identifier: 'MOTIR-1' }), dto({ identifier: 'MOTIR-2' })]);

    // One project, one workflow, one label — the shape `/items` has always had.
    // The per-project map this replaced was rent Home paid on spanning projects.
    expect(
      within(screen.getByTestId('workbench-row-MOTIR-1')).getByText('In Progress'),
    ).toBeTruthy();
    expect(
      within(screen.getByTestId('workbench-row-MOTIR-2')).getByText('In Progress'),
    ).toBeTruthy();
  });

  it('falls back to the raw status key when the workflow cannot classify it', () => {
    renderRows([dto({ identifier: 'X-1', status: 'some_custom_state' })]);
    expect(
      within(screen.getByTestId('workbench-row-X-1')).getByText('some_custom_state'),
    ).toBeTruthy();
  });

  it('says Unassigned for an assignee who is no longer a workspace MEMBER', () => {
    // A person can leave a workspace while still holding assignments — the row
    // keeps the id and the member list stops carrying the name. The mapper is
    // total over that, because the alternative is a row rendering a raw cuid.
    renderRows([dto({ identifier: 'G-1', assigneeId: 'u_departed' })]);
    expect(within(screen.getByTestId('workbench-row-G-1')).getByText('Unassigned')).toBeTruthy();
    expect(within(screen.getByTestId('workbench-row-G-1')).queryByText('u_departed')).toBeNull();
  });

  it('resolves the assignee name, and says Unassigned rather than nothing', () => {
    renderRows([
      dto({ identifier: 'A-1', assigneeId: 'u2' }),
      dto({ identifier: 'N-1', assigneeId: null, viewerIsAssignee: false }),
    ]);
    expect(within(screen.getByTestId('workbench-row-A-1')).getByText('Mei Lin')).toBeTruthy();
    expect(within(screen.getByTestId('workbench-row-N-1')).getByText('Unassigned')).toBeTruthy();
  });
});

describe('the Workbench row — the agent treatment', () => {
  it('badges the ASSIGNEE AVATAR, and says so for a screen reader', () => {
    renderRows([dto({ identifier: 'AG-1', executor: 'coding_agent' })]);
    const row = screen.getByTestId('workbench-row-AG-1');

    // The meaning is carried by text, not by the glyph — the badge is
    // aria-hidden decoration (the AA rule).
    expect(within(row).getByText('An agent is executing this item')).toBeTruthy();
    expect(row.querySelector('.bg-\\(--el-executor-agent\\)')).toBeTruthy();
    // …and it is on a row in the SAME list, with no section of its own.
    expect(within(row).getByText('Zhu Yue')).toBeTruthy();
  });

  it('leaves a human-executed row unbadged', () => {
    renderRows([dto({ identifier: 'HU-1', executor: 'human' })]);
    const row = screen.getByTestId('workbench-row-HU-1');
    expect(within(row).queryByText('An agent is executing this item')).toBeNull();
    expect(row.querySelector('.bg-\\(--el-executor-agent\\)')).toBeNull();
  });

  it('renders NO agent section or heading anywhere — it is a row state', () => {
    renderRows([
      dto({ identifier: 'AG-1', executor: 'coding_agent' }),
      dto({ identifier: 'HU-1', executor: 'human' }),
    ]);
    // One list, one rowgroup of rows. If an implementation ever sections agent
    // work off, this count changes.
    expect(screen.getAllByRole('row')).toHaveLength(3); // header + two rows
    expect(screen.getAllByRole('table')).toHaveLength(1);
  });
});

describe('the Workbench row — the whole-row link', () => {
  it('points at the item, and a PLAIN click opens the peek instead of navigating', () => {
    renderRows([dto({ identifier: 'MOTIR-1', title: 'The personal reads' })]);
    const link = screen.getByRole('link', { name: 'MOTIR-1 The personal reads' });

    // The href is real, so ⌘/middle-click still opens the detail page in a new
    // tab — the peek is an interception, not a replacement.
    expect(link.getAttribute('href')).toBe('/items/MOTIR-1');

    const pushState = vi.spyOn(window.history, 'pushState');
    fireEvent.click(link, { button: 0 });
    // The SAME `?peek=` island /items, /ready and the board use — a SHALLOW URL
    // push, not a route navigation, so the host page never re-renders. Opening
    // a row from the Workbench is not a different interaction, so it is not a second
    // surface.
    expect(pushState).toHaveBeenCalledWith(null, '', expect.stringContaining('peek=MOTIR-1'));
    pushState.mockRestore();
  });

  it('lets a MODIFIED click through to the browser', () => {
    renderRows([dto({ identifier: 'MOTIR-1', title: 'The personal reads' })]);
    const pushState = vi.spyOn(window.history, 'pushState');
    fireEvent.click(screen.getByRole('link', { name: 'MOTIR-1 The personal reads' }), {
      button: 0,
      metaKey: true,
    });
    // ⌘/ctrl/middle-click keeps its native meaning — open the detail page in a
    // new tab — which is why the row's href has to be real in the first place.
    expect(pushState).not.toHaveBeenCalled();
    pushState.mockRestore();
  });
});

describe('toWorkbenchRowViews — the role fallback', () => {
  it('never leaves a WORK row without a role, even if the read ever widened', () => {
    // Unreachable through the shipped read — its predicate IS assignee-or-
    // reporter — but the mapper is total rather than trusting that, because a
    // row with no role would render an empty cell and look like a bug in the
    // data rather than in the read.
    const [row] = toWorkbenchRowViews(
      [dto({ identifier: 'Z-1', viewerIsAssignee: false, viewerIsReporter: false })],
      WORKFLOW,
      MEMBERS,
      false,
    );
    expect(row?.role).toBe('assigned');
  });
});

describe('toWorkbenchRowViews — the grouped tabs (MOTIR-8015 · MOTIR-8016)', () => {
  it('keeps a context head with no role, its members nested under it in the order sent', () => {
    const members = ['S-2', 'S-3', 'S-4'].map((identifier) => dto({ identifier, kind: 'subtask' }));
    const rows = toWorkbenchRowViews(
      [
        dto({
          identifier: 'S-1',
          kind: 'story',
          viewerIsAssignee: false,
          viewerIsReporter: false,
          groupHead: 'context',
          groupMembers: members,
        }),
      ],
      WORKFLOW,
      MEMBERS,
      false,
    );
    expect(rows.map((r) => [r.identifier, r.role, r.groupHead])).toEqual([
      ['S-1', 'none', 'context'],
    ]);
    expect(rows[0]!.groupMembers.map((r) => [r.identifier, r.role, r.groupHead])).toEqual([
      ['S-2', 'both', null],
      ['S-3', 'both', null],
      ['S-4', 'both', null],
    ]);
  });
});

describe('the Workbench tab strip', () => {
  const counts: HomeTabCountsDto = {
    myWork: 12,
    toDo: 5,
    inProgress: 7,
    toFix: 3,
    toResume: 1,
    recentlyFinished: 2,
    approvals: 0,
    watching: 4,
    planning: 0,
  };

  it('spells each of the six tabs as a real href, with the active one marked', async () => {
    renderRaw(await WorkbenchTabs({ active: 'todo', counts }));

    // The selection is a URL, not component state — which is what makes it
    // linkable, reload-safe and cheap to assert. EVERY tab carries its own
    // `?tab=`, To do included: the bare path names no tab (MOTIR-5218).
    const href = (key: string) => screen.getByTestId(`workbench-tab-${key}`).getAttribute('href');
    expect(href('todo')).toBe('/workbench?tab=todo');
    expect(href('in-progress')).toBe('/workbench?tab=in-progress');
    expect(href('finished')).toBe('/workbench?tab=finished');
    expect(href('watching')).toBe('/workbench?tab=watching');
    expect(href('approvals')).toBe('/workbench?tab=approvals');
    expect(href('to-fix')).toBe('/workbench?tab=to-fix');
    expect(href('to-resume')).toBe('/workbench?tab=to-resume');
    expect(href('planning')).toBe('/workbench?tab=planning');

    expect(screen.getByTestId('workbench-tab-todo').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('workbench-tab-watching').getAttribute('aria-current')).toBeNull();
  });

  it('reads the design s labels — and the first names an ACTION, not a set', async () => {
    renderRaw(await WorkbenchTabs({ active: 'todo', counts }));
    expect(screen.getAllByRole('link').map((l) => l.textContent?.replace(/\d+$/, ''))).toEqual([
      // ⚠️ The LABEL and the SLUG differ on purpose: the other four name a state
      // a work item is IN, and this one names something the READER must do,
      // which is the whole reason it leads the strip. Its href is asserted as
      // `?tab=approvals` above; the two spellings are checked together so
      // neither can be "fixed" into agreement.
      'Waiting on you',
      // § 36.2: Planning is SECOND — what will arrive on the first tab once it is
      // written sits beside what is waiting there now. It is never a landing rung.
      'Planning',
      'To fix',
      // § 35.3 as § 36.2 re-numbers it: To resume is FOURTH — after To fix, before
      // In progress.
      'To resume',
      'In progress',
      'To do',
      'Recently finished',
      'Watching',
    ]);
  });

  it('RENDERS the design order, each tab keeping its own glyph (MOTIR-5217)', async () => {
    const { container } = renderRaw(await WorkbenchTabs({ active: 'todo', counts }));
    // Asserted on the rendered anchors in DOCUMENT order, not on the constant: a
    // strip that re-ordered `WORKBENCH_TABS` but not its own specs would pass a
    // constant check and still render the old order.
    const anchors = [...container.querySelectorAll('[data-testid^="workbench-tab-"]')];
    expect(anchors.map((a) => a.getAttribute('data-testid'))).toEqual([
      'workbench-tab-approvals',
      'workbench-tab-planning',
      'workbench-tab-to-fix',
      'workbench-tab-to-resume',
      'workbench-tab-in-progress',
      'workbench-tab-todo',
      'workbench-tab-finished',
      'workbench-tab-watching',
    ]);
    expect(anchors.map((a) => a.querySelector('svg')?.getAttribute('class'))).toEqual([
      expect.stringContaining('lucide-inbox'),
      expect.stringContaining('lucide-pen-line'),
      expect.stringContaining('lucide-wrench'),
      expect.stringContaining('lucide-circle-pause'),
      expect.stringContaining('lucide-circle-dot'),
      expect.stringMatching(/lucide-circle(?!-)/),
      expect.stringContaining('lucide-circle-check'),
      expect.stringContaining('lucide-star'),
    ]);
  });

  it('marks a non-default tab current on that tab', async () => {
    renderRaw(await WorkbenchTabs({ active: 'finished', counts }));
    expect(screen.getByTestId('workbench-tab-finished').getAttribute('aria-current')).toBe('page');
    expect(screen.getByTestId('workbench-tab-todo').getAttribute('aria-current')).toBeNull();
  });

  it('shows every count', async () => {
    renderRaw(await WorkbenchTabs({ active: 'todo', counts }));
    const count = (key: string) => screen.getByTestId(`workbench-tab-${key}`).textContent;
    expect(count('todo')).toContain('5');
    expect(count('in-progress')).toContain('7');
    expect(count('to-fix')).toContain('3');
    expect(count('to-resume')).toContain('1');
    expect(count('finished')).toContain('2');
    expect(count('watching')).toContain('4');
    // Zero beside four non-zero siblings is INFORMATION — "nothing over there
    // either" — which is why the suppression below is on all-zero, not on each.
    expect(count('approvals')).toContain('0');
  });

  it('SUPPRESSES every count when they are ALL zero', async () => {
    renderRaw(
      await WorkbenchTabs({
        active: 'todo',
        counts: {
          myWork: 0,
          toDo: 0,
          inProgress: 0,
          toFix: 0,
          toResume: 0,
          recentlyFinished: 0,
          approvals: 0,
          watching: 0,
          planning: 0,
        },
      }),
    );
    // A brand-new user's first screen: five "0"s are five numbers they have to
    // read and then discard. The shipped rule, now suppressing five, not two.
    for (const key of [
      'todo',
      'in-progress',
      'to-fix',
      'to-resume',
      'finished',
      'watching',
      'approvals',
    ]) {
      expect(within(screen.getByTestId(`workbench-tab-${key}`)).queryByText('0')).toBeNull();
    }
  });

  it('SCROLLS at narrow widths rather than shrinking or wrapping', async () => {
    renderRaw(await WorkbenchTabs({ active: 'todo', counts }));
    // Measured on the design asset: five tabs are 662px of track and the `< md`
    // content box is 386px, where the two-tab strip this replaces was 249px and
    // fitted. Shrinking truncates the labels that make a tab worth switching to.
    const nav = screen.getByRole('navigation');
    expect(nav.className).toContain('overflow-x-auto');
    expect(nav.className).toContain('max-w-full');
    expect(screen.getByTestId('workbench-tab-todo').className).toContain('shrink-0');
  });
});

describe('Recently finished — the fifth column', () => {
  const finished = (over: Partial<HomeWorkItemRowDto> & { identifier: string }) =>
    dto({ status: 'done', completedAt: '2026-08-11T00:00:00.000Z', ...over });

  it('adds a Finished header, and ONLY on that tab', () => {
    renderRows([finished({ identifier: 'F-1' })], 'finished');
    expect(screen.getAllByRole('columnheader').map((c) => c.textContent)).toEqual([
      'Title',
      'Your role',
      'Assignee',
      'Status',
      'Finished',
    ]);

    cleanup();
    renderRows([dto({ identifier: 'T-1' })], 'todo');
    expect(screen.queryByRole('columnheader', { name: 'Finished' })).toBeNull();
  });

  it('renders the finish time RELATIVE, and yesterday as a word', () => {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    renderRows([finished({ identifier: 'F-1', completedAt: yesterday })], 'finished');
    // `numeric: 'auto'` is what turns −1 into "yesterday" rather than "1 day
    // ago"; a list of this week's work reads as a week, not as arithmetic.
    expect(within(screen.getByTestId('workbench-row-F-1')).getByText('yesterday')).toBeTruthy();
  });

  it('never renders a FUTURE finish — a clock skew is clamped to today', () => {
    const ahead = new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString();
    renderRows([finished({ identifier: 'F-2', completedAt: ahead })], 'finished');
    expect(within(screen.getByTestId('workbench-row-F-2')).getByText('today')).toBeTruthy();
  });

  it('renders an EMPTY finished cell rather than a date it does not have', () => {
    // Unreachable through the shipped read — Recently finished filters on
    // `completedAt >= <window>`, so every row it returns carries one — but the
    // cell is total anyway, because the alternative is `Invalid Date` in a
    // column on the landing page. Cheap to build here (the component takes
    // props), so it is COVERED rather than adjudicated: the arm is only
    // unreachable through one caller, and a component is not owned by its
    // callers.
    renderRows([finished({ identifier: 'F-0', completedAt: null })], 'finished');
    const cells = within(screen.getByTestId('workbench-row-F-0')).getAllByRole('cell');
    expect(cells).toHaveLength(5); // Title · Your role · Assignee · Status · Finished
    expect(cells.at(-1)?.textContent).toBe('');
  });

  it('draws Cancelled BESIDE Done, and not as the same thing', () => {
    // Both are `done`-category and both land here. Cancelled means ABANDONED,
    // not accomplished — the discrimination `applyStatusTransition`'s stamp and
    // `roadmapDoneStatusKeys` already make — so the two carry different chips.
    renderRows(
      [
        finished({ identifier: 'D-1', status: 'done' }),
        finished({ identifier: 'C-1', status: 'cancelled' }),
      ],
      'finished',
    );
    const chip = (id: string) =>
      within(screen.getByTestId(`workbench-row-${id}`)).getByText(
        id === 'D-1' ? 'Done' : 'Cancelled',
      );
    expect(chip('D-1').className).not.toBe(chip('C-1').className);
  });
});

describe('Watching — the two group bands', () => {
  const watching = (identifier: string, status: string) =>
    dto({ identifier, status, viewerIsAssignee: false, viewerIsReporter: false, assigneeId: 'u2' });

  it('bands what is MOVING above what is WAITING, in the read s own order', () => {
    // The READ ordered these (MOTIR-4781); the list finds the boundary rather
    // than sorting, because a client-side re-sort of a keyset-paged list is
    // exactly what stops a page boundary being exact.
    renderRows(
      [watching('M-1', 'in_progress'), watching('M-2', 'in_progress'), watching('W-1', 'todo')],
      'watching',
    );

    const bands = screen.getAllByRole('rowheader').map((b) => b.textContent);
    expect(bands).toEqual(['In progress', 'To do']);

    // Each band carries a COUNT — which is what stops it reading as a second
    // set of column labels, since a column header never counts anything.
    const rows = screen.getAllByRole('row').map((r) => r.textContent ?? '');
    expect(rows[1]).toContain('2');
    expect(rows.findIndex((r) => r.includes('To do'))).toBeGreaterThan(
      rows.findIndex((r) => r.includes('M-2')),
    );
  });

  it('renders only the band a page actually holds', () => {
    // A keyset page can land entirely inside one group; a band over nothing
    // would claim a group the reader cannot see.
    renderRows([watching('W-1', 'todo'), watching('W-2', 'todo')], 'watching');
    expect(screen.getAllByRole('rowheader').map((b) => b.textContent)).toEqual(['To do']);
  });

  it('bands NOTHING on the four work tabs', () => {
    renderRows([dto({ identifier: 'T-1', status: 'in_progress' })], 'in-progress');
    expect(screen.queryAllByRole('rowheader')).toEqual([]);
  });
});

describe('the pager — the last row INSIDE the list box (MOTIR-4853)', () => {
  it('renders the footer inside the bordered box, after the table', () => {
    renderRows([dto({ identifier: 'M-1' })], 'todo', { total: 60, page: 2, pageSize: 25 });

    const table = screen.getByRole('table', { name: 'To do' });
    const nav = screen.getByRole('navigation', { name: 'Pagination' });

    // ⚠️ ASSERTED AS A RELATIONSHIP, not as presence. The change this card makes
    // is WHERE the control sits: it used to be two loose links OUTSIDE the box,
    // which reads as page furniture rather than as part of the list. So the test
    // has to say "inside the same bordered box, and after the rows" — a
    // `getByRole('navigation')` alone would have passed before and after.
    const box = table.parentElement!;
    expect(box.getAttribute('data-surface')).toBe('card');
    expect(box.className).toContain('rounded-(--radius-card)');
    expect(box.contains(nav)).toBe(true);
    // After the table in DOM order — `compareDocumentPosition` reads the tree
    // rather than the class list, so a re-styling cannot make this pass wrongly.
    expect(table.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the window this tab is one page of, from the read', () => {
    renderRows([dto({ identifier: 'M-1' })], 'todo', { total: 60, page: 2, pageSize: 25 });
    expect(
      screen
        .getByText(/Showing/)
        .textContent?.replace(/\s+/g, ' ')
        .trim(),
    ).toBe('Showing 26–50 of 60');
  });

  it('a set that fits one page keeps the range line and drops the page nav', () => {
    renderRows([dto({ identifier: 'M-1' })], 'todo', { total: 9, page: 1, pageSize: 25 });
    expect(screen.getByText(/Showing/)).toBeTruthy();
    expect(screen.queryByRole('navigation', { name: 'Pagination' })).toBeNull();
  });

  it('navigates to the tab-and-page href — and page ONE has no param', () => {
    push.mockClear();
    renderRows([dto({ identifier: 'M-1' })], 'watching', { total: 60, page: 2, pageSize: 25 });

    fireEvent.click(screen.getByRole('button', { name: 'Page 3' }));
    fireEvent.click(screen.getByRole('button', { name: 'Page 1' }));

    // The tab travels with the page, and page 1 is the tab's plain href — the
    // canonical-URL rule `workbenchTabHref` owns.
    expect(push.mock.calls.map(([href]) => href)).toEqual([
      '/workbench?tab=watching&page=3',
      '/workbench?tab=watching',
    ]);
  });
});

describe('Watching over an OFFSET page — the band arrangements the keyset never produced', () => {
  it('a page holding ONLY the `todo` group draws that band alone, with no empty band above', () => {
    // ⚠️ THE ONE ARRANGEMENT THIS SURFACE HAS NEVER RENDERED. Under the keyset
    // every Watching page started at the top of the order, so the first band was
    // always `In progress`; an OFFSET page can land wholly inside the second
    // group (`design/workbench/` Panel 11b). `splitWatchingGroups` already
    // returns an empty `moving` here and the list already renders nothing for
    // it — "already handles it" and "is asserted to handle it" are different
    // states, and only the second survives the next edit.
    renderRows(
      [dto({ identifier: 'W-1', status: 'todo' }), dto({ identifier: 'W-2', status: 'todo' })],
      'watching',
      { total: 140, page: 5, pageSize: 25 },
    );

    const bands = screen.getAllByRole('rowheader').map((n) => n.textContent?.trim());
    expect(bands).toEqual(['To do']);
    expect(screen.queryByText('In progress')).toBeNull();
  });

  it('a page that STRADDLES the boundary keeps the two bands in order', () => {
    renderRows(
      [
        dto({ identifier: 'W-1', status: 'in_progress' }),
        dto({ identifier: 'W-2', status: 'todo' }),
      ],
      'watching',
      { total: 140, page: 3, pageSize: 25 },
    );

    expect(screen.getAllByRole('rowheader').map((n) => n.textContent?.trim())).toEqual([
      'In progress',
      'To do',
    ]);
  });
});

// ── A PAGER MOVE IS A LOAD (Story MOTIR-5238 · MOTIR-5242; moved here by
// MOTIR-5996) ────────────────────────────────────────────────────────────────
//
// `useLiveRows` resets on a change of its reset key, and HOLDS a row the server
// stopped returning when the key is the same. The work tabs key on
// `${tab}:${page}`, so a pager move must start the window clean: without the
// reset, page one's rows would be held onto page two and the reader would see a
// list that is two pages at once.
//
// ⚠️ THIS TEST LIVES HERE BECAUSE THE APPROVALS TAB LOST ITS PAGER (MOTIR-5998).
// The reset branch used to be covered through `ApprovalsList` in
// `workbench-live.test.tsx`; that tab now passes a CONSTANT key, so the only
// surface that can still change one is this list.
describe('the live window RESETS on a pager move', () => {
  it('page two holds none of page one’s rows', () => {
    const view = renderRows([dto({ identifier: 'W-1' })], 'todo', {
      total: 40,
      page: 1,
      pageSize: 25,
    });
    expect(screen.getByText('W-1')).toBeTruthy();

    view.rerender(
      <WorkbenchList
        rows={toWorkbenchRowViews([dto({ identifier: 'W-26' })], WORKFLOW, MEMBERS, false)}
        label="To do"
        tab="todo"
        pagination={{ total: 40, page: 2, pageSize: 25 }}
        empty={EMPTY}
      />,
    );

    expect(screen.getByText('W-26')).toBeTruthy();
    // Held rather than reset, W-1 would still be on screen — a list showing two
    // pages at once.
    expect(screen.queryByText('W-1')).toBeNull();
  });
});

// ── THE CI BADGE ON A WORKBENCH ROW (Story MOTIR-5469 · MOTIR-5475) ───────────
// Design: `design/workbench/workbench--ci-badge.mock.html`, spec
// `design/workbench/design-notes.md` § *The CI badge (MOTIR-5471)*.
//
// This is the tab the badge exists for. `HOME_SLICE_IN_PROGRESS` is a status
// CATEGORY, and `implemented` is in it — so a red Implemented card the viewer is
// assigned to or reported IS on the In progress tab, which is exactly the card a
// person is scanning for.
describe('WorkbenchList — the CI badge (MOTIR-5475)', () => {
  function badge(container: ParentNode): HTMLElement | null {
    return container.querySelector('[data-ci-state]');
  }

  it('renders the badge for failing and for running', () => {
    for (const state of ['failing', 'running'] as const) {
      const { container } = renderRows(
        [dto({ identifier: 'MOTIR-1', ciState: state })],
        'in-progress',
      );
      const found = badge(container);
      expect(found).toBeTruthy();
      expect(found!.getAttribute('data-ci-state')).toBe(state);
      // The ROW form: a labelled glyph, never the board card's pill — the title
      // track cannot hold a pill at this row's 622px minimum.
      expect(found!.getAttribute('role')).toBe('img');
      expect(found!.getAttribute('aria-label')).toBe(
        state === 'failing' ? 'Checks failing' : 'Checks running',
      );
      cleanup();
    }
  });

  it('renders NO badge for passing or for null', () => {
    for (const ciState of ['passing', null] as const) {
      const { container } = renderRows([dto({ identifier: 'MOTIR-2', ciState })], 'in-progress');
      expect(badge(container)).toBeNull();
      cleanup();
    }
  });

  it('renders NO badge on a Recently finished row, structurally', () => {
    // Not an exception: that tab lists `done`-CATEGORY items and `ciBadgeState`
    // draws nothing for those, so the tab needs no special case and no extra
    // column. The value stays STORED — it is simply not drawn.
    const { container } = renderRows(
      [
        dto({
          identifier: 'MOTIR-3',
          ciState: 'failing',
          status: 'done',
          completedAt: '2026-08-12T00:00:00.000Z',
        }),
      ],
      'finished',
    );
    expect(badge(container)).toBeNull();
  });
});
