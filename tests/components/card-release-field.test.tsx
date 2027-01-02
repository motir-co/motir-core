// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import type { QuickViewData } from '@/lib/dto/quickView';
import type {
  CardReleaseDto,
  ProjectReleaseDto,
  ReleaseCardsReviewDto,
  ReleaseReviewCardDto,
} from '@/lib/dto/releases';
import type { WorkItemDto } from '@/lib/dto/workItems';
import type { WorkflowDto } from '@/lib/dto/workflows';

// The Release field of a card, on its page and in its quick view (Story MOTIR-7139 ·
// MOTIR-13915), per `design/releases/releases--add-cards.mock.html` panels 1, 2 and 14.
// Both are driven by the same cases, because both say the same.

const { api, list, refresh, updateIssueAction, changeStatusAction } = vi.hoisted(() => ({
  api: { review: vi.fn(), save: vi.fn() },
  list: vi.fn(),
  refresh: vi.fn(),
  updateIssueAction: vi.fn(),
  changeStatusAction: vi.fn(),
}));
vi.mock('@/lib/releases/cardReleaseClient', () => ({ cardReleaseClient: api }));
vi.mock('@/lib/releases/client', () => ({ releasesClient: { list } }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh, push: vi.fn() }),
  usePathname: () => '/items',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/app/(authed)/items/[key]/edit/actions', () => ({
  updateIssueAction,
  changeStatusAction,
}));
vi.mock('@/app/(authed)/items/actions', () => ({ listCandidateParentsAction: vi.fn() }));
vi.mock('@/app/(authed)/items/[key]/customFieldActions', () => ({
  setCustomFieldValueAction: vi.fn(),
}));
vi.mock('@/app/(authed)/items/[key]/labelComponentActions', () => ({
  addLabelAction: vi.fn(),
  removeLabelAction: vi.fn(),
  addComponentAction: vi.fn(),
  removeComponentAction: vi.fn(),
}));
vi.mock('@/components/issues/actions/workItemActionsClient', () => ({
  setWorkItemSprint: vi.fn(),
}));

import { ProjectAccessProvider } from '@/app/(authed)/_components/ProjectAccessProvider';
import { IssueQuickViewPanel } from '@/app/(authed)/items/_components/IssueQuickViewPanel';
import { CoreFieldsPanel } from '@/app/(authed)/items/[key]/_components/CoreFieldsPanel';
import { OptimisticStatusProvider } from '@/app/(authed)/items/[key]/_components/OptimisticStatusProvider';
import { ToastProvider } from '@/components/ui/Toast';

const V1: ProjectReleaseDto = {
  id: 'r1',
  version: '1.0',
  releaseDate: '2999-02-01',
  description: null,
  stage: 'planned',
  open: true,
};
const V2: ProjectReleaseDto = { ...V1, id: 'r2', version: '2.0' };
const PAST: CardReleaseDto = {
  id: 'r0',
  version: '0.9',
  releaseDate: '2001-01-01',
  stage: 'planned',
};
const OUT: CardReleaseDto = { ...PAST, stage: 'released' };

const status = (key: string, label: string, category: 'todo' | 'in_progress' | 'done') => ({
  id: key,
  projectId: 'p',
  key,
  label,
  category,
  color: null,
  position: key,
  isInitial: key === 'todo',
});
const WORKFLOW: WorkflowDto = {
  statuses: [
    status('todo', 'To Do', 'todo'),
    status('in_review', 'In Review', 'in_progress'),
    status('done', 'Done', 'done'),
  ],
  transitions: [],
  policyMode: 'open',
};
const ME: ReleaseReviewCardDto = {
  id: 'wi',
  key: 'APP-7',
  title: 'The card',
  kind: 'task',
  status: 'in_review',
  pickedParentId: null,
};
const CHILD: ReleaseReviewCardDto = { ...ME, id: 'child', key: 'APP-8', pickedParentId: 'wi' };

interface Shown {
  kind?: 'epic' | 'task';
  status?: 'todo' | 'in_review' | 'done';
  release?: CardReleaseDto | null;
  live?: boolean;
  canEdit?: boolean;
}
const item = ({ kind = 'task', status: key = 'in_review', release = null }: Shown) =>
  ({
    id: 'wi',
    identifier: 'APP-7',
    key: 7,
    kind,
    title: 'The card',
    status: key,
    release,
    priority: 'medium',
    assigneeId: null,
    reporterId: 'u',
    parentId: null,
    dueDate: null,
    estimateMinutes: null,
    storyPoints: null,
    sprintId: null,
    type: null,
    executor: null,
    difficulty: null,
    obsolescence: null,
    obsolescenceNoteMd: null,
    descriptionMd: null,
    explanationMd: null,
    targetRepos: [],
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: 'token-1',
  }) as unknown as WorkItemDto;
const peek = (shown: Shown): QuickViewData => {
  const key = shown.status ?? 'in_review';
  const { label, category } = WORKFLOW.statuses.find((s) => s.key === key)!;
  const { release, ...rest } = item(shown) as WorkItemDto & { release: CardReleaseDto | null };
  return {
    ...(rest as unknown as QuickViewData),
    ...(shown.live === false ? {} : { release }),
    projectIdentifier: 'APP',
    statusLabel: label,
    statusCategory: category,
    workItemRefs: {},
    folderId: null,
    folderPath: [],
    fixReason: null,
    assigneeName: null,
    reporterName: 'Someone',
    labels: [],
    components: [],
    dueLabel: null,
    sprintName: null,
    estimateLabel: null,
    customFields: [],
    archived: null,
    parent: null,
    readiness: null,
    pullRequests: [],
    repoDelivery: [],
    deliveries: [],
    hasChildren: false,
    canPlan: false,
    workflow: WORKFLOW,
    members: [],
    sprints: [],
    projectComponents: [],
    estimation: {
      estimationStatistic: 'story_points',
      pointScale: 'fibonacci',
      customScaleValues: [],
      canEdit: false,
    },
  };
};

const onEdited = vi.fn();
const SURFACES = {
  page: (shown: Shown) => (
    <OptimisticStatusProvider serverStatus={item(shown).status}>
      <CoreFieldsPanel
        item={item(shown)}
        members={[]}
        workflow={WORKFLOW}
        parent={null}
        releases={shown.live === false ? undefined : { projectKey: 'APP' }}
      />
    </OptimisticStatusProvider>
  ),
  'quick view': (shown: Shown) => (
    <IssueQuickViewPanel state="ready" data={peek(shown)} onEdited={onEdited} />
  ),
} as const;
type Surface = keyof typeof SURFACES;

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
const no = (refusal: unknown) => ({ ok: false, refusal });

const fetchMock = vi.fn();
beforeEach(() => {
  for (const mock of [api.review, api.save, list, refresh, onEdited, updateIssueAction, fetchMock])
    mock.mockReset();
  list.mockResolvedValue(ok([V1, V2]));
  api.review.mockResolvedValue(ok(lists({ added: [ME] })));
  api.save.mockResolvedValue(ok(lists({ added: [ME] })));
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockResolvedValue(new Response('{}', { status: 404 }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** What the card is once the save has answered. */
const storedAs = (shown: Shown, updatedAt = 'token-2') =>
  fetchMock.mockImplementation(async (url: string) =>
    url.startsWith('/api/work-items/peek')
      ? new Response(JSON.stringify({ ...peek(shown), updatedAt }))
      : new Response('{}', { status: 404 }),
  );

describe.each(Object.keys(SURFACES) as Surface[])('the Release field on the %s', (surface) => {
  const draw = (shown: Shown = {}) =>
    renderWithIntl(
      <ProjectAccessProvider
        permissions={shown.canEdit === false ? [] : ['work_item:edit', 'project:administer']}
      >
        <ToastProvider>{SURFACES[surface](shown)}</ToastProvider>
      </ProjectAccessProvider>,
    );
  const label = () => screen.getByText('Release', { selector: 'div, dt' });
  const field = () =>
    surface === 'page'
      ? label().parentElement!.parentElement!
      : label().closest<HTMLElement>('[data-rail-field]')!;
  const chevron = () => within(field()).queryByRole('button', { expanded: false });
  const pick = async (name: RegExp | string) => {
    fireEvent.click(chevron()!);
    fireEvent.click(await screen.findByRole('option', { name }));
  };

  it('sits after Sprint, and after Due date on an epic, which has no Sprint', () => {
    const labels = () =>
      screen
        .getAllByText(/^(Due date|Sprint|Release|Story points)$/, { selector: 'div, dt' })
        .map((el) => el.textContent);
    const drawn = draw();
    expect(labels()).toEqual(['Due date', 'Sprint', 'Release', 'Story points']);
    drawn.unmount();
    draw({ kind: 'epic' });
    expect(labels()).toEqual(['Due date', 'Release', 'Story points']);
  });

  it('is not there on a developing project', () => {
    draw({ live: false });
    expect(screen.queryByText('Release', { selector: 'div, dt' })).toBeNull();
  });

  it('shows the version, the date, and that a release is out or its date has passed', () => {
    for (const [release, text] of [
      [null, 'No release'],
      [V1, '1.0Feb 1, 2999'],
      [PAST, '0.9Jan 1, 2001Date passed'],
      [OUT, '0.9Jan 1, 2001Released'],
    ] as const) {
      const drawn = draw({ release });
      expect(field().textContent).toBe(`Release${text}`);
      drawn.unmount();
    }
  });

  it('is the value alone to a person who may not edit the card', () => {
    draw({ release: V1, canEdit: false });
    expect(field().textContent).toContain('1.0');
    expect(within(field()).queryByRole('button')).toBeNull();
  });

  it('can only be cleared on a card that is done, and has no control there without one', async () => {
    const drawn = draw({ status: 'done' });
    expect(within(field()).queryByRole('button')).toBeNull();
    drawn.unmount();
    draw({ status: 'done', release: V1 });
    fireEvent.click(chevron()!);
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual([
      'No release',
    ]);
  });

  const LINE = /^In release .*, not yet released$/;
  it('says that a done card is not with users yet, also once the date has passed', () => {
    for (const canEdit of [true, false])
      for (const release of [V1, PAST]) {
        const drawn = draw({ status: 'done', release, canEdit });
        expect(within(field()).getByText(LINE).textContent).toBe(
          `In release ${release.version}, not yet released`,
        );
        expect(screen.getAllByText('Done').length).toBeGreaterThan(0);
        drawn.unmount();
      }
  });

  it('says nothing for a released release, for none, and on a card that is not done', () => {
    for (const shown of [
      { status: 'done', release: OUT },
      { status: 'done', release: null },
      { status: 'in_review', release: V1 },
      { status: 'done', release: V1, live: false },
    ] as Shown[]) {
      const drawn = draw(shown);
      expect(screen.queryByText(LINE)).toBeNull();
      drawn.unmount();
    }
  });

  it('takes the line away with the release, without a reload', async () => {
    storedAs({ status: 'done', release: null });
    draw({ status: 'done', release: V1 });
    await pick('No release');
    await waitFor(() => expect(screen.queryByText(LINE)).toBeNull());
  });

  it('follows the status that is picked on the card', async () => {
    changeStatusAction.mockResolvedValue({ ok: true });
    draw({ status: 'in_review', release: V1 });
    expect(screen.queryByText(LINE)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Edit Status/i }));
    const closed = screen.queryByRole('combobox', { name: 'Status' });
    if (closed?.getAttribute('aria-expanded') === 'false') fireEvent.click(closed);
    fireEvent.click(await screen.findByRole('option', { name: /Done$/ }));
    expect(await within(field()).findByText(LINE)).toBeTruthy();
  });

  it('saves a change that reaches nothing else at once, and shows it when it is stored', async () => {
    let saved!: (value: unknown) => void;
    api.save.mockReturnValue(new Promise((resolve) => (saved = resolve)));
    storedAs({ release: V2 });
    draw({ release: V1 });
    await pick(/2\.0/);
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
    expect(api.review).toHaveBeenCalledWith('APP', {
      cardIds: ['wi'],
      change: { releaseId: 'r2' },
    });
    expect(api.save).toHaveBeenCalledWith('APP', {
      cardIds: ['wi'],
      releaseId: 'r2',
      confirmedCardIds: [],
    });
    expect(screen.queryByRole('dialog')).toBeNull();
    // The old value stays, with the running bar, until the answer.
    expect(field().textContent).toContain('1.0');
    expect(within(field()).getByRole('status').textContent).toBe('Saving');
    await act(async () => saved(ok(lists({ added: [ME] }))));
    await waitFor(() => expect(field().textContent).toContain('2.0'));
    expect(within(field()).getByRole('status').textContent).toBe('Saved');
    if (surface === 'page') expect(refresh).toHaveBeenCalledTimes(1);
    else expect(onEdited).toHaveBeenCalledTimes(1);
  });

  it('lets another field be edited straight afterwards, with the stored token', async () => {
    updateIssueAction.mockResolvedValue({ ok: true, updatedAt: 'token-3' });
    storedAs({ release: V1 });
    draw();
    await pick(/1\.0/);
    await waitFor(() => expect(field().textContent).toContain('1.0'));
    fireEvent.click(screen.getByRole('button', { name: /^Edit Priority/i }));
    const closed = screen.queryByRole('combobox', { name: 'Priority' });
    if (closed?.getAttribute('aria-expanded') === 'false') fireEvent.click(closed);
    fireEvent.click(await screen.findByRole('option', { name: /High$/ }));
    await waitFor(() => expect(updateIssueAction).toHaveBeenCalled());
    expect(updateIssueAction.mock.calls[0]![0]).toMatchObject({ expectedUpdatedAt: 'token-2' });
  });

  it('changes nothing when the release it has is picked', async () => {
    draw({ release: V1 });
    await pick(/1\.0/);
    expect(api.review).not.toHaveBeenCalled();
    expect(field().textContent).toContain('1.0');
  });

  it('opens the review when the change reaches further, and shows the status that moved', async () => {
    api.review.mockResolvedValue(ok(lists({ added: [ME], movesToToDo: [ME] })));
    storedAs({ release: V1, status: 'todo' });
    draw();
    await pick(/1\.0/);
    const dialog = await screen.findByRole('dialog', { name: 'Add to 1.0' });
    expect(api.save).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move 1 to To Do and add' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.save).toHaveBeenCalledWith('APP', {
      cardIds: ['wi'],
      releaseId: 'r1',
      confirmedCardIds: ['wi'],
    });
    expect(field().textContent).toContain('1.0');
    // The quick view's header follows when its host reads the item again (`onEdited`).
    if (surface === 'page') expect(screen.queryByText('In Review')).toBeNull();
    expect(screen.getAllByText('To Do').length).toBeGreaterThan(0);
  });

  it.each([
    ['another card', { added: [ME, CHILD] }],
    ['a done child', { added: [ME], skippedDone: [CHILD] }],
    ['a card at Planning', { added: [ME], keepsStatus: [ME] }],
  ])('opens the review for %s, and cancelling changes nothing', async (_, over) => {
    api.review.mockResolvedValue(ok(lists(over)));
    draw();
    await pick(/1\.0/);
    const dialog = await screen.findByRole('dialog', { name: 'Add to 1.0' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.save).not.toHaveBeenCalled();
    expect(field().textContent).toBe('ReleaseNo release');
    await waitFor(() => expect(document.activeElement).toBe(chevron()));
  });

  it('asks again when another card would now move, and saves what is confirmed then', async () => {
    const second = lists({ added: [ME, CHILD], movesToToDo: [ME, CHILD] });
    api.review.mockResolvedValue(ok(lists({ added: [ME, CHILD], movesToToDo: [ME] })));
    api.save.mockResolvedValueOnce(
      no({ kind: 'moveUnconfirmed', code: 'RELEASE_MOVE_UNCONFIRMED', review: second }),
    );
    storedAs({ release: V1, status: 'todo' });
    draw();
    await pick(/1\.0/);
    fireEvent.click(await screen.findByRole('button', { name: 'Move 1 to To Do and add' }));
    expect(await screen.findByText(/Another item would now go back to To Do too/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Move 2 to To Do and add' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.save.mock.calls.map(([, input]) => input.confirmedCardIds)).toEqual([
      ['wi'],
      ['wi', 'child'],
    ]);
  });

  it('warns for the first time when the work started after the review', async () => {
    api.save.mockResolvedValueOnce(
      no({
        kind: 'moveUnconfirmed',
        code: 'RELEASE_MOVE_UNCONFIRMED',
        review: lists({ added: [ME], movesToToDo: [ME] }),
      }),
    );
    draw();
    await pick(/1\.0/);
    expect((await screen.findByRole('alert')).textContent).toContain('1 item goes back to To Do');
    expect(screen.queryByText(/Nothing was saved yet/)).toBeNull();
  });

  it('keeps the review through a failed save, and sends the same again', async () => {
    api.review.mockResolvedValue(ok(lists({ added: [ME], movesToToDo: [ME] })));
    api.save.mockResolvedValueOnce(no({ kind: 'failed' }));
    storedAs({ release: V1, status: 'todo' });
    draw();
    await pick(/1\.0/);
    fireEvent.click(await screen.findByRole('button', { name: 'Move 1 to To Do and add' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.save.mock.calls[1]).toEqual(api.save.mock.calls[0]);
  });

  it('says in the review why the save was refused', async () => {
    api.review.mockResolvedValue(ok(lists({ added: [ME, CHILD] })));
    api.save.mockResolvedValueOnce(no({ kind: 'gone', code: 'RELEASE_NOT_FOUND' }));
    draw();
    await pick(/1\.0/);
    fireEvent.click(await screen.findByRole('button', { name: 'Add 2 items' }));
    const dialog = screen.getByRole('dialog');
    expect(await within(dialog).findByText(/This release was deleted/)).toBeTruthy();
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Close' }).at(-1)!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(field().textContent).toBe('ReleaseNo release');
  });

  it('puts a failure under the old value, and Try again sends the same choice', async () => {
    api.save.mockResolvedValueOnce(no({ kind: 'failed' }));
    storedAs({ release: V2 });
    draw({ release: V1 });
    await pick(/2\.0/);
    const alert = await within(field()).findByRole('alert');
    expect(alert.textContent).toContain("Couldn't save the release of this item.");
    expect(field().textContent).toContain('1.0');
    api.review.mockResolvedValueOnce(no({ kind: 'failed' }));
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(api.review).toHaveBeenCalledTimes(2));
    fireEvent.click(await within(field()).findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(field().textContent).toContain('2.0'));
    expect(api.review.mock.calls.map(([, input]) => input.change)).toEqual(
      Array(3).fill({ releaseId: 'r2' }),
    );
  });

  it('puts a refusal under the old value, with no second attempt', async () => {
    const cases = [
      [
        () =>
          api.review.mockResolvedValueOnce(
            no({ kind: 'notOpen', code: 'RELEASE_NOT_OPEN', nextOpenRelease: V1 }),
          ),
        '2.0 is no longer open, so it takes no items. The next open release is 1.0, on Feb 1, 2999.',
      ],
      [
        () => api.review.mockResolvedValueOnce(ok(lists({ skippedDone: [ME] }))),
        "APP-7 is done, so it can't be added to a release.",
      ],
      [
        () =>
          api.save.mockResolvedValueOnce(
            no({ kind: 'cardDone', code: 'RELEASE_CARD_DONE', cards: [ME] }),
          ),
        "APP-7 is done, so it can't be added to a release.",
      ],
    ] as const;
    for (const [given, text] of cases) {
      given();
      const drawn = draw({ release: V1 });
      await pick(/2\.0/);
      const alert = await within(field()).findByRole('alert');
      expect(alert.textContent).toBe(text);
      expect(within(alert).queryByRole('button')).toBeNull();
      expect(field().textContent).toContain('1.0');
      drawn.unmount();
    }
  });

  it('shows what was picked when the stored card cannot be read back', async () => {
    fetchMock.mockRejectedValue(new TypeError('offline'));
    api.review.mockResolvedValue(ok(lists({ cleared: [ME] })));
    api.save.mockResolvedValue(ok(lists({ cleared: [ME] })));
    draw({ release: V1 });
    await pick('No release');
    await waitFor(() => expect(field().textContent).toContain('No release'));
    expect(api.save.mock.calls[0]![1]).toMatchObject({ releaseId: null });
  });
});
