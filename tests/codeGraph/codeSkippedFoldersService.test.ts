// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WHICH FOLDERS PRECISE READING SKIPS (MOTIR-13140, design §20.5): the service's gate
// and every answer, and the server actions' mapping of them. Every seam is mocked: the
// permission check, the project's repositories and motir-ai's two calls.

const mocks = vi.hoisted(() => ({
  configured: true,
  rows: [] as unknown[],
  held: new Set<string>(),
  assertPermission: vi.fn(),
  read: vi.fn(),
  save: vi.fn(),
  session: vi.fn(),
  active: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/ai/availability', () => ({ isMotirAiConfigured: () => mocks.configured }));
vi.mock('@/lib/ai/motirAiClient', () => ({
  readCodeGraphSkippedFolders: mocks.read,
  saveCodeGraphSkippedFolders: mocks.save,
}));
vi.mock('@/lib/workspaces/context', () => ({
  withWorkspaceContext: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));
vi.mock('@/lib/repositories/projectRepoRepository', () => ({
  projectRepoRepository: { listByProject: async () => mocks.rows },
}));
vi.mock('@/lib/services/projectAccessService', () => ({
  projectAccessService: {
    assertPermission: mocks.assertPermission,
    getPermissions: async () => mocks.held,
  },
}));
vi.mock('@/lib/auth', () => ({ getSession: mocks.session }));
vi.mock('@/lib/projects', () => ({ getActiveProject: mocks.active }));
vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw new Error(`REDIRECT:${path}`);
  },
}));

import {
  MotirAiBadRequestError,
  MotirAiCodeGraphRefusedError,
  MotirAiCodeGraphUnavailableError,
} from '@/lib/ai/errors';
import { SkippedFoldersRepoNotInProjectError } from '@/lib/codeGraph/errors';
import { PermissionDeniedError } from '@/lib/projects/errors';
import { codeSkippedFoldersService } from '@/lib/services/codeSkippedFoldersService';
import {
  loadSkippedFoldersAction,
  saveSkippedFoldersAction,
  skipFolderAction,
} from '@/app/(authed)/code/_actions';

const CTX = { userId: 'u1', workspaceId: 'w1' };
const REPO = 'moooon/web';
const COMMIT = 'f'.repeat(40);

const ANSWER = {
  folders: ['fixtures', 'e2e-app'],
  defaultFolders: ['fixtures', 'examples'],
  changed: true,
  latestCommit: {
    commitSha: COMMIT,
    skipped: [{ indexer: 'scip-typescript', root: 'examples/app', folder: 'examples' }],
    projects: [{ indexer: 'scip-typescript', projectRoot: 'packages/web' }],
  },
};

beforeEach(() => {
  mocks.configured = true;
  mocks.rows = [
    { githubRepo: null },
    { githubRepo: { owner: 'moooon', name: 'web', organizationId: 'org1' } },
  ];
  mocks.held = new Set(['repository:manage']);
  mocks.assertPermission.mockResolvedValue(undefined);
  mocks.read.mockResolvedValue(ANSWER);
  mocks.save.mockResolvedValue({ ...ANSWER, latestCommit: null });
  mocks.session.mockResolvedValue({ user: { id: 'u1' } });
  mocks.active.mockResolvedValue({ projectId: 'p1', ...CTX });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('codeSkippedFoldersService.read', () => {
  it('reads the repository’s list for ITS organisation and shapes the dialog’s view', async () => {
    await expect(codeSkippedFoldersService.read('p1', REPO, CTX)).resolves.toEqual({
      kind: 'ok',
      view: {
        defaults: ['fixtures', 'examples'],
        folders: ['fixtures', 'e2e-app'],
        changed: true,
        latestCommit: {
          sha: COMMIT,
          skipped: [{ root: 'examples/app', folder: 'examples' }],
          read: [{ root: 'packages/web', indexer: 'scip-typescript' }],
        },
        canManage: true,
      },
    });
    expect(mocks.read).toHaveBeenCalledWith(
      expect.objectContaining({ coreOrganizationId: 'org1', repoRef: REPO }),
    );
    expect(mocks.assertPermission).not.toHaveBeenCalled();
  });

  it('is read-only for a reader without repository:manage, and still reads', async () => {
    mocks.held = new Set();
    mocks.read.mockResolvedValue({ ...ANSWER, latestCommit: null });
    await expect(codeSkippedFoldersService.read('p1', REPO, CTX)).resolves.toMatchObject({
      kind: 'ok',
      view: { canManage: false, latestCommit: null },
    });
  });

  it('refuses a repository outside the project’s set before asking motir-ai', async () => {
    await expect(codeSkippedFoldersService.read('p1', 'moooon/other', CTX)).rejects.toBeInstanceOf(
      SkippedFoldersRepoNotInProjectError,
    );
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('is unavailable with no AI layer, and when the code graph cannot be asked', async () => {
    mocks.configured = false;
    await expect(codeSkippedFoldersService.read('p1', REPO, CTX)).resolves.toEqual({
      kind: 'unavailable',
    });
    mocks.configured = true;
    mocks.read.mockRejectedValue(new MotirAiCodeGraphUnavailableError('down'));
    await expect(codeSkippedFoldersService.read('p1', REPO, CTX)).resolves.toEqual({
      kind: 'unavailable',
    });
  });

  it('says not registered when the code graph holds no such repository', async () => {
    mocks.read.mockRejectedValue(
      new MotirAiCodeGraphRefusedError('codegraph_repository_not_registered', 'no', 409),
    );
    await expect(codeSkippedFoldersService.read('p1', REPO, CTX)).resolves.toEqual({
      kind: 'not_registered',
    });
  });

  it('throws what is not the boundary’s own failure', async () => {
    mocks.read.mockRejectedValue(new TypeError('defect'));
    await expect(codeSkippedFoldersService.read('p1', REPO, CTX)).rejects.toThrow('defect');
  });
});

describe('codeSkippedFoldersService.save', () => {
  it('checks repository:manage before it resolves anything or sends anything', async () => {
    mocks.assertPermission.mockRejectedValue(new PermissionDeniedError('p1', 'repository:manage'));
    await expect(
      codeSkippedFoldersService.save('p1', REPO, ['vendor'], CTX),
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(mocks.assertPermission).toHaveBeenCalledWith('p1', CTX, 'repository:manage');
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('replaces the whole list for that repository only', async () => {
    await expect(
      codeSkippedFoldersService.save('p1', REPO, ['fixtures', 'e2e-app'], CTX),
    ).resolves.toEqual({ kind: 'saved', folders: ['fixtures', 'e2e-app'] });
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledWith({
      coreOrganizationId: 'org1',
      repoRef: REPO,
      folders: ['fixtures', 'e2e-app'],
    });
  });

  it('refuses a repository outside the project’s set and sends nothing', async () => {
    await expect(
      codeSkippedFoldersService.save('p1', 'moooon/other', ['vendor'], CTX),
    ).rejects.toBeInstanceOf(SkippedFoldersRepoNotInProjectError);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('judges the list itself and sends nothing when a name breaks a rule', async () => {
    await expect(codeSkippedFoldersService.save('p1', REPO, ['libs/vendor'], CTX)).resolves.toEqual(
      { kind: 'invalid', name: 'libs/vendor', error: 'path' },
    );
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('passes the code graph’s own refusal of a name through, verbatim', async () => {
    mocks.save.mockRejectedValue(new MotirAiBadRequestError('name is reserved', 400));
    await expect(codeSkippedFoldersService.save('p1', REPO, ['con'], CTX)).resolves.toEqual({
      kind: 'refused',
      detail: 'name is reserved',
    });
  });

  it.each([
    ['a 4xx that is not a name’s', new MotirAiBadRequestError('no', 401), 'unavailable'],
    [
      'a not-registered repository',
      new MotirAiCodeGraphRefusedError('codegraph_repository_not_registered', 'no', 409),
      'not_registered',
    ],
    ['an unreachable code graph', new MotirAiCodeGraphUnavailableError('down'), 'unavailable'],
  ])('answers %s as %s', async (_label, error, kind) => {
    mocks.save.mockRejectedValue(error);
    await expect(codeSkippedFoldersService.save('p1', REPO, ['vendor'], CTX)).resolves.toEqual({
      kind,
    });
  });

  it('is unavailable with no AI layer', async () => {
    mocks.configured = false;
    await expect(codeSkippedFoldersService.save('p1', REPO, ['vendor'], CTX)).resolves.toEqual({
      kind: 'unavailable',
    });
  });
});

describe('codeSkippedFoldersService.skip', () => {
  it('adds the name to the list already in force and saves it', async () => {
    await expect(codeSkippedFoldersService.skip('p1', REPO, 'app', CTX)).resolves.toMatchObject({
      kind: 'saved',
    });
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({ folders: ['fixtures', 'e2e-app', 'app'] }),
    );
  });

  it('saves the same list for a name already in force', async () => {
    await codeSkippedFoldersService.skip('p1', REPO, 'fixtures', CTX);
    expect(mocks.save).toHaveBeenCalledWith(
      expect.objectContaining({ folders: ['fixtures', 'e2e-app'] }),
    );
  });

  it('is refused without repository:manage, before anything is read', async () => {
    mocks.assertPermission.mockRejectedValue(new PermissionDeniedError('p1', 'repository:manage'));
    await expect(codeSkippedFoldersService.skip('p1', REPO, 'app', CTX)).rejects.toBeInstanceOf(
      PermissionDeniedError,
    );
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('answers a failed read as the outcome and saves nothing', async () => {
    mocks.read.mockRejectedValue(new MotirAiCodeGraphUnavailableError('down'));
    await expect(codeSkippedFoldersService.skip('p1', REPO, 'app', CTX)).resolves.toEqual({
      kind: 'unavailable',
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('is unavailable with no AI layer', async () => {
    mocks.configured = false;
    await expect(codeSkippedFoldersService.skip('p1', REPO, 'app', CTX)).resolves.toEqual({
      kind: 'unavailable',
    });
  });
});

describe('the server actions', () => {
  it('load: answers the view, an outcome, or not registered for a repository outside the set', async () => {
    await expect(loadSkippedFoldersAction(REPO)).resolves.toMatchObject({
      ok: true,
      view: { canManage: true },
    });
    mocks.read.mockRejectedValue(new MotirAiCodeGraphUnavailableError('down'));
    await expect(loadSkippedFoldersAction(REPO)).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });
    await expect(loadSkippedFoldersAction('moooon/other')).resolves.toEqual({
      ok: false,
      reason: 'not_registered',
    });
  });

  it('save: refuses a reader without repository:manage ON THE SERVER, and sends nothing', async () => {
    mocks.assertPermission.mockRejectedValue(new PermissionDeniedError('p1', 'repository:manage'));
    await expect(saveSkippedFoldersAction(REPO, ['vendor'])).resolves.toEqual({
      ok: false,
      reason: 'forbidden',
    });
    await expect(skipFolderAction(REPO, 'app')).resolves.toEqual({
      ok: false,
      reason: 'forbidden',
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('save: answers the saved list', async () => {
    await expect(saveSkippedFoldersAction(REPO, ['fixtures', 'e2e-app'])).resolves.toEqual({
      ok: true,
      folders: ['fixtures', 'e2e-app'],
    });
  });

  it('save: answers a refused save with the code graph’s reason, and a failed one as unavailable', async () => {
    mocks.save.mockRejectedValue(new MotirAiBadRequestError('name is reserved', 400));
    await expect(saveSkippedFoldersAction(REPO, ['con'])).resolves.toEqual({
      ok: false,
      reason: 'refused',
      detail: 'name is reserved',
      kind: 'refused',
    });
    mocks.save.mockRejectedValue(new MotirAiCodeGraphUnavailableError('down'));
    await expect(saveSkippedFoldersAction(REPO, ['vendor'])).resolves.toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('save: answers a name that breaks a rule, and a malformed argument, as invalid', async () => {
    await expect(saveSkippedFoldersAction(REPO, ['a/b'])).resolves.toMatchObject({
      ok: false,
      reason: 'invalid',
      name: 'a/b',
      error: 'path',
    });
    await expect(
      saveSkippedFoldersAction(REPO, 'vendor' as unknown as string[]),
    ).resolves.toMatchObject({ ok: false, reason: 'invalid' });
    await expect(skipFolderAction(REPO, 7 as unknown as string)).resolves.toMatchObject({
      ok: false,
      reason: 'invalid',
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('save: a repository outside the project’s set is not the code graph’s', async () => {
    await expect(saveSkippedFoldersAction('moooon/other', ['vendor'])).resolves.toEqual({
      ok: false,
      reason: 'not_registered',
    });
  });

  it('skip: saves one more name', async () => {
    await expect(skipFolderAction(REPO, 'app')).resolves.toMatchObject({ ok: true });
  });

  it('sends a signed-out caller to sign-in, and one with no project to the landing', async () => {
    mocks.session.mockResolvedValue(null);
    await expect(loadSkippedFoldersAction(REPO)).rejects.toThrow('REDIRECT:/sign-in');
    mocks.session.mockResolvedValue({ user: { id: 'u1' } });
    mocks.active.mockResolvedValue(null);
    await expect(loadSkippedFoldersAction(REPO)).rejects.toThrow(/REDIRECT:/);
  });
});
