// @vitest-environment happy-dom
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import type { ProjectReleaseDto } from '@/lib/dto/releases';
import type { ReleaseResult } from '@/lib/releases/client';
import { BUILTIN_ROLE_PERMISSIONS } from '@/lib/permissions/builtinRoles';
import en from '@/messages/en.json';

// The Releases page (Story MOTIR-7138 · MOTIR-13855), per
// `design/releases/releases.mock.html`. The browser's calls are stubbed at the client,
// whose own answers are tested in `tests/releases/releasesClient.test.ts`.

const { api, ctx } = vi.hoisted(() => ({
  api: { list: vi.fn(), read: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn() },
  ctx: { id: 'project-a', phase: 'live', held: new Set<string>(), permissions: vi.fn() },
}));
vi.mock('@/lib/releases/client', () => ({ releasesClient: api }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  notFound: () => {
    throw new Error('NEXT_HTTP_ERROR_FALLBACK;404');
  },
}));
vi.mock('next-intl/server', () => ({
  getTranslations: async (ns: 'releases' | 'projectAccess') => (key: string) =>
    (en[ns] as unknown as Record<string, string>)[key],
}));
vi.mock('@/lib/pages/projectPageContext', () => ({
  memberPageContext: async () => ({
    project: { id: ctx.id, identifier: ctx.id.toUpperCase(), phase: ctx.phase },
    permissions: ctx.permissions,
  }),
}));

import ReleasesPage, { generateMetadata } from '@/app/(authed)/releases/page';
import { ReleasesPageView } from '@/app/(authed)/releases/_components/ReleasesPageView';

const release = (over: Partial<ProjectReleaseDto> = {}): ProjectReleaseDto => ({
  id: 'r1',
  version: '1.4.0',
  releaseDate: '2027-02-01',
  description: 'Export to PDF\nDark theme',
  stage: 'planned',
  open: over.stage !== 'released',
  ...over,
});
const OUT = release({ id: 'r0', version: '1.3.0', stage: 'released', description: null });
const ok = <T,>(data: T): ReleaseResult<T> => ({ ok: true, data });
const no = (refusal: unknown) => ({ ok: false, refusal });
function held<T>() {
  let settle!: (value: T) => void;
  const promise = new Promise<T>((resolve) => (settle = resolve));
  return { promise, settle: async (value: T) => act(async () => settle(value)) };
}

beforeEach(() => {
  for (const call of Object.values(api)) call.mockReset();
  api.list.mockResolvedValue(ok([release(), OUT]));
  // No cards: the delete question's own suite is `release-delete-question.test.tsx`.
  api.read.mockResolvedValue(ok({ progress: { cards: 0 } }));
  Object.assign(ctx, { id: 'project-a', phase: 'live' });
  ctx.held = new Set(BUILTIN_ROLE_PERMISSIONS.admin);
  ctx.permissions.mockReset().mockImplementation(async () => ctx.held);
});
afterEach(cleanup);

const click = async (el: Element) => {
  await act(async () => {
    fireEvent.click(el);
  });
};
const button = (name: string, root: HTMLElement = document.body) =>
  within(root).getByRole('button', { name }) as HTMLButtonElement;
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const rows = () => screen.findAllByTestId('release-row');
async function page(canChange = true) {
  const view = renderWithIntl(
    <ReleasesPageView
      projectKey="APP"
      projectId="project-a"
      canChange={canChange}
      canEditCards={false}
    />,
  );
  await act(async () => {});
  return view;
}
/** The edit dialog of the planned release, with its opener. */
async function edit() {
  await page();
  const opener = button('Edit');
  await click(opener);
  return { opener, dialog: screen.getByRole('dialog') };
}

describe('the address', () => {
  it('is not found on a developing project, before any permission is read', async () => {
    ctx.phase = 'developing';
    await expect(ReleasesPage()).rejects.toThrow('404');
    expect(ctx.permissions).not.toHaveBeenCalled();
  });

  it('shows the no-access state, and reads no release, without project:browse', async () => {
    ctx.held = new Set();
    renderWithIntl((await ReleasesPage()) as ReactElement);
    expect(screen.getByText(en.projectAccess.noAccessTitle)).toBeTruthy();
    expect(api.list).not.toHaveBeenCalled();
  });

  it.each([
    ['admin', true],
    ['viewer', false],
  ] as const)('a %s reads the releases; the controls are there: %s', async (role, controls) => {
    ctx.held = new Set(BUILTIN_ROLE_PERMISSIONS[role]);
    renderWithIntl((await ReleasesPage()) as ReactElement);
    expect(await rows()).toHaveLength(2);
    expect(api.list).toHaveBeenCalledWith('PROJECT-A');
    expect(screen.queryAllByRole('button').length > 0).toBe(controls);
  });

  it('a change of the active project leaves no release and no dialog of the last one', async () => {
    const view = renderWithIntl((await ReleasesPage()) as ReactElement);
    await rows();
    await click(button('Delete'));
    api.list.mockReturnValue(new Promise(() => {}));
    ctx.id = 'project-b';
    view.rerender((await ReleasesPage()) as ReactElement);
    await act(async () => {});
    expect(screen.queryByText('1.4.0')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('releases-frame')).toBeTruthy();
    expect(api.list).toHaveBeenLastCalledWith('PROJECT-B');
  });

  it('is titled Releases', async () => {
    expect(await generateMetadata()).toEqual({ title: 'Releases' });
  });
});

describe('the list', () => {
  it('shows every release in the order answered, each version a heading', async () => {
    await page();
    const [planned, out] = await rows();
    expect(
      within(screen.getByRole('list'))
        .getAllByRole('heading')
        .map((h) => h.textContent),
    ).toEqual(['1.4.0', '1.3.0']);
    // The version opens its release, one that has gone out too, and nothing else does.
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([
      '/releases/r1',
      '/releases/r0',
    ]);
    // The calendar day itself, in any timezone, and the text as it was typed.
    expect(within(planned!).getByText('Feb 1, 2027')).toBeTruthy();
    const text = within(planned!).getByText(/Export to PDF/);
    expect(text.textContent).toBe('Export to PDF\nDark theme');
    expect(text.className).toContain('whitespace-pre-line');
    expect(within(planned!).queryByText('Released')).toBeNull();
    expect(button('Edit', planned) && button('Delete', planned)).toBeTruthy();

    expect(within(out!).getByText('Released')).toBeTruthy();
    expect(within(out!).getByText('No description yet.')).toBeTruthy();
    expect(within(out!).queryByRole('button')).toBeNull();
  });

  it('a person who cannot change releases gets no control and no room for one', async () => {
    await page(false);
    const [planned] = await rows();
    expect(screen.queryByRole('button')).toBeNull();
    expect(planned!.className).not.toContain('11rem]');
  });

  it('stands the real header over a frame while it reads, then says there is no release', async () => {
    const read = held<ReleaseResult<ProjectReleaseDto[]>>();
    api.list.mockReturnValue(read.promise);
    await page();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Releases');
    expect(screen.getByTestId('releases-frame')).toBeTruthy();
    expect(screen.queryByText('No releases yet')).toBeNull();
    await read.settle(ok([]));
    expect(screen.getByText('No releases yet')).toBeTruthy();
    expect(button('Create a release')).toBeTruthy();
  });

  it('a failed read is neither a list nor an empty project, and reads again', async () => {
    api.list.mockResolvedValueOnce(no({ kind: 'failed' }));
    await page();
    expect(screen.getByText("Couldn't load releases")).toBeTruthy();
    expect(screen.queryByText('No releases yet')).toBeNull();
    await click(button('Try again'));
    expect(await rows()).toHaveLength(2);
  });

  it('a slow answer never lands over a later one', async () => {
    const slow = held<ReleaseResult<ProjectReleaseDto[]>>();
    api.list.mockReturnValueOnce(slow.promise);
    const view = await page();
    view.rerender(<ReleasesPageView projectKey="OTHER" projectId="other" canChange canEditCards />);
    await rows();
    await slow.settle(ok([]));
    expect(await rows()).toHaveLength(2);
  });
});

describe('creating and editing', () => {
  it('creates with what was typed, and closes only once the list is read again', async () => {
    await page();
    await click(button('Create a release'));
    expect(button('Create release').disabled).toBe(true);
    type('Version', '  2.0  ');
    expect(button('Create release').disabled).toBe(true);
    await click(screen.getByLabelText('Release date'));
    await click(document.querySelector('[role="gridcell"] button, button[role="gridcell"]')!);
    type('Description', '  ');
    expect(button('Create release').disabled).toBe(false);

    const save = held<unknown>();
    const again = held<unknown>();
    api.create.mockReturnValue(save.promise);
    api.list.mockReturnValue(again.promise);
    await click(button('Create release'));
    expect(api.create).toHaveBeenCalledExactlyOnceWith('APP', {
      version: '2.0',
      releaseDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      description: null,
    });
    expect(screen.getByRole('status').textContent).toBe('Saving…');
    expect(field('Version').disabled && field('Description').disabled).toBe(true);
    expect(button('Cancel').disabled).toBe(true);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeTruthy();

    await save.settle(ok(release()));
    expect(screen.getByRole('dialog')).toBeTruthy();
    await again.settle(ok([release({ version: '2.0' })]));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('heading', { name: '2.0' })).toBeTruthy();
  });

  it('opens an edit on the stored values, sends only what changed, and returns the focus', async () => {
    const { opener } = await edit();
    expect(screen.getByText('Edit 1.4.0')).toBeTruthy();
    expect(field('Version').value).toBe('1.4.0');
    expect(field('Version').maxLength).toBe(255);
    expect(field('Description').value).toBe('Export to PDF\nDark theme');
    type('Description', 'Export to PDF');
    api.update.mockResolvedValue(ok(release()));
    await click(button('Save'));
    expect(api.update).toHaveBeenCalledExactlyOnceWith('APP', 'r1', {
      description: 'Export to PDF',
    });
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it('sends a new date alone, and a description that was cleared as none', async () => {
    await edit();
    await click(field('Release date'));
    await click(button('February 10, 2027'));
    type('Description', ' ');
    api.update.mockResolvedValue(ok(release()));
    await click(button('Save'));
    expect(api.update.mock.calls[0]![2]).toEqual({ releaseDate: '2027-02-10', description: null });
  });

  it('an edit opens a release without a description on an empty field', async () => {
    api.list.mockResolvedValue(ok([release({ description: null })]));
    await edit();
    expect(field('Description').value).toBe('');
  });

  it('Enter in the version sends nothing while the form is not filled, and the cross closes it', async () => {
    await page();
    await click(button('Create a release'));
    type('Version', '2.0');
    await act(async () => {
      fireEvent.submit(field('Version').closest('form')!);
    });
    expect(api.create).not.toHaveBeenCalled();
    await click(button('Close'));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a field says it is needed only after the person left it empty', async () => {
    await page();
    await click(button('Create a release'));
    expect(screen.queryByText('Give this release a version.')).toBeNull();
    fireEvent.blur(field('Version'));
    expect(screen.getByText('Give this release a version.')).toBeTruthy();
    expect(screen.queryByText('Choose the release date.')).toBeNull();
  });

  it('the release date says it is needed once its calendar was closed without a choice', async () => {
    await page();
    await click(button('Create a release'));
    await click(field('Release date'));
    // Opening it moves the focus into the calendar, which is not leaving it empty.
    expect(screen.queryByText('Choose the release date.')).toBeNull();
    await act(async () => {
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    });
    expect(screen.getByText('Choose the release date.')).toBeTruthy();
  });

  it('the release date says it is needed once the person passed it by', async () => {
    await page();
    await click(button('Create a release'));
    fireEvent.blur(field('Release date'));
    expect(screen.getByText('Choose the release date.')).toBeTruthy();
  });

  it('sends a description exactly as it was typed', async () => {
    await edit();
    type('Description', '\n  Export to PDF\n');
    api.update.mockResolvedValue(ok(release()));
    await click(button('Save'));
    expect(api.update.mock.calls[0]![2]).toEqual({ description: '\n  Export to PDF\n' });
  });

  it('a taken version is named, keeps what was typed, and lets another be tried', async () => {
    const { dialog } = await edit();
    type('Version', '1.3.0');
    type('Description', 'Kept');
    api.update.mockResolvedValue(no({ kind: 'versionTaken', version: '1.3.0' }));
    await click(button('Save'));
    expect(within(dialog).getByRole('alert').textContent).toBe(
      'This project already has a release 1.3.0. Use another version.',
    );
    expect(field('Version').value + field('Description').value).toBe('1.3.0Kept');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(button('Save').disabled).toBe(false);
    type('Version', '1.5.0');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['released', "This release has already gone out, so it can't be changed or deleted."],
    ['refused', "Couldn't save the release. Nothing was changed."],
  ])('a %s edit says so and offers no second attempt', async (kind, text) => {
    await edit();
    api.update.mockResolvedValue(no({ kind }));
    await click(button('Save'));
    expect(screen.getByRole('alert').textContent).toBe(text);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('a failed save offers Try again, which sends what was typed', async () => {
    await edit();
    type('Version', '1.4.1');
    api.update.mockResolvedValueOnce(no({ kind: 'failed' })).mockResolvedValue(ok(release()));
    await click(button('Save'));
    expect(screen.getByRole('alert').textContent).toContain(
      "Couldn't save the release. Nothing was changed.",
    );
    await click(button('Try again'));
    expect(api.update.mock.calls.map((call) => call[2])).toEqual([
      { version: '1.4.1' },
      { version: '1.4.1' },
    ]);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('deleting', () => {
  const ask = async () => {
    await page();
    await click(button('Delete'));
    return screen.getByRole('alertdialog');
  };

  it('asks first, naming the version, and Cancel deletes nothing', async () => {
    const dialog = await ask();
    expect(within(dialog).getByText('Delete 1.4.0?')).toBeTruthy();
    expect(dialog.textContent).toContain("This can't be undone.");
    await click(button('Cancel', dialog));
    expect(api.remove).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('holds its buttons while it runs, then the page takes the focus its control had', async () => {
    const dialog = await ask();
    const removal = held<unknown>();
    api.remove.mockReturnValue(removal.promise);
    api.list.mockResolvedValue(ok([OUT]));
    await click(button('Delete release', dialog));
    expect(button('Cancel', dialog).disabled).toBe(true);
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    await removal.settle(ok(null));
    expect(await rows()).toHaveLength(1);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('releases-page')));
  });

  it.each([
    ['released', "This release has already gone out, so it can't be changed or deleted."],
    ['refused', "Couldn't delete the release. Nothing was changed."],
  ])('a %s delete leaves only Cancel', async (kind, text) => {
    const dialog = await ask();
    api.remove.mockResolvedValue(no({ kind }));
    await click(button('Delete release', dialog));
    expect(within(dialog).getByRole('alert').textContent).toBe(text);
    expect(within(dialog).queryByRole('button', { name: 'Delete release' })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(button('Cancel', dialog).disabled).toBe(false);
  });

  it('a failed delete can be tried again', async () => {
    const dialog = await ask();
    api.remove.mockResolvedValueOnce(no({ kind: 'failed' })).mockResolvedValue(ok(null));
    await click(button('Delete release', dialog));
    await click(button('Try again', dialog));
    expect(api.remove).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});
