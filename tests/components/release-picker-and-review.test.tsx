// @vitest-environment happy-dom
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import type {
  ProjectReleaseDto,
  ReleaseCardsReviewDto,
  ReleaseReviewCardDto,
} from '@/lib/dto/releases';

// The release picker and the review every screen that changes a release uses (Story
// MOTIR-7139 · MOTIR-13915), per `design/releases/releases--add-cards.mock.html` panels 3
// and 8 to 12. The calls are stubbed at the two clients, which have their own suites.

const { list, review } = vi.hoisted(() => ({ list: vi.fn(), review: vi.fn() }));
vi.mock('@/lib/releases/client', () => ({ releasesClient: { list } }));
vi.mock('@/lib/releases/cardReleaseClient', () => ({ cardReleaseClient: { review } }));

import { ProjectAccessProvider } from '@/app/(authed)/_components/ProjectAccessProvider';
import { ReleasePicker } from '@/components/releases/ReleasePicker';
import { ReleaseReview } from '@/components/releases/ReleaseReview';

const release = (version: string, over: Partial<ProjectReleaseDto> = {}): ProjectReleaseDto => ({
  id: `r-${version}`,
  version,
  releaseDate: '2999-02-01',
  description: null,
  stage: 'planned',
  open: true,
  ...over,
});
const V1 = release('1.0');
const V2 = release('2.0', { releaseDate: '2999-03-01' });
const OUT = release('0.9', { stage: 'released', open: false });
const ok = <T,>(data: T) => ({ ok: true, data });
const FAILED = { ok: false, refusal: { kind: 'failed' } };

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
const card = (key: string, pickedParentId: string | null = null): ReleaseReviewCardDto => ({
  id: key.toLowerCase(),
  key,
  title: `Title of ${key}`,
  kind: 'task',
  status: 'todo',
  pickedParentId,
});

beforeEach(() => {
  list.mockReset().mockResolvedValue(ok([V1, V2, OUT]));
  review.mockReset();
});
afterEach(cleanup);

describe('ReleasePicker', () => {
  const onPick = vi.fn();
  beforeEach(() => onPick.mockReset());
  const draw = (over: Partial<ComponentProps<typeof ReleasePicker>> = {}, admin = true) =>
    renderWithIntl(
      <ProjectAccessProvider permissions={admin ? ['project:administer'] : ['work_item:edit']}>
        <ReleasePicker projectKey="APP" value={null} autoOpen onPick={onPick} {...over} />
      </ProjectAccessProvider>,
    );
  const choices = async () =>
    (await screen.findAllByRole('option')).map((option) => option.textContent);

  it('offers the way to clear and the open releases with their date, the current one marked', async () => {
    draw({ value: V2.id, current: V2 });
    await screen.findByRole('option', { name: /2\.0/ });
    expect(await choices()).toEqual(['No release', '1.0Feb 1, 2999', '2.0Mar 1, 2999']);
    expect(screen.getByRole('option', { selected: true }).textContent).toContain('2.0');
    fireEvent.click(screen.getByRole('option', { name: /1\.0/ }));
    expect(onPick).toHaveBeenCalledWith(V1);
  });

  it('hands back null to clear, and can leave out that and one release', async () => {
    const drawn = draw();
    fireEvent.click(await screen.findByRole('option', { name: 'No release' }));
    expect(onPick).toHaveBeenCalledWith(null);
    drawn.unmount();
    draw({ clearable: false, excludeId: V1.id });
    await screen.findByRole('option', { name: /2\.0/ });
    expect(await choices()).toEqual(['2.0Mar 1, 2999']);
  });

  it('can be searched from eight open releases on', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => release(`3.${i}`));
    list.mockResolvedValue(ok(many(7)));
    const drawn = draw();
    await screen.findByRole('option', { name: /3\.6/ });
    expect(screen.queryByPlaceholderText('Search by version')).toBeNull();
    drawn.unmount();
    list.mockResolvedValue(ok(many(8)));
    draw();
    await screen.findByRole('option', { name: /3\.7/ });
    fireEvent.change(screen.getByPlaceholderText('Search by version'), { target: { value: 'x' } });
    expect(await screen.findByText('No open release matches.')).toBeTruthy();
  });

  it('says that the release it stands on is no longer open', async () => {
    draw({ value: OUT.id, current: OUT });
    expect(await screen.findByText(/0\.9 is no longer open/)).toBeTruthy();
    expect(document.querySelector('[aria-haspopup="listbox"]')!.textContent).toContain('0.9');
  });

  it('says that no release is open, to an admin with the way to make one', async () => {
    list.mockResolvedValue(ok([OUT]));
    const drawn = draw();
    const link = await screen.findByRole('link', { name: 'Releases page' });
    expect(link.getAttribute('href')).toBe('/releases');
    expect(await choices()).toEqual(['No release']);
    drawn.unmount();
    draw({ clearable: false }, false);
    expect(await screen.findByText(/A project admin can create one/)).toBeTruthy();
    expect(screen.queryByRole('option')).toBeNull();
  });

  it('shows that the releases are read, and reads them again after a failure', async () => {
    let answer!: (value: unknown) => void;
    list.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    draw();
    expect(await screen.findByText('Reading the releases…')).toBeTruthy();
    await act(async () => answer(FAILED));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't read the releases.");
    expect(await choices()).toEqual(['No release']);
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('option', { name: /1\.0/ })).toBeTruthy();
  });

  it('offers only clearing for a card that is done, and reads nothing for it', async () => {
    draw({ clearOnly: true, value: OUT.id, current: OUT });
    expect(await screen.findByText(/its release can only be cleared/)).toBeTruthy();
    expect(await choices()).toEqual(['No release']);
    expect(list).not.toHaveBeenCalled();
  });

  it('as an action over many cards names itself and marks no choice', async () => {
    draw({ trigger: { icon: <i />, label: 'Set release' } });
    await screen.findByRole('option', { name: /1\.0/ });
    expect(screen.queryByRole('option', { selected: true })).toBeNull();
    expect(document.querySelector('[aria-haspopup="listbox"]')!.textContent).toBe('Set release');
  });
});

describe('ReleaseReview', () => {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  beforeEach(() => {
    onConfirm.mockReset();
    onCancel.mockReset();
  });
  type Props = ComponentProps<typeof ReleaseReview>;
  const element = (over: Partial<Props> = {}) => (
    <ReleaseReview
      projectKey="APP"
      cardIds={['a-1']}
      target={{ kind: 'release', id: V1.id, version: '1.0' }}
      onConfirm={onConfirm}
      onCancel={onCancel}
      {...over}
    />
  );
  const draw = (over: Partial<Props> = {}) => renderWithIntl(element(over));
  const groups = () =>
    screen.queryAllByRole('region').map((region) => region.querySelector('h3')!.textContent);
  const button = (name: string | RegExp) => screen.getByRole('button', { name });

  it('names every group with its number, and the children under the parent that brings them', () => {
    const story = card('A-1');
    const child = card('A-2', 'a-1');
    const leaving = { ...card('A-3', 'a-1'), release: V2 };
    draw({
      review: lists({
        added: [story, child, leaving],
        leaving: [leaving],
        keepsStatus: [child],
        skippedDone: [card('A-4', 'a-1'), card('A-5', 'a-1')],
        unchanged: [card('A-6', 'a-1')],
      }),
    });
    expect(screen.getByRole('dialog', { name: 'Add to 1.0' })).toBeTruthy();
    expect(groups()).toEqual([
      '3 items are added',
      '1 item leaves another release',
      '1 item keeps its status',
      '2 items are skipped because they are done',
      '1 item is already in 1.0 and stays as it is',
    ]);
    const [added, left] = screen.getAllByRole('region');
    const parent = within(added!).getByText('A-1').closest('li')!;
    expect(within(parent).getByText('Title of A-2')).toBeTruthy();
    expect(left!.textContent).toContain('from 2.0');
    // The parent is not in this group, so a line names it.
    expect(left!.textContent).toContain('Comes with A-1');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(button('Add 3 items'));
    expect(onConfirm).toHaveBeenCalledWith([]);
    expect(review).not.toHaveBeenCalled();
  });

  it('puts a nested bringer and its own children where each belongs', () => {
    // Cleared out of two releases: each child comes with the parent it shared one with.
    draw({
      target: { kind: 'clear' },
      review: lists({
        cleared: [card('A-1'), card('A-2', 'a-1'), card('A-3', 'a-2')],
        skippedDone: [card('A-4', 'a-1')],
      }),
    });
    expect(screen.getByRole('dialog', { name: 'Clear the release' })).toBeTruthy();
    expect(groups()).toEqual([
      '3 items have their release cleared',
      '1 done item is skipped and stays in its release',
    ]);
    expect(screen.getAllByRole('region')[0]!.textContent).toContain('Comes with A-2');
    expect(button('Clear 3 items')).toBeTruthy();
  });

  it('warns first about started work, and hands back exactly the cards it warned about', () => {
    const moving = [card('A-1'), card('A-2', 'a-1')];
    draw({
      review: lists({ added: moving, movesToToDo: moving, parentsToToDo: [card('A-9')] }),
    });
    const warning = screen.getByRole('alert');
    expect(warning.textContent).toContain('2 items go back to To Do');
    expect(warning.textContent).toContain('they have to be run again');
    expect(warning.textContent).toContain('stay open and linked');
    expect(warning.textContent).toContain('1 parent follows its children');
    expect(warning.textContent).toContain('A-9');
    expect(
      warning.compareDocumentPosition(screen.getAllByRole('region')[0]!) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const confirm = button('Move 2 to To Do and add');
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(onConfirm.mock.calls).toEqual([[['a-1', 'a-2']]]);
  });

  it('asked again, marks the card that was not in the warning', () => {
    const moving = [card('A-1'), card('A-2')];
    const second = lists({ added: moving, movesToToDo: moving });
    const drawn = draw({ review: lists({ added: [moving[0]!], movesToToDo: [moving[0]!] }) });
    fireEvent.click(button('Move 1 to To Do and add'));
    drawn.rerender(element({ again: { review: second, confirmed: ['a-1'] } }));
    const warning = screen.getByRole('alert');
    expect(warning.textContent).toContain('Another item would now go back to To Do too.');
    const marked = within(warning).getAllByText('New');
    expect(marked).toHaveLength(1);
    expect(marked[0]!.closest('li')!.textContent).toContain('A-2');
    fireEvent.click(button('Move 2 to To Do and add'));
    expect(onConfirm).toHaveBeenLastCalledWith(['a-1', 'a-2']);
  });

  it('asks for the review of a release that is not saved yet, and tries again', async () => {
    review.mockResolvedValueOnce(FAILED);
    draw({
      cardIds: ['a-1', 'a-2'],
      target: { kind: 'create', version: '3.0', releaseDate: '2999-01-01' },
    });
    expect(screen.getByText(/Reading what will happen/).getAttribute('role')).toBe('status');
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain("Couldn't read what will happen");
    const moving = card('A-1');
    review.mockResolvedValueOnce(ok(lists({ added: [moving], movesToToDo: [moving] })));
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Move 1 to To Do and create' })).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Create 3.0 with these items' })).toBeTruthy();
    expect(review.mock.calls).toEqual(
      Array(2).fill(['APP', { cardIds: ['a-1', 'a-2'], change: { releaseDate: '2999-01-01' } }]),
    );
  });

  it('confirms a create that moves nothing with its own words', () => {
    draw({
      target: { kind: 'create', version: '3.0', releaseDate: '2999-01-01' },
      review: lists({ added: [card('A-1')] }),
    });
    expect(button('Create release')).toBeTruthy();
  });

  it.each([
    [{}, lists({ unchanged: [card('A-1')] }), 'This item is already in 1.0.'],
    [
      { target: { kind: 'clear' } as const },
      lists({ unchanged: [card('A-1')] }),
      'This item has no release.',
    ],
    [
      {},
      lists({ unchanged: [card('A-1')], skippedDone: [card('A-2', 'a-1')] }),
      'The other items are done and are skipped.',
    ],
  ])('says that nothing would change, and offers only to close (%#)', (over, given, text) => {
    draw({ ...over, review: given });
    expect(screen.getByText(new RegExp(text.replace('.', '\\.')))).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!);
    expect(onCancel).toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('shows a picked card that is done as the refusal, unless it is told to skip it', () => {
    const given = lists({ added: [card('A-2')], skippedDone: [card('A-1')] });
    const cardIds = ['a-1', 'a-2'];
    const drawn = draw({ cardIds, review: given });
    expect(screen.getByRole('alert').textContent).toContain(
      "A-1 is done, so it can't be added to a release.",
    );
    expect(groups()).toEqual([]);
    expect(screen.queryByRole('button', { name: /Add/ })).toBeNull();
    drawn.rerender(element({ cardIds, review: given, skipDone: true }));
    expect(button('Add 1 item')).toBeTruthy();
    expect(groups()).toContain('1 item is skipped because it is done');
  });

  it('refuses a selection in which every card is done', () => {
    draw({
      cardIds: ['a-1', 'a-2'],
      skipDone: true,
      review: lists({ skippedDone: [card('A-1'), card('A-2')] }),
    });
    expect(screen.getByRole('alert').textContent).toContain('All 2 selected items are done');
  });

  it('says why the review or the save was refused, and offers no second attempt', async () => {
    const next = { id: 'r2', version: '2.0', releaseDate: '2999-03-01', stage: 'planned' as const };
    review.mockResolvedValue({
      ok: false,
      refusal: { kind: 'notOpen', code: 'RELEASE_NOT_OPEN', nextOpenRelease: next },
    });
    const drawn = draw();
    expect((await screen.findByRole('alert')).textContent).toContain(
      '1.0 is no longer open, so it takes no items. The next open release is 2.0, on Mar 1, 2999.',
    );
    const given = lists({ added: [card('A-1')] });
    for (const [refusal, text] of [
      [
        { kind: 'notOpen', code: 'RELEASE_NOT_OPEN', nextOpenRelease: null },
        'No other release is open.',
      ],
      [{ kind: 'gone', code: 'RELEASE_NOT_FOUND' }, 'This release was deleted.'],
      [{ kind: 'refused', code: 'FORBIDDEN' }, 'This change was refused.'],
    ] as const) {
      drawn.rerender(element({ review: given, save: { kind: 'refused', refusal } }));
      expect(screen.getByRole('alert').textContent).toContain(text);
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
      expect(groups()).toEqual([]);
    }
  });

  it('shows the save: nothing else can be pressed, and a failed one sends the same again', async () => {
    const moving = card('A-1');
    const given = lists({ added: [moving], movesToToDo: [moving] });
    const drawn = draw({ review: given });
    fireEvent.click(button('Move 1 to To Do and add'));
    drawn.rerender(element({ review: given, save: { kind: 'saving' } }));
    expect(screen.getByRole('status').textContent).toBe('Saving…');
    for (const name of ['Cancel', 'Saving…']) {
      expect((button(name) as HTMLButtonElement).disabled).toBe(true);
    }
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onCancel).not.toHaveBeenCalled();

    drawn.rerender(element({ review: given, save: { kind: 'failed' } }));
    const failed = await screen.findByText("Couldn't save this change. No item was changed.");
    expect(groups()).toContain('1 item is added');
    fireEvent.click(
      within(failed.closest<HTMLElement>('[role="alert"]')!).getByRole('button', {
        name: 'Try again',
      }),
    );
    expect(onConfirm.mock.calls).toEqual([[['a-1']], [['a-1']]]);
    drawn.rerender(
      element({
        target: { kind: 'create', version: '3.0', releaseDate: '2999-01-01' },
        review: given,
        save: { kind: 'failed' },
      }),
    );
    expect(screen.getByText("Couldn't save the release. Nothing was changed.")).toBeTruthy();
  });

  it('cancels with the button and with Escape, and puts the focus back', async () => {
    const opener = document.createElement('button');
    document.body.append(opener);
    const drawn = draw({
      review: lists({ added: [card('A-1')] }),
      returnFocus: () => opener.focus(),
    });
    fireEvent.click(button('Cancel'));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledTimes(2);
    drawn.unmount();
    await waitFor(() => expect(document.activeElement).toBe(opener));
    opener.remove();
  });
});
