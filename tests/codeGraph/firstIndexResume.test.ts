// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// RESUME A FAILED FIRST INDEX (MOTIR-12758, design §19.4–19.5): the service's gate
// and every answer, and the server action's mapping of them. Every seam is mocked:
// the permission check, the project's repositories, the organisation's grant, the
// index target, motir-ai's two calls, the source door and the enqueue.

const mocks = vi.hoisted(() => ({
  configured: true,
  rows: [] as unknown[],
  assertPermission: vi.fn(),
  grant: vi.fn(),
  target: vi.fn(),
  status: vi.fn(),
  resume: vi.fn(),
  mint: vi.fn(),
  enqueue: vi.fn(),
  session: vi.fn(),
  active: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/ai/availability', () => ({ isMotirAiConfigured: () => mocks.configured }));
vi.mock('@/lib/ai/motirAiClient', () => ({
  readCodeGraphIndexStatus: mocks.status,
  resumeCodeGraphFirstIndex: mocks.resume,
}));
vi.mock('@/lib/workspaces/context', () => ({
  withWorkspaceContext: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));
vi.mock('@/lib/repositories/projectRepoRepository', () => ({
  projectRepoRepository: { listByProject: async () => mocks.rows },
}));
vi.mock('@/lib/services/projectAccessService', () => ({
  projectAccessService: { assertPermission: mocks.assertPermission },
}));
vi.mock('@/lib/services/githubInstallationService', () => ({
  githubInstallationService: { resolveOrganizationIndexTarget: mocks.grant },
}));
vi.mock('@/lib/services/codeGraphIndexService', () => ({
  codeGraphIndexService: { resolveIndexTarget: mocks.target },
}));
vi.mock('@/lib/codeGraph/sourceDoor', () => ({ codeGraphHandoffSourceUrl: mocks.mint }));
vi.mock('@/lib/github/indexEnqueue', () => ({ enqueueCodeGraphIndex: mocks.enqueue }));
vi.mock('@/lib/auth', () => ({ getSession: mocks.session }));
vi.mock('@/lib/projects', () => ({ getActiveProject: mocks.active }));
vi.mock('next/navigation', () => ({
  redirect: (path: string) => {
    throw new Error(`REDIRECT:${path}`);
  },
}));

import {
  MotirAiCodeGraphUnavailableError,
  MotirAiFirstIndexResumeRefusedError,
  MotirAiJobNotFoundError,
  MotirAiUnavailableError,
} from '@/lib/ai/errors';
import { CodeGraphResumeRepoNotInProjectError } from '@/lib/codeGraph/errors';
import { PermissionDeniedError } from '@/lib/projects/errors';
import { codeGraphFirstIndexResumeService } from '@/lib/services/codeGraphFirstIndexResumeService';
import { resumeFirstIndexAction } from '@/app/(authed)/code/_actions';

const CTX = { userId: 'u1', workspaceId: 'w1' };
const REPO = 'moooon/web';
const COMMIT = 'f'.repeat(40);
const SOURCE = 'https://codeload.example.test/x.tar.gz?token=secret';

const failedStatus = (state: string) => ({ firstIndex: { state, commit: COMMIT } });

beforeEach(() => {
  mocks.configured = true;
  mocks.rows = [
    { githubRepo: null },
    { githubRepo: { owner: 'moooon', name: 'web', organizationId: 'org1' } },
  ];
  mocks.assertPermission.mockResolvedValue(undefined);
  mocks.grant.mockResolvedValue({
    installationRef: 'inst1',
    repoOwner: 'moooon',
    repoName: 'web',
    defaultBranch: 'main',
  });
  mocks.target.mockResolvedValue({ indexed: true, providerId: 'github' });
  mocks.status.mockResolvedValue(failedStatus('failed'));
  mocks.mint.mockResolvedValue(SOURCE);
  mocks.resume.mockResolvedValue({ resumedFrom: 'parse', firstIndex: {} });
  mocks.enqueue.mockResolvedValue(undefined);
  mocks.session.mockResolvedValue({ user: { id: 'u1' } });
  mocks.active.mockResolvedValue({ projectId: 'p1', ...CTX });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const resume = () => codeGraphFirstIndexResumeService.resume('p1', REPO, CTX);

describe('codeGraphFirstIndexResumeService.resume', () => {
  it('checks repository:manage before it reads anything', async () => {
    mocks.assertPermission.mockRejectedValue(new PermissionDeniedError('p1', 'repository:manage'));
    await expect(resume()).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(mocks.assertPermission).toHaveBeenCalledWith('p1', CTX, 'repository:manage');
    expect(mocks.status).not.toHaveBeenCalled();
    expect(mocks.resume).not.toHaveBeenCalled();
  });

  it('resumes at the SERVICE’s failed commit, then starts the watch', async () => {
    await expect(resume()).resolves.toBe('resumed');
    expect(mocks.mint).toHaveBeenCalledWith({
      provider: 'github',
      installationId: 'inst1',
      owner: 'moooon',
      name: 'web',
      commit: COMMIT,
    });
    expect(mocks.resume).toHaveBeenCalledWith({
      coreOrganizationId: 'org1',
      repoRef: REPO,
      sourceUrl: SOURCE,
    });
    expect(mocks.enqueue).toHaveBeenCalledWith({
      installationId: 'inst1',
      workspaceId: 'w1',
      repoOwner: 'moooon',
      repoName: 'web',
      defaultBranch: 'main',
      resume: { commitSha: COMMIT, resumedAt: expect.any(String) },
    });
  });

  it('a watch that cannot be enqueued does not undo the resume', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.enqueue.mockRejectedValue(new Error('queue down'));
    await expect(resume()).resolves.toBe('resumed');
  });

  it('is unavailable with no AI layer', async () => {
    mocks.configured = false;
    await expect(resume()).resolves.toBe('unavailable');
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it('refuses a repository outside the project', async () => {
    mocks.rows = [];
    await expect(resume()).rejects.toBeInstanceOf(CodeGraphResumeRepoNotInProjectError);
  });

  it('has nothing to resume when the grant no longer covers the repository', async () => {
    mocks.grant.mockResolvedValue(null);
    await expect(resume()).resolves.toBe('nothing_to_resume');
  });

  it('has nothing to resume when the repository is not indexed', async () => {
    mocks.target.mockResolvedValue({ indexed: false, reason: 'no_projects' });
    await expect(resume()).resolves.toBe('nothing_to_resume');
  });

  it.each([
    ['running', 'already_running'],
    ['complete', 'nothing_to_resume'],
  ])('a %s first index answers %s without calling motir-ai’s resume', async (state, outcome) => {
    mocks.status.mockResolvedValue(failedStatus(state));
    await expect(resume()).resolves.toBe(outcome);
    expect(mocks.resume).not.toHaveBeenCalled();
  });

  it('no first index at all is nothing to resume', async () => {
    mocks.status.mockResolvedValue({ firstIndex: null });
    await expect(resume()).resolves.toBe('nothing_to_resume');
  });

  it('a failed status read is unavailable; a defect is thrown', async () => {
    mocks.status.mockRejectedValueOnce(new MotirAiUnavailableError('down'));
    await expect(resume()).resolves.toBe('unavailable');
    mocks.status.mockRejectedValueOnce(new TypeError('a defect'));
    await expect(resume()).rejects.toThrow('a defect');
  });

  it('a source the host cannot mint is unavailable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.mint.mockRejectedValue(new Error('grant lost'));
    await expect(resume()).resolves.toBe('unavailable');
    expect(mocks.resume).not.toHaveBeenCalled();
  });

  it.each([
    [new MotirAiFirstIndexResumeRefusedError('already_running', 'x', 409), 'already_running'],
    [new MotirAiFirstIndexResumeRefusedError('nothing_to_resume', 'x', 409), 'nothing_to_resume'],
    [new MotirAiJobNotFoundError('(unknown)'), 'nothing_to_resume'],
    [new MotirAiCodeGraphUnavailableError('down'), 'unavailable'],
  ])('motir-ai refusing with %s answers %s and starts no watch', async (error, outcome) => {
    mocks.resume.mockRejectedValue(error);
    await expect(resume()).resolves.toBe(outcome);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it('a defect in the resume call is thrown', async () => {
    mocks.resume.mockRejectedValue(new TypeError('a defect'));
    await expect(resume()).rejects.toThrow('a defect');
  });
});

describe('resumeFirstIndexAction', () => {
  it('answers ok on a resume, for the active project', async () => {
    await expect(resumeFirstIndexAction(REPO)).resolves.toEqual({ ok: true });
    expect(mocks.assertPermission).toHaveBeenCalledWith('p1', CTX, 'repository:manage');
  });

  it('passes each refusal through as its reason', async () => {
    mocks.status.mockResolvedValue(failedStatus('running'));
    await expect(resumeFirstIndexAction(REPO)).resolves.toEqual({
      ok: false,
      reason: 'already_running',
    });
  });

  it('a caller without repository:manage is forbidden', async () => {
    mocks.assertPermission.mockRejectedValue(new PermissionDeniedError('p1', 'repository:manage'));
    await expect(resumeFirstIndexAction(REPO)).resolves.toEqual({
      ok: false,
      reason: 'forbidden',
    });
  });

  it('a repository outside the project has nothing to resume', async () => {
    mocks.rows = [];
    await expect(resumeFirstIndexAction(REPO)).resolves.toEqual({
      ok: false,
      reason: 'nothing_to_resume',
    });
  });

  it('rethrows a defect', async () => {
    mocks.resume.mockRejectedValue(new TypeError('a defect'));
    await expect(resumeFirstIndexAction(REPO)).rejects.toThrow('a defect');
  });

  it('redirects a signed-out caller and one with no active project', async () => {
    mocks.session.mockResolvedValueOnce(null);
    await expect(resumeFirstIndexAction(REPO)).rejects.toThrow('REDIRECT:/sign-in');
    mocks.active.mockResolvedValueOnce(null);
    await expect(resumeFirstIndexAction(REPO)).rejects.toThrow(/^REDIRECT:/);
  });
});
