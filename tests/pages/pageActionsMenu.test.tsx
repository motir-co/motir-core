// @vitest-environment happy-dom
import { useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { clearToastTimersAfterEach } from '../helpers/toastTimers';
import { ToastProvider } from '@/components/ui/Toast';

// THE PAGE'S OWN ⋯: MOVE TO… AND DELETE… (MOTIR-13838) — design MOTIR-13837. The
// real menu, picker, confirm and hooks; stubbed are `fetch`, which answers as the
// routes do, and the router. Archive… from this menu is `pageArchivedView.test`'s.

const { push, refresh, replace } = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  replace: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, refresh, replace, prefetch: vi.fn() }),
}));

import {
  PageActionsMenu,
  type PageActionsMenuProps,
} from '@/app/(authed)/pages/[pageId]/_components/PageActionsMenu';
import { usePageMenuDelete } from '@/app/(authed)/pages/[pageId]/_components/usePageMenuDelete';
import { usePageMenuMove } from '@/app/(authed)/pages/[pageId]/_components/usePageMenuMove';

type Answer = Response | Error | Promise<Response>;
const answers: Record<string, Answer[]> = {};
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), 'http://localhost');
  const query =
    url.pathname === '/api/pages/tree'
      ? `?${url.searchParams.get('parent')}${url.searchParams.has('cursor') ? '+' : ''}`
      : url.search;
  const key = `${init?.method ?? 'GET'} ${url.pathname}${query}`;
  const next = answers[key]?.shift();
  if (!next) throw new Error(`unanswered fetch: ${key}`);
  if (next instanceof Error) throw next;
  return next;
});
const answer = (key: string, ...rest: Answer[]) => (answers[key] ??= []).push(...rest);
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const calls = (method: string) =>
  fetchMock.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === method);
function deferred() {
  let resolve!: (r: Response) => void;
  const promise = new Promise<Response>((r) => (resolve = r));
  return { promise, resolve };
}

const folder = (id: string, name: string) => ({ kind: 'folder', id, name, hasChildren: true });
const page = (id: string, title: string) => ({ kind: 'page', id, title, hasChildren: false });
const level = (rows: object[], nextCursor: string | null = null) => json({ rows, nextCursor });

const MOVE = 'PATCH /api/pages/p1/placement';
const SET = 'GET /api/pages/p1/archive';
const DELETE = 'DELETE /api/pages/p1?state=live';

/** The page "Runbook" sits in the folder Specs. */
function mount(props: Partial<PageActionsMenuProps> = {}) {
  return renderWithIntl(
    <ToastProvider>
      <PageActionsMenu
        page={{ id: 'p1', title: 'Runbook' }}
        canDelete
        currentParent={{ kind: 'folder', id: 'f1' }}
        placePath={['folder:f1']}
        {...props}
      />
    </ToastProvider>,
  );
}
const trigger = () => screen.getByRole('button', { name: 'Page actions for Runbook' });
async function openMenu() {
  fireEvent.click(trigger());
  return screen.findByRole('menu', { name: 'Page actions for Runbook' });
}
async function press(el: Element) {
  await act(async () => {
    fireEvent.click(el);
  });
}
async function choose(name: string) {
  await press(within(await openMenu()).getByRole('menuitem', { name }));
}
const list = () => screen.getByRole('listbox', { name: 'Folders and pages' });
const option = (name: string) =>
  within(list())
    .getAllByRole('option')
    .find((el) => el.textContent?.startsWith(name))!;

beforeEach(() => {
  for (const key of Object.keys(answers)) delete answers[key];
  vi.stubGlobal('fetch', fetchMock);
});
clearToastTimersAfterEach();
afterEach(() => {
  cleanup();
  fetchMock.mockClear();
  for (const fn of [push, refresh, replace]) fn.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('what the menu holds', () => {
  const shape = (menu: HTMLElement) =>
    [...menu.querySelectorAll('[role="menuitem"], [role="separator"]')].map(
      (el) => el.textContent || '—',
    );

  it('with page:delete: Move to…, Archive…, a rule, Delete…', async () => {
    mount();
    expect(shape(await openMenu())).toEqual(['Move to…', 'Archive…', '—', 'Delete…']);
  });

  it('without it: neither Delete… nor its rule', async () => {
    mount({ canDelete: false });
    expect(shape(await openMenu())).toEqual(['Move to…', 'Archive…']);
  });

  it('a place that could not be read disables Move to…, which would name the wrong one', async () => {
    mount({ currentParent: undefined, placePath: undefined });
    const item = within(await openMenu()).getByRole('menuitem', { name: 'Move to…' });
    expect(item.hasAttribute('disabled')).toBe(true);
  });
});

describe('Move to…', () => {
  const root = () => level([folder('f1', 'Specs'), folder('f2', 'Notes')]);

  async function openPicker() {
    answer('GET /api/pages/tree?root', root());
    answer('GET /api/pages/tree?folder:f1', level([page('p1', 'Runbook'), page('p2', 'Plan')]));
    mount();
    await choose('Move to…');
    await waitFor(() => expect(option('Plan')).toBeTruthy());
  }

  it('opens on the current place: its path unfolded, it active and in view', async () => {
    const scrolled = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    await openPicker();
    expect(list().getAttribute('aria-activedescendant')).toBe(option('Specs').id);
    expect(option('Specs').textContent).toContain('Current location');
    expect(option('Runbook').getAttribute('aria-disabled')).toBe('true');
    expect(scrolled.mock.contexts).toContain(option('Specs'));
  });

  it('reads a long level on until it shows the current place', async () => {
    answer('GET /api/pages/tree?root', level([folder('f2', 'Notes')], 'c1'));
    answer('GET /api/pages/tree?root+', level([folder('f1', 'Specs')]));
    answer('GET /api/pages/tree?folder:f1', level([page('p1', 'Runbook')]));
    mount();
    await choose('Move to…');
    await waitFor(() => expect(option('Specs')).toBeTruthy());
    expect(list().getAttribute('aria-activedescendant')).toBe(option('Specs').id);
  });

  it('moves into a folder: progress on the row, then the toast, one re-read and focus on the ⋯', async () => {
    const later = deferred();
    answer(MOVE, later.promise);
    await openPicker();
    await press(option('Notes'));

    expect(list().getAttribute('aria-busy')).toBe('true');
    expect(option('Notes').textContent).toBe('NotesMoving…');
    expect(option('Plan').getAttribute('aria-disabled')).toBe('true');
    // Nothing else can be picked, and nothing closes the picker, until it answers.
    await press(option('Plan'));
    fireEvent.keyDown(list(), { key: 'Escape' });
    expect(calls('PATCH')).toHaveLength(1);
    expect(list()).toBeTruthy();

    await act(async () => {
      later.resolve(json({ id: 'p1', parent: { kind: 'folder', id: 'f2' } }));
    });
    expect(JSON.parse(String(calls('PATCH')[0]![1]!.body))).toMatchObject({
      parent: { kind: 'folder', id: 'f2' },
    });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(await screen.findByText('Moved “Runbook” to “Notes”')).toBeTruthy();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(trigger()));
  });

  it('moves under another page, and to the project root', async () => {
    answer(MOVE, json({ parent: { kind: 'page', id: 'p2' } }), json({ parent: { kind: 'root' } }));
    await openPicker();
    await press(option('Plan'));
    expect(await screen.findByText('Moved “Runbook” to “Plan”')).toBeTruthy();

    answer('GET /api/pages/tree?root', root());
    answer('GET /api/pages/tree?folder:f1', level([page('p1', 'Runbook')]));
    await choose('Move to…');
    await press(option('Project root'));
    expect(await screen.findByText('Moved “Runbook” to the project root')).toBeTruthy();
  });

  it('a refusal shows in the picker, and the page stays', async () => {
    answer(MOVE, json({ code: 'PAGE_DEPTH_EXCEEDED', limit: 10 }, 422), new TypeError('offline'));
    await openPicker();
    await press(option('Notes'));
    expect(screen.getByRole('alert').textContent).toContain('Pages nest at most 10 levels deep');
    expect(option('Notes').getAttribute('aria-disabled')).toBeNull();
    await press(option('Notes'));
    expect(screen.getByRole('alert').textContent).not.toContain('levels deep');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('a place that is gone is re-read out of the list', async () => {
    answer(MOVE, json({ code: 'FOLDER_NOT_FOUND' }, 404));
    await openPicker();
    answer('GET /api/pages/tree?root', level([folder('f1', 'Specs')]));
    answer('GET /api/pages/tree?folder:f1', level([page('p1', 'Runbook')]));
    await press(option('Notes'));
    await waitFor(() => expect(option('Specs')).toBeTruthy());
    expect(option('Notes')).toBeUndefined();
    expect(screen.getByRole('alert').textContent).toContain('no longer exists');
  });

  it('this page archived meanwhile: the picker closes, says so, and the page re-reads', async () => {
    answer(MOVE, json({ code: 'PAGE_ARCHIVED' }, 409));
    await openPicker();
    await press(option('Notes'));
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(await screen.findByText('“Runbook” is already archived')).toBeTruthy();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('picking the current place, or Esc, closes and writes nothing', async () => {
    await openPicker();
    await press(option('Specs'));
    expect(screen.queryByRole('listbox')).toBeNull();
    answer('GET /api/pages/tree?root', root());
    answer('GET /api/pages/tree?folder:f1', level([]));
    await choose('Move to…');
    await act(async () => {
      fireEvent.keyDown(list(), { key: 'Escape' });
    });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(calls('PATCH')).toHaveLength(0);
    await waitFor(() => expect(document.activeElement).toBe(trigger()));
  });
});

describe('Delete…', () => {
  async function openConfirm(subPageCount = 2, subPageTitles = ['Deploy', 'Rollback']) {
    answer(SET, json({ subPageCount, subPageTitles }));
    mount();
    await choose('Delete…');
    return screen.findByRole('alertdialog');
  }
  const confirm = (dialog: HTMLElement) =>
    press(within(dialog).getByRole('button', { name: /^Delete/ }));

  it('names the page and counts the sub-pages, then deletes, toasts and leaves for /pages', async () => {
    const dialog = await openConfirm();
    expect(dialog.textContent).toContain('Delete “Runbook” permanently?');
    expect(dialog.textContent).toContain('its 2 sub-pages');
    expect(dialog.textContent).toContain('These sub-pages go with it: Deploy, Rollback.');
    expect(dialog.textContent).toContain('To be able to get them back, use Archive… instead.');
    expect(dialog.textContent).not.toContain('already archived');
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(calls('DELETE')).toHaveLength(0);

    answer(DELETE, json({ deletedIds: ['p1', 'a', 'b'] }));
    await confirm(dialog);
    expect(calls('DELETE')).toHaveLength(1);
    expect(replace).toHaveBeenCalledWith('/pages');
    expect(push).not.toHaveBeenCalled();
    expect(await screen.findByText('Deleted “Runbook” and 2 sub-pages')).toBeTruthy();
  });

  it('a page with no sub-pages still confirms', async () => {
    const dialog = await openConfirm(0, []);
    expect(dialog.textContent).toContain('It has no sub-pages.');
    expect(dialog.textContent).not.toContain('goes with it');
    expect(dialog.textContent).toContain('To be able to get it back, use Archive… instead.');
    expect(within(dialog).getByRole('button', { name: 'Delete page' })).toBeTruthy();
  });

  it('cannot be abandoned while it runs; Cancel before that deletes nothing', async () => {
    const dialog = await openConfirm();
    await press(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(calls('DELETE')).toHaveLength(0);
    await waitFor(() => expect(document.activeElement).toBe(trigger()));

    const later = deferred();
    answer(SET, json({ subPageCount: 0, subPageTitles: [] }));
    answer(DELETE, later.promise);
    await choose('Delete…');
    const again = await screen.findByRole('alertdialog');
    const action = within(again).getByRole('button', { name: 'Delete page' });
    await act(async () => {
      fireEvent.click(action);
      fireEvent.click(action);
    });
    expect(calls('DELETE')).toHaveLength(1);
    expect(within(again).getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(
      true,
    );
    fireEvent.keyDown(again, { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    await act(async () => {
      later.resolve(json({ deletedIds: ['p1'] }));
    });
    expect(await screen.findByText('Deleted “Runbook”')).toBeTruthy();
  });

  it('a failure says nothing was deleted, and can be tried again', async () => {
    const dialog = await openConfirm();
    answer(DELETE, json({}, 500));
    await confirm(dialog);
    expect(within(dialog).getByRole('alert').textContent).toBe(
      'Couldn’t delete “Runbook”. Nothing was deleted — try again.',
    );
    expect(replace).not.toHaveBeenCalled();
    answer(DELETE, json({ deletedIds: ['p1', 'a', 'b'] }));
    await confirm(dialog);
    expect(replace).toHaveBeenCalledWith('/pages');
  });

  it.each([
    ['p1', '“Runbook” can’t be deleted, because it holds the version a person approved'],
    ['a', 'One of these pages can’t be deleted, because it holds the version a person approved'],
  ])('an approved version in %s is named, and the action is disabled', async (pageId, sentence) => {
    const dialog = await openConfirm();
    answer(DELETE, json({ code: 'PAGE_HOLDS_FROZEN_VERSION', pageId }, 409));
    await confirm(dialog);
    expect(within(dialog).getByRole('alert').textContent).toContain(sentence);
    const action = within(dialog).getByRole('button', { name: 'Delete 3 pages' });
    expect(action.hasAttribute('disabled')).toBe(true);
  });

  it('archived meanwhile: the confirm closes, says so, and the page re-reads', async () => {
    const dialog = await openConfirm();
    answer(DELETE, json({ code: 'PAGE_ARCHIVED' }, 409));
    await confirm(dialog);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await screen.findByText('“Runbook” is already archived')).toBeTruthy();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
  });

  it('already deleted, on the delete or on the read before it: says so and leaves', async () => {
    const dialog = await openConfirm();
    answer(DELETE, json({ code: 'PAGE_NOT_FOUND' }, 404));
    await confirm(dialog);
    expect(await screen.findByText('“Runbook” was already deleted')).toBeTruthy();
    expect(replace).toHaveBeenCalledTimes(1);
    cleanup();

    answer(SET, json({ code: 'PAGE_NOT_FOUND' }, 404));
    mount();
    await choose('Delete…');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(replace).toHaveBeenCalledTimes(2);
  });

  it('a failed read of the sub-pages opens no confirm; while it runs both entries wait', async () => {
    const later = deferred();
    answer(SET, later.promise);
    mount();
    await choose('Delete…');
    const menu = await openMenu();
    for (const name of ['Archive…', 'Delete…']) {
      expect(within(menu).getByRole('menuitem', { name }).hasAttribute('disabled')).toBe(true);
    }
    await act(async () => {
      later.resolve(json({}, 500));
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(
      await screen.findByText('Couldn’t delete “Runbook”. Nothing was deleted — try again.'),
    ).toBeTruthy();
  });
});

describe('two presses before the first has drawn', () => {
  const runbook = { id: 'p1', title: 'Runbook' };
  let move!: ReturnType<typeof usePageMenuMove>;
  let remove!: ReturnType<typeof usePageMenuDelete>;
  function Probe() {
    const forMove = usePageMenuMove(runbook, null, () => {});
    const forDelete = usePageMenuDelete(runbook);
    useEffect(() => {
      move = forMove;
      remove = forDelete;
    });
    return null;
  }
  const mountProbe = () =>
    renderWithIntl(
      <ToastProvider>
        <Probe />
      </ToastProvider>,
    );

  it('Delete… reads the sub-pages once', async () => {
    answer(SET, json({ subPageCount: 0, subPageTitles: [] }));
    mountProbe();
    await act(async () => {
      await Promise.all([remove.start(), remove.start()]);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(remove.set).toEqual({ subPageCount: 0, subPageTitles: [] });
  });

  it('a second pick takes over: the first answer neither ends the progress nor toasts', async () => {
    const [first, second] = [deferred(), deferred()];
    answer(MOVE, first.promise, second.promise);
    mountProbe();
    let picks: Promise<void>[] = [];
    await act(async () => {
      picks = [
        move.pick({ kind: 'folder', id: 'f1' }, 'Specs'),
        move.pick({ kind: 'folder', id: 'f2' }, 'Notes'),
      ];
    });
    await act(async () => {
      first.resolve(json({}));
      await picks[0];
    });
    expect(move.pending).toBe(true);
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => {
      second.resolve(json({ parent: { kind: 'folder', id: 'f2' } }));
      await picks[1];
    });
    expect(move.pending).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Moved “Runbook” to “Notes”')).toBeTruthy();
  });
});
