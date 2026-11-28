// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithIntl } from '../helpers/renderWithIntl';
import { OrganizationRepositories } from '@/app/(authed)/settings/project/repositories/_components/OrganizationRepositories';
import { UploadCredentialsDialog } from '@/app/(authed)/settings/project/repositories/_components/UploadCredentials';
import {
  mintRefusalOf,
  uploadCredentialsClient,
} from '@/app/(authed)/settings/project/repositories/_components/uploadCredentialsClient';
import type { OrgSectionEntry } from '@/lib/projectRepos/roomSections';
import type { ProjectRepoDto } from '@/lib/dto/projectRepos';
import type {
  MintedScipUploadCredentialDto,
  ScipUploadCredentialDto,
} from '@/lib/dto/scipUploadCredentials';

// THE UPLOAD CREDENTIALS DIALOG of an IMPORTED repository (Story MOTIR-12262 ·
// MOTIR-12340), against `design/repository-set/design-notes.md` §20 — the row
// action, the list's four states, naming and Mint pending, the three refusals and
// Retry, the show-once token panel, revoke with its confirm, and the sequence guard
// that keeps a slow read from erasing a row the reader just minted. A Motir-hosted
// repository has no surface at all (§20.1): it never renders in this section.

const BASE = '/api/projects/ACME/repositories/row-1/scip-upload-credentials';
const REPO = 'acme/billing-service';

const LIVE: ScipUploadCredentialDto = {
  credentialId: 'c2',
  name: 'Local indexing',
  displayPrefix: 'cgk_p91TfAe',
  createdAt: '2026-11-20T12:00:00.000Z',
  revokedAt: null,
};
const REVOKED: ScipUploadCredentialDto = {
  credentialId: 'c1',
  name: 'Old runner',
  displayPrefix: 'cgk_Zk0wB3u',
  createdAt: '2026-11-12T12:00:00.000Z',
  revokedAt: '2026-11-19T12:00:00.000Z',
};
const MINTED: MintedScipUploadCredentialDto = {
  credentialId: 'c3',
  name: 'GitHub Actions',
  displayPrefix: 'cgk_7Qd2xLm',
  createdAt: '2026-11-28T12:00:00.000Z',
  revokedAt: null,
  token: 'cgk_7Qd2xLmW4rT9vYb3nK8sP1cZ6hJ0fGq5aE2uXoMiRl',
  repositoryId: 'cgr_01JDZ8M4Q7K2X9V3B6N5T0WYRA',
  uploadUrl: 'https://codegraph.motir.co',
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

type Handler = (url: string, init?: RequestInit) => Promise<Response> | Response;
let fetchMock: ReturnType<typeof vi.fn>;

function route(handlers: { list?: Handler; mint?: Handler; revoke?: Handler }) {
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (url === BASE && method === 'GET')
      return (handlers.list ?? (() => json(200, { credentials: [] })))(url, init);
    if (url === BASE && method === 'POST') return handlers.mint!(url, init);
    if (url.startsWith(`${BASE}/`) && url.endsWith('/revoke')) return handlers.revoke!(url, init);
    throw new Error(`unexpected fetch ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
}

const calls = (method: string, suffix = '') =>
  fetchMock.mock.calls.filter(
    ([url, init]) => (init?.method ?? 'GET') === method && String(url) === `${BASE}${suffix}`,
  );

/** A promise the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function renderDialog(over: Partial<Parameters<typeof UploadCredentialsDialog>[0]> = {}) {
  const onClose = vi.fn();
  renderWithIntl(
    <UploadCredentialsDialog
      projectKey="ACME"
      rowId="row-1"
      repo={REPO}
      recipeHref="https://motir.co/docs/ci-scip-upload"
      onClose={onClose}
      {...over}
    />,
  );
  return { onClose };
}

const nameField = () => screen.getByLabelText('Credential name') as HTMLInputElement;
const mintButton = () => screen.getByRole('button', { name: /Mint credential|Minting…/ });

async function mintNamed(name: string) {
  fireEvent.change(nameField(), { target: { value: name } });
  fireEvent.click(mintButton());
}

beforeEach(() => {
  route({});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ROW = (over: Partial<ProjectRepoDto> = {}): ProjectRepoDto =>
  ({
    id: 'row-1',
    projectId: 'p1',
    role: 'api',
    label: null,
    name: 'billing-service',
    seedSource: 'organization',
    state: 'connected',
    failureReason: null,
    proposalSignal: null,
    realizedRepo: {
      id: 'gr-1',
      provider: 'github',
      owner: 'acme',
      name: 'billing-service',
      repoRef: REPO,
      defaultBranch: 'main',
      archived: false,
    },
    established: true,
    takeover: null,
    access: null,
    position: 'a0',
    createdAt: '2026-09-06T00:00:00.000Z',
    updatedAt: '2026-09-06T00:00:00.000Z',
    ...over,
  }) as unknown as ProjectRepoDto;

const LINK = (row: ProjectRepoDto): OrgSectionEntry => ({ kind: 'link', id: row.id, row });

describe('the door — `Upload credentials` on an imported row', () => {
  function renderSection(over: Partial<Parameters<typeof OrganizationRepositories>[0]> = {}) {
    renderWithIntl(
      <OrganizationRepositories
        entries={[LINK(ROW())]}
        organizationName="Acme"
        canAdd
        onRemove={vi.fn().mockResolvedValue(undefined)}
        addButton={null}
        projectKey="ACME"
        canManageRepositories
        uploadRecipeHref={null}
        {...over}
      />,
    );
  }

  it('sits before `Remove from this project`, named for its repository', () => {
    renderSection();
    const door = screen.getByRole('button', { name: `Upload credentials for ${REPO}` });
    const remove = screen.getByRole('button', { name: 'Remove from this project' });
    expect(door.textContent).toBe('Upload credentials');
    expect(door.compareDocumentPosition(remove) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('is not drawn for an actor who cannot manage repositories', () => {
    renderSection({ canManageRepositories: false });
    expect(screen.queryByRole('button', { name: /Upload credentials/ })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('is not drawn on a row with no repository yet', () => {
    renderSection({ entries: [LINK(ROW({ realizedRepo: null }))] });
    expect(screen.queryByRole('button', { name: /Upload credentials/ })).toBeNull();
  });

  it('opens the dialog for that row, reads its list, and gives focus back on close', async () => {
    route({ list: () => json(200, { credentials: [LIVE] }) });
    renderSection();
    const door = screen.getByRole('button', { name: `Upload credentials for ${REPO}` });
    fireEvent.click(door);
    expect(await screen.findByText('Local indexing')).toBeTruthy();
    expect(screen.getByRole('dialog').textContent).toContain(`Upload credentials · ${REPO}`);
    expect(calls('GET')).toHaveLength(1);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(door));
  });
});

describe('the list — populated, empty, loading, error', () => {
  it('shows the loading state, then each row: live with Revoke, revoked with its date', async () => {
    const list = deferred<Response>();
    route({ list: () => list.promise });
    renderDialog();
    expect(
      screen.getByText('Reading this repository’s credentials…').closest('[role="status"]'),
    ).toBeTruthy();
    await act(async () => list.resolve(json(200, { credentials: [LIVE, REVOKED] })));
    const rows = await screen.findAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('cgk_p91TfAe…');
    expect(within(rows[0]!).getByRole('button', { name: 'Revoke Local indexing' })).toBeTruthy();
    expect(rows[1]!.textContent).toMatch(/Revoked .*2026/);
    expect(within(rows[1]!).queryByRole('button')).toBeNull();
    expect(rows[1]!.querySelector('.line-through')?.textContent).toBe('Old runner');
  });

  it('says so when there are none', async () => {
    renderDialog();
    expect(
      await screen.findByText(
        'No upload credentials yet. Mint one, and this repository’s CI can start uploading its index.',
      ),
    ).toBeTruthy();
  });

  it('a failed read says nothing changed, and Try again re-reads it', async () => {
    let first = true;
    route({
      list: () => {
        if (first) {
          first = false;
          return json(500, { code: 'boom' });
        }
        return json(200, { credentials: [LIVE] });
      },
    });
    renderDialog();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Motir couldn’t read this repository’s credentials.');
    // The mint form stays usable beside a failed list.
    expect(nameField().disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Local indexing')).toBeTruthy();
    expect(calls('GET')).toHaveLength(2);
  });

  it('a read refused as not registered reads the not-registered sentence', async () => {
    route({
      list: () => json(409, { code: 'codegraph_repository_not_registered', retryable: false }),
    });
    renderDialog();
    expect((await screen.findByRole('alert')).textContent).toContain(
      `${REPO} isn’t registered with Motir’s code graph yet`,
    );
  });
});

describe('naming the credential', () => {
  it('an empty submit asks for a name and disables Mint until one is typed', async () => {
    renderDialog();
    await screen.findByText(/No upload credentials yet/);
    fireEvent.click(mintButton());
    expect(screen.getByText('Give the credential a name.')).toBeTruthy();
    expect((mintButton() as HTMLButtonElement).disabled).toBe(true);
    expect(calls('POST')).toHaveLength(0);
    fireEvent.change(nameField(), { target: { value: 'CI' } });
    expect(screen.queryByText('Give the credential a name.')).toBeNull();
    expect((mintButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it('a name over 200 characters is refused before any call', async () => {
    renderDialog();
    fireEvent.change(nameField(), { target: { value: 'x'.repeat(201) } });
    expect(screen.getByText('Keep the name to 200 characters or fewer.')).toBeTruthy();
    expect((mintButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.submit(nameField().form!);
    expect(calls('POST')).toHaveLength(0);
  });
});

describe('minting, and the show-once token panel', () => {
  it('Mint pending holds the form; then the panel shows the token once, and Done forgets it', async () => {
    const mint = deferred<Response>();
    let reads = 0;
    route({
      list: () => json(200, { credentials: reads++ === 0 ? [LIVE] : [MINTED, LIVE] }),
      mint: () => mint.promise,
    });
    renderDialog();
    await screen.findByText('Local indexing');
    await mintNamed('  GitHub Actions  ');
    expect(mintButton().textContent).toContain('Minting…');
    expect(nameField().disabled).toBe(true);
    // The name is sent trimmed.
    expect(JSON.parse(String(calls('POST')[0]![1]!.body))).toEqual({ name: 'GitHub Actions' });
    // Escape cannot drop a pending mint's token.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await act(async () => mint.resolve(json(201, MINTED)));

    const panel = document.querySelector('[data-element="show-once-token-panel"]')!;
    expect(panel).toBeTruthy();
    expect(screen.getByRole('dialog').textContent).toContain('Copy your upload credential');
    expect(panel.textContent).toContain(MINTED.token);
    expect(panel.textContent).toContain(MINTED.repositoryId);
    expect(panel.textContent).toContain(MINTED.uploadUrl);
    expect(panel.textContent).toContain('Motir writes nothing into acme/billing-service.');
    expect(panel.textContent).toContain('This is the only time Motir shows this token.');
    // Focus lands on the Token field's Copy button.
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy Token' })),
    );
    // No close X, and Escape does not close the shown phase.
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(document.querySelector('[data-element="show-once-token-panel"]')).toBeTruthy();

    const done = screen.getByRole('button', { name: 'Done' }) as HTMLButtonElement;
    expect(done.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(done.disabled).toBe(false);
    fireEvent.click(done);

    // Back on the list: the new credential is the top row, and the token is gone.
    const rows = await screen.findAllByRole('listitem');
    expect(rows[0]!.textContent).toContain('GitHub Actions');
    expect(document.body.textContent).not.toContain(MINTED.token);
    expect(nameField().value).toBe('');
  });

  it('Copy reads Copied, and a refused clipboard says it could not copy', async () => {
    route({ mint: () => json(201, MINTED) });
    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('denied'));
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderDialog();
    await mintNamed('GitHub Actions');
    const copyToken = await screen.findByRole('button', { name: 'Copy Token' });
    fireEvent.click(copyToken);
    await waitFor(() => expect(copyToken.textContent).toContain('Copied'));
    expect(writeText).toHaveBeenCalledWith(MINTED.token);
    const copyHost = screen.getByRole('button', { name: 'Copy Upload host' });
    fireEvent.click(copyHost);
    await waitFor(() => expect(copyHost.textContent).toContain('Couldn’t copy'));
    // Only the latest copy shows its state.
    expect(copyToken.textContent).toContain('Copy');
    expect(copyToken.textContent).not.toContain('Copied');
  });

  it('⚠️ a slow first read cannot erase the row the reader just minted', async () => {
    const firstRead = deferred<Response>();
    let reads = 0;
    route({
      list: () => (reads++ === 0 ? firstRead.promise : json(200, { credentials: [MINTED, LIVE] })),
      mint: () => json(201, MINTED),
    });
    renderDialog();
    await mintNamed('GitHub Actions');
    await screen.findByRole('button', { name: 'Copy Token' });
    // The stale first answer (no new row) lands after the mint, and is dropped.
    await act(async () => firstRead.resolve(json(200, { credentials: [LIVE] })));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    const rows = await screen.findAllByRole('listitem');
    expect(rows.map((r) => r.getAttribute('data-credential-id'))).toEqual(['c3', 'c2']);
  });
});

describe('the Refusal notice', () => {
  const refuse =
    (status: number, code: string, retryable = false) =>
    () =>
      json(status, { code, error: 'x', retryable });

  it.each([
    [
      'not registered',
      refuse(409, 'codegraph_repository_not_registered'),
      `${REPO} isn’t registered with Motir’s code graph yet, so no credential was made.`,
    ],
    [
      'the five-live limit',
      refuse(409, 'upload_credential_limit_reached'),
      `${REPO} already has 5 live credentials, so no new one was made. Revoke one first.`,
    ],
    [
      'any other failure',
      refuse(500, 'internal'),
      'Motir couldn’t make the credential, so nothing was made.',
    ],
  ])('%s reads its own sentence, adds no row, and offers no Retry', async (_, mint, sentence) => {
    route({ list: () => json(200, { credentials: [LIVE] }), mint });
    renderDialog();
    await screen.findByText('Local indexing');
    await mintNamed('CI');
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toBe(sentence);
    expect(notice.getAttribute('data-element')).toBe('refusal-notice');
    expect(within(notice).queryByRole('button')).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    expect(document.querySelector('[data-element="show-once-token-panel"]')).toBeNull();
  });

  it('an unreachable code graph carries Retry, which re-sends the same name', async () => {
    let attempt = 0;
    route({
      mint: () =>
        attempt++ === 0
          ? json(503, { code: 'codegraph_unavailable', error: 'x', retryable: true })
          : json(201, MINTED),
    });
    renderDialog();
    await mintNamed('Buildkite');
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toContain(
      'Motir couldn’t reach the code graph, so nothing was made.',
    );
    fireEvent.change(nameField(), { target: { value: 'something else' } });
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await screen.findByRole('button', { name: 'Copy Token' });
    const sent = calls('POST').map(([, init]) => JSON.parse(String(init!.body)).name);
    expect(sent).toEqual(['Buildkite', 'Buildkite']);
  });

  it('a network failure reads as unreachable, with Retry', async () => {
    route({
      mint: () => {
        throw new TypeError('offline');
      },
    });
    renderDialog();
    await mintNamed('CI');
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toContain('Motir couldn’t reach the code graph');
    expect(within(notice).getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

describe('revoking', () => {
  it('Cancel returns to the list; confirming holds the row Revoking…, then reads Revoked', async () => {
    const revoke = deferred<Response>();
    let reads = 0;
    route({
      list: () =>
        json(200, {
          credentials:
            reads++ === 0 ? [LIVE] : [{ ...LIVE, revokedAt: '2026-11-28T12:00:00.000Z' }],
        }),
      revoke: () => revoke.promise,
    });
    renderDialog();
    await screen.findByText('Local indexing');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke Local indexing' }));
    const confirm = document.querySelector('[data-element="revoke-confirm"]')!;
    expect(screen.getByRole('dialog').textContent).toContain('Revoke Local indexing?');
    expect(confirm.textContent).toContain('The next upload with this credential is refused.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Local indexing')).toBeTruthy();
    expect(calls('POST', '/c2/revoke')).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Revoke Local indexing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke credential' }));
    const pending = await screen.findByRole('button', { name: 'Revoke Local indexing' });
    expect(pending.textContent).toContain('Revoking…');
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    await act(async () => revoke.resolve(json(200, { credentialId: 'c2', revoked: true })));
    await waitFor(() => expect(screen.getByRole('listitem').textContent).toMatch(/Revoked .*2026/));
    expect(screen.queryByRole('button', { name: 'Revoke Local indexing' })).toBeNull();
    expect(calls('POST', '/c2/revoke')).toHaveLength(1);
    await waitFor(() => expect(calls('GET')).toHaveLength(2));
  });

  it('Escape in the confirm goes back to the list, not out of the dialog', async () => {
    route({ list: () => json(200, { credentials: [LIVE] }) });
    const { onClose } = renderDialog();
    await screen.findByText('Local indexing');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke Local indexing' }));
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(await screen.findByText('Local indexing')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('a refused revoke says the credential still works and leaves the row live', async () => {
    route({
      list: () => json(200, { credentials: [LIVE] }),
      revoke: () => json(503, { code: 'codegraph_unavailable', retryable: true }),
    });
    renderDialog();
    await screen.findByText('Local indexing');
    fireEvent.click(screen.getByRole('button', { name: 'Revoke Local indexing' }));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke credential' }));
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Motir couldn’t revoke Local indexing. It still works.',
    );
    expect(screen.getByRole('button', { name: 'Revoke Local indexing' })).toBeTruthy();
  });
});

describe('the Recipe docs link', () => {
  it('links the guide in a new tab', async () => {
    renderDialog();
    const link = (await screen.findByRole('link', {
      name: 'Read the CI recipe',
    })) as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('https://motir.co/docs/ci-scip-upload');
    expect(link.getAttribute('target')).toBe('_blank');
  });

  it('is absent on a build that publishes no docs', async () => {
    renderDialog({ recipeHref: null });
    await screen.findByText(/No upload credentials yet/);
    expect(screen.queryByRole('link', { name: 'Read the CI recipe' })).toBeNull();
  });
});

describe('the client', () => {
  it('maps each refusal code to its sentence', () => {
    expect(mintRefusalOf('codegraph_repository_not_registered', false)).toBe('notRegistered');
    expect(mintRefusalOf('upload_credential_limit_reached', false)).toBe('limit');
    expect(mintRefusalOf('codegraph_unavailable', true)).toBe('unavailable');
    expect(mintRefusalOf(null, true)).toBe('unavailable');
    expect(mintRefusalOf(null, false)).toBeNull();
    expect(mintRefusalOf('scip_upload_credential_managed_by_motir', false)).toBeNull();
  });

  it('keeps a refusal`s code and retryable flag, and refuses a malformed success', async () => {
    route({
      list: () => json(200, { nope: true }),
      mint: () => json(409, { code: 'upload_credential_limit_reached', retryable: false }),
      revoke: () => json(200, { credentialId: 'c2', revoked: false }),
    });
    expect(await uploadCredentialsClient.list('ACME', 'row-1')).toEqual({
      ok: false,
      code: null,
      retryable: false,
    });
    expect(await uploadCredentialsClient.mint('ACME', 'row-1', 'CI')).toEqual({
      ok: false,
      code: 'upload_credential_limit_reached',
      retryable: false,
    });
    expect(await uploadCredentialsClient.revoke('ACME', 'row-1', 'c2')).toEqual({
      ok: true,
      value: { credentialId: 'c2', revoked: false },
    });
    // A body that is not JSON at all is a refusal with no code.
    route({ mint: () => new Response('<html>', { status: 502 }) });
    expect(await uploadCredentialsClient.mint('ACME', 'row-1', 'CI')).toEqual({
      ok: false,
      code: null,
      retryable: false,
    });
    route({ revoke: () => json(200, {}) });
    expect((await uploadCredentialsClient.revoke('ACME', 'row-1', 'c2')).ok).toBe(false);
  });
});
