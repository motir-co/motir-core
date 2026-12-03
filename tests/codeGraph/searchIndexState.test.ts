import { describe, expect, it } from 'vitest';

import type { CodeGraphIndexStatus, CodeGraphSearchIndex } from '@/lib/ai/motirAiClient';
import { deriveCodeSearchIndex, searchIndexFact } from '@/lib/codeGraph/searchIndexState';

// Bug MOTIR-12245 · design MOTIR-12506 §18.1 — `answeringCommit`, not `state`,
// decides whether a repository's search answers.

const JOB = {
  jobId: 'job_0123456789abcdef',
  commit: 'b'.repeat(40),
  state: 'running' as const,
  enqueuedAt: '2026-12-01T10:00:00.000Z',
  startedAt: '2026-12-01T10:01:00.000Z',
};
const FAILURE = {
  reason: 'timeout',
  commit: 'c'.repeat(40),
  message: 'the build ran out of time',
  failedAt: '2026-11-30T09:00:00.000Z',
};

function statusWith(searchIndex: CodeGraphSearchIndex | null): CodeGraphIndexStatus {
  return {
    indexedCommit: {
      commit: 'a'.repeat(40),
      publishedAt: '2026-12-01T09:00:00.000Z',
      searchIndex,
    },
  } as unknown as CodeGraphIndexStatus;
}

function searchIndex(overrides: Partial<CodeGraphSearchIndex>): CodeGraphSearchIndex {
  return {
    state: 'ready',
    answeringCommit: 'a'.repeat(40),
    incompleteLayers: 0,
    incompleteSince: null,
    job: null,
    lastFailure: null,
    ...overrides,
  } as CodeGraphSearchIndex;
}

describe('deriveCodeSearchIndex', () => {
  it('reads null when nothing is published', () => {
    expect(deriveCodeSearchIndex({ indexedCommit: null } as unknown as CodeGraphIndexStatus)).toBe(
      null,
    );
  });

  it('reads null when the service predates the member (state 5)', () => {
    expect(deriveCodeSearchIndex(statusWith(null))).toBe(null);
  });

  it('answers when a commit answers, whatever the state says', () => {
    const answering = 'd'.repeat(40);
    expect(
      deriveCodeSearchIndex(
        statusWith(searchIndex({ state: 'building', answeringCommit: answering, job: JOB })),
      ),
    ).toEqual({ state: 'answering', answeringCommit: answering });
  });

  it('is building when nothing answers and a job is building it (state 2)', () => {
    expect(
      deriveCodeSearchIndex(
        statusWith(
          searchIndex({ state: 'building', answeringCommit: null, job: JOB, lastFailure: FAILURE }),
        ),
      ),
    ).toEqual({ state: 'building', job: JOB, lastFailure: FAILURE });
  });

  it('is missing when nothing answers and nothing builds it (state 3)', () => {
    expect(
      deriveCodeSearchIndex(
        statusWith(
          searchIndex({
            state: 'missing',
            answeringCommit: null,
            incompleteLayers: 3,
            incompleteSince: '2026-11-29T08:00:00.000Z',
            lastFailure: FAILURE,
          }),
        ),
      ),
    ).toEqual({
      state: 'missing',
      incompleteLayers: 3,
      incompleteSince: '2026-11-29T08:00:00.000Z',
      lastFailure: FAILURE,
    });
  });

  it('reads `building` with no job as missing', () => {
    const derived = deriveCodeSearchIndex(
      statusWith(searchIndex({ state: 'building', answeringCommit: null, incompleteLayers: 1 })),
    );
    expect(derived).toEqual({
      state: 'missing',
      incompleteLayers: 1,
      incompleteSince: null,
      lastFailure: null,
    });
  });
});

// MOTIR-12246 — what a planning envelope says about the search: the state, or
// silence when nothing usable was said.
describe('searchIndexFact', () => {
  it('carries the three states a derivation can answer', () => {
    expect(searchIndexFact({ state: 'answering', answeringCommit: 'a'.repeat(40) })).toBe(
      'answering',
    );
    expect(searchIndexFact({ state: 'building', job: JOB, lastFailure: null })).toBe('building');
    expect(
      searchIndexFact({
        state: 'missing',
        incompleteLayers: 1,
        incompleteSince: null,
        lastFailure: FAILURE,
      }),
    ).toBe('missing');
  });

  it('says nothing for a failed read or no answer — never a block', () => {
    expect(searchIndexFact({ state: 'unavailable', code: 'MOTIR_AI_UNAVAILABLE' })).toBeUndefined();
    expect(searchIndexFact(null)).toBeUndefined();
    expect(searchIndexFact(undefined)).toBeUndefined();
  });
});
