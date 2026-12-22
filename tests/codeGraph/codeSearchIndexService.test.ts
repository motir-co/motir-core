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
  readProjectCodeIndexes,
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

// ── the /code page's read: search AND first index (MOTIR-12758) ──────────────

const FAILED_FIRST = {
  commit: 'f'.repeat(40),
  stage: 'parse',
  state: 'failed',
  startedAt: '2026-12-09T10:00:00.000Z',
  progress: { parse: { done: 1, total: 4 }, load: null },
  failedStage: 'parse',
  reason: 'parse_failed',
  message: 'out of memory',
  failedAt: '2026-12-09T10:05:00.000Z',
  resumeFrom: 'parse',
};

describe('readProjectCodeIndexes', () => {
  it('reads nothing when the AI layer is not configured', async () => {
    mocks.configured = false;
    mocks.rows = [row('web', new Date())];
    expect(await readProjectCodeIndexes('p1', CTX)).toEqual({
      searchIndexes: {},
      firstIndexes: {},
      preciseSkips: {},
    });
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('reads EVERY connected repository once, and answers search only for a built graph', async () => {
    mocks.rows = [row('web', new Date()), row('api', null), { githubRepo: null }];
    mocks.read.mockImplementation(async ({ repoRef }: { repoRef: string }) =>
      repoRef === 'moooon/api'
        ? { indexedCommit: null, firstIndex: FAILED_FIRST }
        : { ...statusAnswering('a'.repeat(40)), firstIndex: null },
    );

    const answers = await readProjectCodeIndexes('p1', CTX);

    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(answers.searchIndexes).toEqual({
      'moooon/web': { state: 'answering', answeringCommit: 'a'.repeat(40) },
    });
    expect(answers.firstIndexes).toEqual({
      'moooon/web': null,
      'moooon/api': {
        state: 'failed',
        commit: 'f'.repeat(40),
        failedStage: 'parse',
        resumeFrom: 'parse',
        restart: false,
        reason: 'parse_failed',
        message: 'out of memory',
        failedAt: '2026-12-09T10:05:00.000Z',
      },
    });
  });

  it('a failed read draws no first index, and an unbuilt row no unavailable search', async () => {
    mocks.rows = [row('web', new Date()), row('api', null)];
    mocks.read.mockRejectedValue(new MotirAiUnavailableError('timed out'));

    expect(await readProjectCodeIndexes('p1', CTX)).toEqual({
      searchIndexes: { 'moooon/web': { state: 'unavailable', code: 'MOTIR_AI_UNAVAILABLE' } },
      firstIndexes: { 'moooon/web': null, 'moooon/api': null },
      // MOTIR-13140: a failed read of a BUILT graph says so on its precise-reading line;
      // the unbuilt row has no line to lose.
      preciseSkips: { 'moooon/web': { state: 'unavailable' }, 'moooon/api': null },
    });
  });

  it('carries each repository’s precise-reading line from the same read (MOTIR-13140)', async () => {
    mocks.rows = [row('web', new Date()), row('api', new Date())];
    mocks.read.mockImplementation(async ({ repoRef }: { repoRef: string }) => ({
      ...statusAnswering('a'.repeat(40)),
      firstIndex: null,
      preciseSkip:
        repoRef === 'moooon/web'
          ? {
              folders: { defaults: ['fixtures', 'vendor'], stopped: ['vendor'], added: ['e2e'] },
              latestCommit: {
                sha: 'a'.repeat(40),
                skipped: [],
                read: [{ root: 'packages/web', indexer: 'scip-typescript' }],
              },
              failedRun: null,
              covered: true,
            }
          : null,
    }));

    const answers = await readProjectCodeIndexes('p1', CTX);

    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(answers.preciseSkips).toEqual({
      'moooon/web': { state: 'reading', projectCount: 1, folderCount: 2, failure: null },
      'moooon/api': null,
    });
  });
});
