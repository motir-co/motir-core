// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import type { WorkItemMentionCandidateDto } from '@/lib/dto/workItems';
import type {
  ProjectReleaseDto,
  ReleaseCardsReviewDto,
  ReleaseReviewCardDto,
} from '@/lib/dto/releases';

// The part of the create form that brings existing cards into the release (Story
// MOTIR-7139 · MOTIR-13916), per `design/releases/releases--add-cards.mock.html` panels
// 4, 5 and 14. The requests are stubbed where they leave the browser, so the form is read
// together with what its clients make of an answer.

import { ReleasesPageView } from '@/app/(authed)/releases/_components/ReleasesPageView';

const TODAY = new Date('2027-06-10T12:00:00Z');
const release = (over: Partial<ProjectReleaseDto> = {}): ProjectReleaseDto => ({
  id: 'r1',
  version: '1.4.0',
  releaseDate: '2027-07-01',
  description: null,
  stage: 'planned',
  open: true,
  ...over,
});
const LATE = release({ id: 'r0', version: '1.3.0', releaseDate: '2027-01-01' });
const found = (
  key: string,
  title: string,
  over: Partial<WorkItemMentionCandidateDto> = {},
): WorkItemMentionCandidateDto => ({
  id: key.toLowerCase(),
  identifier: key,
  title,
  kind: 'task',
  status: 'todo',
  statusCategory: 'todo',
  type: null,
  assignee: null,
  ...over,
});
const FOUND = [
  found('APP-1', 'Export page', { kind: 'story' }),
  found('APP-2', 'Export file', { status: 'shipped', statusCategory: 'done' }),
  found('APP-3', 'Export bug', { kind: 'bug' }),
];
const card = (key: string, over: Partial<ReleaseReviewCardDto> = {}): ReleaseReviewCardDto => ({
  id: key.toLowerCase(),
  key,
  title: `Title of ${key}`,
  kind: 'task',
  status: 'todo',
  pickedParentId: null,
  ...over,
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
const WARNS = lists({ added: [card('APP-1')], movesToToDo: [card('APP-1')] });

type Answer = { status: number; body: unknown };
const answer = {
  list: vi.fn<() => Answer>(),
  create: vi.fn<(body: Record<string, unknown>) => Answer | Promise<Answer>>(),
  review: vi.fn<(body: Record<string, unknown>) => Answer>(),
  search: vi.fn<(url: URL) => Answer>(),
};
const refused = (code: string, more: object = {}, status = 409): Answer => ({
  status,
  body: { code, error: 'x', ...more },
});

beforeEach(() => {
  vi.useFakeTimers({ now: TODAY, toFake: ['Date'] });
  for (const mock of Object.values(answer)) mock.mockReset();
  answer.list.mockReturnValue({ status: 200, body: { releases: [LATE, release()] } });
  answer.create.mockReturnValue({ status: 201, body: release({ id: 'r9', version: '2.0' }) });
  answer.review.mockReturnValue({ status: 200, body: lists({ added: [card('APP-1')] }) });
  answer.search.mockReturnValue({ status: 200, body: FOUND });
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    const url = new URL(path, 'http://localhost');
    const sent = init?.body ? JSON.parse(String(init.body)) : {};
    const { status, body } = url.pathname.endsWith('/mention-search')
      ? answer.search(url)
      : url.pathname.endsWith('/review')
        ? answer.review(sent)
        : init?.method === 'POST'
          ? await answer.create(sent)
          : answer.list();
    return new Response(JSON.stringify(body), { status });
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const button = (name: string | RegExp, root: HTMLElement = document.body) =>
  within(root).getByRole('button', { name }) as HTMLButtonElement;
const form = () => screen.getByTestId('release-form');
const part = () => screen.getByRole('group', { name: 'Items in this release' });
const submit = () => form().querySelector<HTMLButtonElement>('button[type="submit"]')!;
const press = async (el: Element) => {
  await act(async () => {
    fireEvent.click(el);
  });
};

async function open({ day = 'June 20, 2027', canEditCards = true } = {}) {
  renderWithIntl(
    <ReleasesPageView projectKey="APP" projectId="p1" canChange canEditCards={canEditCards} />,
  );
  await screen.findAllByTestId('release-row');
  await press(button('Create a release'));
  fireEvent.change(screen.getByLabelText('Version'), { target: { value: '2.0' } });
  await chooseDay(day);
}
async function chooseDay(day: string) {
  await press(screen.getByLabelText('Release date'));
  await press(button(day));
}
const box = () => part().querySelector<HTMLButtonElement>('button[aria-haspopup="listbox"]')!;
async function look(query: string) {
  if (box().getAttribute('aria-expanded') !== 'true') await press(box());
  fireEvent.change(screen.getByPlaceholderText('Find an item by key or title'), {
    target: { value: query },
  });
}
async function choose(...keys: string[]) {
  for (const key of keys) {
    await look('export');
    await press(await screen.findByRole('option', { name: new RegExp(key) }));
  }
}
const chosen = () =>
  within(part())
    .queryAllByRole('button', { name: /^Take/ })
    .map((el) => el.getAttribute('aria-label'));
const dialog = () => screen.findByRole('dialog', { name: 'Create 2.0 with these items' });

describe('finding and choosing items', () => {
  it('searches this project, and tells start, searching, no match and a failure apart', async () => {
    await open();
    await press(box());
    expect(screen.getByText('Type a key, or words from a title.')).toBeTruthy();
    await look('export');
    expect(screen.getByText('Searching…')).toBeTruthy();
    expect(await screen.findAllByRole('option')).toHaveLength(3);
    const asked = answer.search.mock.calls[0]![0].searchParams;
    expect([asked.get('q'), asked.get('projectId')]).toEqual(['export', 'p1']);

    answer.search.mockReturnValue({ status: 200, body: [] });
    await look('nothing');
    expect(await screen.findByText('No item matches “nothing”.')).toBeTruthy();

    answer.search.mockReturnValueOnce({ status: 500, body: {} });
    await look('broken');
    const alert = await screen.findByText("Couldn't search the items.");
    answer.search.mockReturnValue({ status: 200, body: FOUND });
    await press(button('Try again', alert));
    expect(await screen.findAllByRole('option')).toHaveLength(3);
  });

  it('takes an item once, never a done one, and lets each one be taken out', async () => {
    await open();
    await look('export');
    const done = await screen.findByRole('option', { name: /APP-2/ });
    expect(done.textContent).toContain("Done, so it can't be added");
    expect(done.getAttribute('aria-disabled')).toBe('true');
    await press(done);
    expect(chosen()).toEqual([]);
    await choose('APP-1', 'APP-3');
    expect(chosen()).toEqual(['Take APP-1 out', 'Take APP-3 out']);
    expect(within(part()).getByText('2 items chosen')).toBeTruthy();
    await look('export');
    const again = await screen.findByRole('option', { name: /APP-1/ });
    expect(again.textContent).toContain('Chosen');
    expect(again.getAttribute('aria-disabled')).toBe('true');
    await press(button('Take APP-1 out'));
    expect(chosen()).toEqual(['Take APP-3 out']);
  });

  it('is not there for a person who may not edit items, nor in the edit form', async () => {
    await open({ canEditCards: false });
    expect(screen.queryByRole('group', { name: 'Items in this release' })).toBeNull();
    await press(button('Cancel'));
    await press(screen.getAllByRole('button', { name: 'Edit' })[0]!);
    expect(screen.queryByRole('group', { name: 'Items in this release' })).toBeNull();
  });
});

describe('a past date', () => {
  const past =
    'A release with a past date takes no items. The next open release is 1.4.0, on Jul 1, 2027.';

  it('says so before anything is chosen, and still creates an empty release', async () => {
    await open({ day: 'June 9, 2027' });
    expect(within(part()).getByRole('alert').textContent).toBe(past);
    expect(box().disabled).toBe(true);
    await press(submit());
    expect(answer.review).not.toHaveBeenCalled();
    expect(answer.create.mock.calls[0]![0]).toEqual({
      version: '2.0',
      releaseDate: '2027-06-09',
      description: null,
    });
  });

  it('keeps what was chosen, and holds the create until the day or the items change', async () => {
    await open({ day: 'June 10, 2027' });
    await choose('APP-1');
    expect(submit().disabled).toBe(false);
    await chooseDay('June 9, 2027');
    expect(within(part()).getByRole('alert').textContent).toBe(
      `${past} To save, choose a later date or take the items out.`,
    );
    expect(chosen()).toEqual(['Take APP-1 out']);
    expect(submit().disabled).toBe(true);
    await press(button('Take APP-1 out'));
    expect(submit().disabled).toBe(false);
  });

  it('says that no other release is open, and only what it knows while the list is not read', async () => {
    answer.list.mockReturnValue({ status: 200, body: { releases: [LATE] } });
    await open({ day: 'June 9, 2027' });
    expect(within(part()).getByRole('alert').textContent).toBe(
      'A release with a past date takes no items, and no other release is open.',
    );
    cleanup();
    answer.list.mockReturnValue({ status: 500, body: {} });
    renderWithIntl(<ReleasesPageView projectKey="APP" projectId="p1" canChange canEditCards />);
    await screen.findByTestId('releases-load-error');
    await press(button('Create a release'));
    await chooseDay('June 9, 2027');
    expect(within(part()).getByRole('alert').textContent).toBe(
      'A release with a past date takes no items.',
    );
  });
});

describe('the create button', () => {
  it('opens the review for the typed day, and saves both once it is confirmed', async () => {
    answer.review.mockReturnValue({ status: 200, body: WARNS });
    let saved!: (value: Answer) => void;
    answer.create.mockReturnValue(new Promise((resolve) => (saved = resolve)));
    await open();
    await choose('APP-1');
    await press(submit());
    const review = await dialog();
    expect(answer.review).toHaveBeenCalledExactlyOnceWith({
      cardIds: ['app-1'],
      releaseDate: '2027-06-20',
    });
    expect(answer.create).not.toHaveBeenCalled();
    const confirm = await within(review).findByRole('button', {
      name: 'Move 1 to To Do and create',
    });
    await press(confirm);
    await press(confirm);
    expect(answer.create).toHaveBeenCalledExactlyOnceWith({
      version: '2.0',
      releaseDate: '2027-06-20',
      description: null,
      cardIds: ['app-1'],
      confirmedCardIds: ['app-1'],
    });
    expect(button(/Saving/, review).disabled).toBe(true);
    answer.list.mockReturnValue({
      status: 200,
      body: { releases: [release({ id: 'r9', version: '2.0' })] },
    });
    await act(async () => saved({ status: 201, body: release({ id: 'r9', version: '2.0' }) }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('heading', { name: '2.0' })).toBeTruthy();
  });

  it('a cancelled review leaves the form as it was, with the focus on the button', async () => {
    await open();
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Kept' } });
    await choose('APP-1', 'APP-3');
    await press(submit());
    await press(button('Cancel', await dialog()));
    await waitFor(() => expect(document.activeElement).toBe(submit()));
    expect(chosen()).toHaveLength(2);
    expect((screen.getByLabelText('Version') as HTMLInputElement).value).toBe('2.0');
    expect((screen.getByLabelText('Description') as HTMLInputElement).value).toBe('Kept');
    expect(answer.create).not.toHaveBeenCalled();
  });

  it('warns again with the item that moves too, and then sends both', async () => {
    const more = lists({
      added: [card('APP-1'), card('APP-3')],
      movesToToDo: [card('APP-1'), card('APP-3')],
    });
    answer.review.mockReturnValue({ status: 200, body: WARNS });
    answer.create.mockReturnValueOnce(refused('RELEASE_MOVE_UNCONFIRMED', { review: more }));
    await open();
    await choose('APP-1', 'APP-3');
    await press(submit());
    await press(await screen.findByRole('button', { name: 'Move 1 to To Do and create' }));
    expect(await screen.findByText(/Another item would now go back to To Do too/)).toBeTruthy();
    await press(button('Move 2 to To Do and create'));
    expect(answer.create.mock.calls.map(([sent]) => sent.confirmedCardIds)).toEqual([
      ['app-1'],
      ['app-1', 'app-3'],
    ]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('a failed save stays in the review, and Try again sends the same', async () => {
    answer.review.mockReturnValue({ status: 200, body: WARNS });
    answer.create.mockReturnValueOnce({ status: 500, body: {} });
    await open();
    await choose('APP-1');
    await press(submit());
    await press(await screen.findByRole('button', { name: 'Move 1 to To Do and create' }));
    const again = await screen.findByRole('button', { name: 'Try again' });
    expect(screen.getByText(/Couldn't save the release. Nothing was changed./)).toBeTruthy();
    await press(again);
    expect(answer.review).toHaveBeenCalledTimes(1);
    expect(answer.create.mock.calls[1]).toEqual(answer.create.mock.calls[0]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('a refusal, which the form says itself', () => {
  const DONE = { cards: [{ id: 'app-1', key: 'APP-1', title: 'Export page' }] };

  it.each([
    [
      'done at the save',
      () => answer.create.mockReturnValueOnce(refused('RELEASE_CARD_DONE', DONE)),
      "This item is done, so it can't be added. Take it out to create the release.",
    ],
    [
      'done at the review',
      () =>
        answer.review.mockReturnValueOnce({
          status: 200,
          body: lists({ skippedDone: [card('APP-1')] }),
        }),
      "This item is done, so it can't be added. Take it out to create the release.",
    ],
    [
      'gone at the save',
      () =>
        answer.create.mockReturnValueOnce(refused('WORK_ITEM_NOT_FOUND', { cardId: 'app-1' }, 404)),
      'This item no longer exists. Take it out to create the release.',
    ],
    [
      'gone at the review',
      () =>
        answer.review.mockReturnValueOnce(refused('WORK_ITEM_NOT_FOUND', { cardId: 'app-1' }, 404)),
      'This item no longer exists. Take it out to create the release.',
    ],
  ])('marks the item that is %s, and saves without it', async (_, given, text) => {
    await open();
    await choose('APP-1', 'APP-3');
    given();
    await press(submit());
    await act(async () => {});
    const confirm = screen.queryByRole('button', { name: /^Create release$/ });
    const review = screen.queryByRole('dialog', { name: /with these items/ });
    if (review && confirm)
      await press(within(review).getByRole('button', { name: 'Create release' }));
    const alert = await within(part()).findByRole('alert');
    expect(alert.textContent).toBe(text);
    expect(alert.closest('li')!.textContent).toContain('APP-1');
    expect(screen.queryByRole('dialog', { name: /with these items/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(chosen()).toHaveLength(2);

    await press(button('Take APP-1 out'));
    expect(within(part()).queryByRole('alert')).toBeNull();
    await press(submit());
    await press(await within(await dialog()).findByRole('button', { name: 'Create release' }));
    expect(answer.create.mock.lastCall![0].cardIds).toEqual(['app-3']);
  });

  it('says that the day is over by now, until another day is chosen', async () => {
    answer.create.mockReturnValueOnce(
      refused('RELEASE_NOT_OPEN', { nextOpenRelease: release({ version: '1.5.0' }) }),
    );
    await open();
    await choose('APP-1');
    await press(submit());
    await press(await within(await dialog()).findByRole('button', { name: 'Create release' }));
    expect((await within(part()).findByRole('alert')).textContent).toContain(
      'The next open release is 1.5.0',
    );
    expect(submit().disabled).toBe(true);
    await chooseDay('June 21, 2027');
    expect(within(part()).queryByRole('alert')).toBeNull();
    expect(submit().disabled).toBe(false);
  });

  it.each([
    [
      refused('RELEASE_VERSION_TAKEN', { version: '2.0' }),
      'This project already has a release 2.0. Use another version.',
    ],
    [refused('PERMISSION_DENIED', {}, 403), "Couldn't save the release. Nothing was changed."],
  ])('keeps what was chosen beside today’s message', async (given, text) => {
    answer.create.mockReturnValueOnce(given);
    await open();
    await choose('APP-1');
    await press(submit());
    await press(await within(await dialog()).findByRole('button', { name: 'Create release' }));
    await waitFor(() => expect(within(form()).getByRole('alert').textContent).toBe(text));
    expect(chosen()).toEqual(['Take APP-1 out']);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});
