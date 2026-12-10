import { describe, expect, it } from 'vitest';
import type { CodeGraphFirstIndex, CodeGraphIndexStatus } from '@/lib/ai/motirAiClient';
import { deriveCodeFirstIndex } from '@/lib/codeGraph/firstIndexState';

// The ONE reading of motir-ai's `firstIndex` member (MOTIR-12758, design §19.2).

const COMMIT = 'c'.repeat(40);

const BASE: CodeGraphFirstIndex = {
  commit: COMMIT,
  stage: 'fetch',
  state: 'running',
  startedAt: '2026-12-09T10:00:00.000Z',
  progress: { parse: { done: 120, total: 400 }, load: { done: 3, total: 9 } },
  failedStage: null,
  reason: null,
  message: null,
  failedAt: null,
  resumeFrom: null,
};

const statusWith = (firstIndex: CodeGraphFirstIndex | null | undefined): CodeGraphIndexStatus =>
  ({
    state: 'indexing',
    indexedCommit: null,
    inProgressJob: null,
    lastFailure: null,
    firstIndex,
  }) as CodeGraphIndexStatus;

describe('deriveCodeFirstIndex', () => {
  it.each([
    ['no member (an older motir-ai)', undefined],
    ['a null member', null],
    ['a complete first index', { ...BASE, stage: 'complete', state: 'complete' } as const],
  ])('draws nothing for %s', (_label, first) => {
    expect(deriveCodeFirstIndex(statusWith(first))).toBeNull();
  });

  it.each([
    ['fetch', null],
    ['parse', { done: 120, total: 400 }],
    ['build', null],
    ['load', { done: 3, total: 9 }],
    ['search', null],
  ] as const)('a running %s stage carries its count (%j)', (stage, count) => {
    expect(deriveCodeFirstIndex(statusWith({ ...BASE, stage }))).toEqual({
      state: 'running',
      commit: COMMIT,
      stage,
      startedAt: BASE.startedAt,
      count,
    });
  });

  it('a running first index the service calls complete shows its last step', () => {
    expect(deriveCodeFirstIndex(statusWith({ ...BASE, stage: 'complete' }))).toMatchObject({
      state: 'running',
      stage: 'search',
      count: null,
    });
  });

  it('a failed first index names its stage, where a resume starts, and why', () => {
    const failed: CodeGraphFirstIndex = {
      ...BASE,
      state: 'failed',
      stage: 'load',
      failedStage: 'load',
      resumeFrom: 'load',
      reason: 'load_failed',
      message: 'out of time',
      failedAt: '2026-12-09T10:20:00.000Z',
    };
    expect(deriveCodeFirstIndex(statusWith(failed))).toEqual({
      state: 'failed',
      commit: COMMIT,
      failedStage: 'load',
      resumeFrom: 'load',
      restart: false,
      reason: 'load_failed',
      message: 'out of time',
      failedAt: '2026-12-09T10:20:00.000Z',
    });
  });

  it('an expired attempt resumes at fetch though it failed later: a restart', () => {
    const failed = { ...BASE, state: 'failed', failedStage: 'build', resumeFrom: 'fetch' } as const;
    expect(deriveCodeFirstIndex(statusWith(failed))).toMatchObject({
      failedStage: 'build',
      resumeFrom: 'fetch',
      restart: true,
    });
  });

  it('a failure at fetch resuming at fetch is no restart', () => {
    const failed = { ...BASE, state: 'failed', failedStage: 'fetch', resumeFrom: 'fetch' } as const;
    expect(deriveCodeFirstIndex(statusWith(failed))).toMatchObject({ restart: false });
  });

  it('a failure the service did not place is at fetch, and resumes where it failed', () => {
    expect(deriveCodeFirstIndex(statusWith({ ...BASE, state: 'failed' }))).toMatchObject({
      failedStage: 'fetch',
      resumeFrom: 'fetch',
      restart: false,
    });
    const placed = { ...BASE, state: 'failed', failedStage: 'parse' } as const;
    expect(deriveCodeFirstIndex(statusWith(placed))).toMatchObject({
      failedStage: 'parse',
      resumeFrom: 'parse',
      restart: false,
    });
  });
});
