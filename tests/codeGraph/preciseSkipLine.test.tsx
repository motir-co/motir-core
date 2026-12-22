// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl as render } from '../helpers/renderWithIntl';
import type {
  CodePreciseFailureDTO,
  CodePreciseSkipDTO,
  SkippedFoldersViewDTO,
} from '@/lib/dto/codeContext';

// WHICH FOLDERS PRECISE READING SKIPS, on the /code row and in its dialog (MOTIR-13140),
// against design MOTIR-13138 (design/code-context §20,
// `code-context--precise-skip-folders.mock.html`): the line, the failure beneath it, the
// dialog's editor and every state it draws. The server actions and the router are mocked
// at their seams.

const { refresh, loadAction, saveAction, skipAction } = vi.hoisted(() => ({
  refresh: vi.fn(),
  loadAction: vi.fn(),
  saveAction: vi.fn(),
  skipAction: vi.fn(),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('@/app/(authed)/code/_actions', () => ({
  loadSkippedFoldersAction: loadAction,
  saveSkippedFoldersAction: saveAction,
  skipFolderAction: skipAction,
}));

const { PreciseSkipLine } = await import('@/app/(authed)/code/_components/PreciseSkipLine');
const { COMMIT_ROWS_SHOWN } = await import('@/app/(authed)/code/_components/SkippedFoldersDialog');

const REPO = 'moooon/web';
const DEFAULTS = ['fixtures', 'examples', 'vendor'];

const view = (overrides: Partial<SkippedFoldersViewDTO> = {}): SkippedFoldersViewDTO => ({
  defaults: DEFAULTS,
  folders: DEFAULTS,
  changed: false,
  latestCommit: {
    sha: 'abcdef0123456789',
    skipped: [{ root: 'examples/app', folder: 'examples' }],
    read: [{ root: 'packages/web', indexer: 'scip-typescript' }],
  },
  canManage: true,
  ...overrides,
});

const reading = (failure: CodePreciseFailureDTO | null = null): CodePreciseSkipDTO => ({
  state: 'reading',
  projectCount: 3,
  folderCount: 8,
  failure,
});

const FAILURE: CodePreciseFailureDTO = {
  root: 'examples/app',
  indexer: 'scip-typescript',
  reason: 'timeout',
  message: 'ran out of time',
  failedAt: '2026-12-22T10:00:00.000Z',
  skipName: 'app',
};

const line = (v: CodePreciseSkipDTO, canManage = true) =>
  render(<PreciseSkipLine repoRef={REPO} view={v} canManage={canManage} />);

const openDialog = async (name = 'Skipped folders') => {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`${name} for ${REPO}`) }));
  return screen.findByRole('dialog');
};

beforeEach(() => {
  loadAction.mockResolvedValue({ ok: true, view: view() });
  saveAction.mockResolvedValue({ ok: true, folders: [] });
  skipAction.mockResolvedValue({ ok: true, folders: [] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the row line', () => {
  it('counts the projects read and the folders skipped, beside one button', () => {
    line(reading());
    expect(screen.getByText('Precise reading')).toBeTruthy();
    expect(screen.getByText(/3 projects are read precisely/)).toBeTruthy();
    expect(screen.getByText(/8 folders are skipped/)).toBeTruthy();
    expect(screen.getByRole('button', { name: `Skipped folders for ${REPO}` })).toBeTruthy();
  });

  it('says the zero and singular cases in words', () => {
    line({ state: 'reading', projectCount: 0, folderCount: 1, failure: null });
    expect(screen.getByText(/No project is read precisely/)).toBeTruthy();
    expect(screen.getByText(/1 folder is skipped/)).toBeTruthy();
  });

  it('offers a reader who may not change it the reading button, not the editing one', () => {
    line(reading(), false);
    expect(screen.getByRole('button', { name: `View skipped folders for ${REPO}` })).toBeTruthy();
  });

  it('draws one sentence and no button when the read failed (panel 8a)', () => {
    line({ state: 'unavailable' });
    expect(
      screen.getByText('Couldn’t read which folders precise reading skips for this repository.'),
    ).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('draws one sentence and no button when no indexer covers the repository (panel 9)', () => {
    line({ state: 'no_indexer' });
    expect(screen.getByText(/No precise indexer covers this repository’s languages/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('a failed precise run', () => {
  it('names the run, says what skipping does, and skips the failed folder’s NAME', async () => {
    line(reading(FAILURE));
    expect(screen.getByText('Precise reading failed at “examples/app”.')).toBeTruthy();
    expect(screen.getByText('timeout').tagName).toBe('CODE');
    expect(screen.getByText(/leaves every folder with that name to search only/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Skip “app”' }));
    await waitFor(() => expect(skipAction).toHaveBeenCalledWith(REPO, 'app'));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it('keeps the press available and says so beside it when the skip fails (panel 6b)', async () => {
    skipAction.mockResolvedValue({ ok: false, reason: 'unavailable' });
    line(reading(FAILURE));
    fireEvent.click(screen.getByRole('button', { name: 'Skip “app”' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Couldn’t skip “app”: the code graph didn’t answer. Try again.',
    );
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Skip “app”' })).toBeTruthy();
  });

  it('draws no button for a reader who may not change it, and says who can (panel 6c)', () => {
    line(reading(FAILURE), false);
    expect(
      screen.getByText('Someone who manages this project’s repositories can skip it.'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Skip “app”' })).toBeNull();
  });

  it('draws no button for a failure at the top folder, only the sentence', () => {
    line(reading({ ...FAILURE, root: '.', skipName: null }));
    expect(screen.getByText(/so there is no folder to skip/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Skip “/ })).toBeNull();
  });
});

describe('the dialog', () => {
  it('reads the list when it opens, says it is loading, then lists the defaults', async () => {
    line(reading());
    await openDialog();
    const dialog = screen.getByRole('dialog');
    const names = await within(dialog).findByRole('list', { name: 'Folder names' });
    expect(loadAction).toHaveBeenCalledWith(REPO);
    const rows = within(names).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent)).toEqual([
      expect.stringContaining('fixtures'),
      expect.stringContaining('examples'),
      expect.stringContaining('vendor'),
    ]);
    for (const row of rows) {
      expect(within(row).getByText('Default')).toBeTruthy();
      expect(within(row).getByText('Skipped')).toBeTruthy();
    }
    expect(within(dialog).getByRole('button', { name: 'Save changes' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('shows the latest commit: what was skipped and what is read precisely', async () => {
    line(reading());
    const dialog = await openDialog();
    expect(await within(dialog).findByText('In the latest indexed commit, abcdef0')).toBeTruthy();
    expect(within(dialog).getByText('Skipped · 1')).toBeTruthy();
    expect(within(dialog).getByText('Skipped, inside “examples”')).toBeTruthy();
    expect(within(dialog).getByText('Read precisely · 1')).toBeTruthy();
    expect(within(dialog).getByText('Read precisely · scip-typescript')).toBeTruthy();
  });

  it('lists five roots of a group and counts the rest', async () => {
    const many = Array.from({ length: COMMIT_ROWS_SHOWN + 3 }, (_, i) => ({
      root: `packages/p${i}`,
      indexer: 'scip-typescript',
    }));
    loadAction.mockResolvedValue({
      ok: true,
      view: view({ latestCommit: { sha: 'abcdef0123', skipped: [], read: many } }),
    });
    line(reading());
    const dialog = await openDialog();
    expect(await within(dialog).findByText('and 3 more')).toBeTruthy();
    expect(within(dialog).getByText('No folder was skipped in this commit.')).toBeTruthy();
    expect(within(dialog).queryByText('packages/p5')).toBeNull();
  });

  it('says so when a commit reads nothing precisely and when none is indexed yet', async () => {
    loadAction.mockResolvedValue({
      ok: true,
      view: view({ latestCommit: { sha: 'abcdef0123', skipped: [], read: [] } }),
    });
    line(reading());
    let dialog = await openDialog();
    expect(
      await within(dialog).findByText('No project is read precisely in this commit.'),
    ).toBeTruthy();
    cleanup();
    loadAction.mockResolvedValue({ ok: true, view: view({ latestCommit: null }) });
    line(reading());
    dialog = await openDialog();
    expect(await within(dialog).findByText(/No commit has been indexed yet/)).toBeTruthy();
  });

  it('strikes a stopped default, adds a name, and marks both Not saved yet', async () => {
    line(reading());
    const dialog = await openDialog();
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Stop skipping examples' }));
    const input = within(dialog).getByLabelText('Add a folder name');
    fireEvent.change(input, { target: { value: ' e2e-app ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip folder' }));

    const list = within(dialog).getByRole('list', { name: 'Folder names' });
    const examples = within(list).getByText('examples').closest('li') as HTMLElement;
    expect(within(examples).getByText('Not skipped')).toBeTruthy();
    expect(within(examples).getByText('Not saved yet')).toBeTruthy();
    expect(within(examples).getByText('examples').className).toContain('line-through');
    const added = within(list).getByText('e2e-app').closest('li') as HTMLElement;
    expect(within(added).getByText('Added')).toBeTruthy();
    expect(within(added).getByText('Not saved yet')).toBeTruthy();
    expect(within(dialog).getByText(/This is how abcdef0 was read/)).toBeTruthy();
    expect((input as HTMLInputElement).value).toBe('');
  });

  it('puts an edit back: Skip again, and Remove, return to the saved list', async () => {
    line(reading());
    const dialog = await openDialog();
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Stop skipping vendor' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip vendor again' }));
    fireEvent.change(within(dialog).getByLabelText('Add a folder name'), {
      target: { value: 'tmp' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip folder' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove tmp' }));
    expect(within(dialog).queryByText('tmp')).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Save changes' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it.each([
    ['', 'Enter a folder name.'],
    ['libs/vendor', 'Use a folder name, not a path: “vendor”, not “libs/vendor”.'],
    ['..', 'A folder name can’t be “.” or “..”.'],
    ['fixtures', '“fixtures” is already skipped.'],
  ])('refuses the name %j with the input’s own error', async (typed, message) => {
    line(reading());
    const dialog = await openDialog();
    const input = await within(dialog).findByLabelText('Add a folder name');
    // The button is disabled while the field is empty; Enter submits the form.
    fireEvent.change(input, { target: { value: typed || ' ' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    expect(await within(dialog).findByText(message)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Skip folder' })).toHaveProperty(
      'disabled',
      true,
    );
  });

  it('says a stopped default is not a duplicate but has its own row action', async () => {
    line(reading());
    const dialog = await openDialog();
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Stop skipping examples' }));
    const input = within(dialog).getByLabelText('Add a folder name');
    fireEvent.change(input, { target: { value: 'examples' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    expect(
      await within(dialog).findByText(
        '“examples” is a default you stopped skipping. Use Skip again on its row.',
      ),
    ).toBeTruthy();
  });

  it('clears the error as soon as the name is edited', async () => {
    line(reading());
    const dialog = await openDialog();
    const input = await within(dialog).findByLabelText('Add a folder name');
    fireEvent.change(input, { target: { value: 'a/b' } });
    fireEvent.submit(input.closest('form') as HTMLFormElement);
    await within(dialog).findByText(/Use a folder name, not a path/);
    fireEvent.change(input, { target: { value: 'ab' } });
    expect(within(dialog).queryByText(/Use a folder name, not a path/)).toBeNull();
  });
});

describe('saving', () => {
  const edit = async () => {
    line(reading());
    const dialog = await openDialog();
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Stop skipping examples' }));
    const input = within(dialog).getByLabelText('Add a folder name');
    fireEvent.change(input, { target: { value: 'e2e-app' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Skip folder' }));
    return dialog;
  };

  it('sends the WHOLE list in force for that repository, then closes and says it is saved', async () => {
    const dialog = await edit();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    await waitFor(() =>
      expect(saveAction).toHaveBeenCalledWith(REPO, ['fixtures', 'vendor', 'e2e-app']),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(refresh).toHaveBeenCalled();
    expect(
      screen.getByText('Saved. The change takes effect from the next push to the default branch.'),
    ).toBeTruthy();
  });

  it('keeps every edit and Save available when the save is refused with the code graph’s reason', async () => {
    saveAction.mockResolvedValue({ ok: false, reason: 'refused', detail: 'name is reserved' });
    const dialog = await edit();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    expect(await within(dialog).findByRole('alert')).toHaveProperty(
      'textContent',
      'The code graph didn’t accept the list: name is reserved',
    );
    expect(within(dialog).getByText('e2e-app')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Save changes' })).toHaveProperty(
      'disabled',
      false,
    );
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    ['unavailable', 'Couldn’t save the skipped folders. Nothing has changed.'],
    ['not_registered', 'Couldn’t save the skipped folders. Nothing has changed.'],
    [
      'forbidden',
      'You can’t change this list. Someone who manages this project’s repositories can.',
    ],
  ])('says a %s save in one rose callout', async (reason, sentence) => {
    saveAction.mockResolvedValue({ ok: false, reason });
    const dialog = await edit();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    expect(await within(dialog).findByRole('alert')).toHaveProperty('textContent', sentence);
  });

  it('puts a name the server judged invalid on the field', async () => {
    saveAction.mockResolvedValue({ ok: false, reason: 'invalid', name: 'e2e-app', error: 'dots' });
    const dialog = await edit();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    expect(await within(dialog).findByText('A folder name can’t be “.” or “..”.')).toBeTruthy();
  });

  it('cancels without saving', async () => {
    const dialog = await edit();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(saveAction).not.toHaveBeenCalled();
  });
});

describe('a list that could not be read, and a reader who may not change it', () => {
  it('says so with Try again, and reads again when pressed (panel 8b)', async () => {
    loadAction.mockResolvedValueOnce({ ok: false, reason: 'unavailable' });
    line(reading());
    const dialog = await openDialog();
    expect(await within(dialog).findByRole('alert')).toHaveProperty(
      'textContent',
      expect.stringContaining(
        'Couldn’t read this repository’s skipped folders. Nothing has changed.',
      ),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Try again' }));
    expect(await within(dialog).findByRole('list', { name: 'Folder names' })).toBeTruthy();
    expect(loadAction).toHaveBeenCalledTimes(2);
  });

  it('draws the lists, the sky note and only Close — no add form, no row action (panel 7)', async () => {
    loadAction.mockResolvedValue({ ok: true, view: view({ canManage: false }) });
    line(reading(), false);
    const dialog = await openDialog('View skipped folders');
    expect(
      await within(dialog).findByText(
        'Someone who manages this project’s repositories can change this list.',
      ),
    ).toBeTruthy();
    expect(within(dialog).queryByLabelText('Add a folder name')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: /Stop skipping/ })).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Save changes' })).toBeNull();
    const close = within(dialog)
      .getAllByRole('button', { name: 'Close' })
      .find((b) => b.textContent === 'Close') as HTMLElement;
    fireEvent.click(close);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
