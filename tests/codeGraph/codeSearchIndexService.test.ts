// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

// THE SEARCH-INDEX READ (Bug MOTIR-12245): which repositories are read, how one
// failed read degrades only its own row, and that the page-path deadline is passed.
// motir-ai is mocked at the client seam; the repository read at its seam.

const mocks = vi.hoisted(() => ({
  configured: true,
  rows: [] as unknown[],
  read: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/ai/availability', () => ({ isMotirAiConfigured: () => mocks.configured }));
vi.mock('@/lib/ai/motirAiClient', () => ({ readCodeGraphIndexStatus: mocks.read }));
vi.mock('@/lib/workspaces/context', () => ({
  withWorkspaceContext: async (_ctx: unknown, fn: (tx: unknown) => unknown) => fn({}),
}));
vi.mock('@/lib/repositories/projectRepoRepository', () => ({
  projectRepoRepository: { listByProject: async () => mocks.rows },
}));

import { MotirAiUnavailableError } from '@/lib/ai/errors';
import {
  CODE_SEARCH_INDEX_READ_TIMEOUT_MS,
  readProjectCodeSearchIndexes,
} from '@/lib/services/codeSearchIndexService';

const CTX = { userId: 'u1', workspaceId: 'w1' } as never;

function row(name: string, indexedAt: Date | null) {
  return { githubRepo: { owner: 'moooon', name, organizationId: 'org1', indexedAt } };
}

function statusAnswering(commit: string) {
  return {
    indexedCommit: {
      commit,
      publishedAt: '2026-12-01T00:00:00.000Z',
      searchIndex: {
        state: 'complete',
        answeringCommit: commit,
        incompleteLayers: 0,
        incompleteSince: null,
        job: null,
        lastFailure: null,
      },
    },
  };
}

beforeEach(() => {
  mocks.configured = true;
  mocks.rows = [];
  mocks.read.mockReset();
});

describe('readProjectCodeSearchIndexes', () => {
  it('reads nothing when the AI layer is not configured', async () => {
    mocks.configured = false;
    mocks.rows = [row('web', new Date())];
    expect(await readProjectCodeSearchIndexes('p1', CTX)).toEqual({});
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('reads only repositories with a built graph, with the page-path deadline', async () => {
    mocks.rows = [row('web', new Date()), row('api', null), { githubRepo: null }];
    mocks.read.mockResolvedValue(statusAnswering('a'.repeat(40)));

    const answers = await readProjectCodeSearchIndexes('p1', CTX);

    expect(answers).toEqual({
      'moooon/web': { state: 'answering', answeringCommit: 'a'.repeat(40) },
    });
    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.read).toHaveBeenCalledWith({
      coreOrganizationId: 'org1',
      repoRef: 'moooon/web',
      timeoutMs: CODE_SEARCH_INDEX_READ_TIMEOUT_MS,
    });
  });

  it('degrades one failed read to unavailable and keeps the others', async () => {
    mocks.rows = [row('web', new Date()), row('api', new Date())];
    mocks.read.mockImplementation(async ({ repoRef }: { repoRef: string }) => {
      if (repoRef === 'moooon/api') throw new MotirAiUnavailableError('timed out');
      return statusAnswering('b'.repeat(40));
    });

    expect(await readProjectCodeSearchIndexes('p1', CTX)).toEqual({
      'moooon/web': { state: 'answering', answeringCommit: 'b'.repeat(40) },
      'moooon/api': { state: 'unavailable', code: 'MOTIR_AI_UNAVAILABLE' },
    });
  });

  it('a service that predates the member reads null, not unavailable', async () => {
    mocks.rows = [row('web', new Date())];
    mocks.read.mockResolvedValue({
      indexedCommit: {
        commit: 'c'.repeat(40),
        publishedAt: '2026-12-01T00:00:00.000Z',
        searchIndex: null,
      },
    });
    expect(await readProjectCodeSearchIndexes('p1', CTX)).toEqual({ 'moooon/web': null });
  });

  it('rethrows a failure that is not the boundary’s own', async () => {
    mocks.rows = [row('web', new Date())];
    mocks.read.mockRejectedValue(new TypeError('a defect'));
    await expect(readProjectCodeSearchIndexes('p1', CTX)).rejects.toThrow('a defect');
  });
});
