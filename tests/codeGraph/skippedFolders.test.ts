import { describe, expect, it } from 'vitest';
import type { CodeGraphIndexStatus, CodeGraphPreciseSkip } from '@/lib/ai/motirAiClient';
import { derivePreciseSkip } from '@/lib/codeGraph/preciseSkipState';
import {
  folderListError,
  folderListInForce,
  folderNameError,
  skipNameOfRoot,
  splitFolderLists,
} from '@/lib/codeGraph/skippedFolders';

// The pure rules of which folders precise reading skips (MOTIR-13140, design §20.4,
// §20.8) and the one reading of the status member that becomes the row's line.

const DEFAULTS = ['fixtures', 'examples', 'vendor'];

describe('folderNameError', () => {
  const lists = { defaults: DEFAULTS, inForce: ['fixtures', 'vendor', 'e2e-app'] };

  it.each([
    ['', 'empty'],
    ['   ', 'empty'],
    ['libs/vendor', 'path'],
    ['libs\\vendor', 'path'],
    ['.', 'dots'],
    ['..', 'dots'],
    ['e2e-app', 'duplicate'],
    ['fixtures', 'duplicate'],
    ['examples', 'defaultOff'],
    ['Fixtures', null],
    ['testdata', null],
    ['  testdata  ', null],
  ])('judges %j as %s', (name, expected) => {
    expect(folderNameError(name, lists)).toBe(expected);
  });
});

describe('folderListError', () => {
  it('accepts a clean list, including the empty one', () => {
    expect(folderListError([])).toBeNull();
    expect(folderListError(['fixtures', 'e2e-app'])).toBeNull();
  });

  it('names the first name that breaks a rule', () => {
    expect(folderListError(['fixtures', 'a/b', ''])).toEqual({ name: 'a/b', error: 'path' });
    expect(folderListError(['fixtures', ''])).toEqual({ name: '', error: 'empty' });
    expect(folderListError(['..'])).toEqual({ name: '..', error: 'dots' });
    expect(folderListError(['a', 'b', 'a'])).toEqual({ name: 'a', error: 'duplicate' });
  });

  it('refuses a name with surrounding whitespace, which the code graph would match literally', () => {
    expect(folderListError([' vendor'])).toEqual({ name: ' vendor', error: 'empty' });
  });
});

describe('the list in force and its two edits', () => {
  it('is the defaults less the stopped, then the added', () => {
    expect(folderListInForce(DEFAULTS, ['examples'], ['e2e-app'])).toEqual([
      'fixtures',
      'vendor',
      'e2e-app',
    ]);
  });

  it('splits a list back into the same two edits', () => {
    const inForce = folderListInForce(DEFAULTS, ['examples'], ['e2e-app']);
    expect(splitFolderLists(inForce, DEFAULTS)).toEqual({
      stopped: ['examples'],
      added: ['e2e-app'],
    });
    expect(splitFolderLists(DEFAULTS, DEFAULTS)).toEqual({ stopped: [], added: [] });
  });
});

describe('skipNameOfRoot', () => {
  it.each([
    ['examples/app', 'app'],
    ['packages\\web', 'web'],
    ['./packages/web/', 'web'],
    ['fixtures', 'fixtures'],
    ['', null],
    ['.', null],
    ['/', null],
  ])('takes the last segment of %j as %j', (root, expected) => {
    expect(skipNameOfRoot(root)).toBe(expected);
  });
});

describe('derivePreciseSkip', () => {
  const skip = (overrides: Partial<CodeGraphPreciseSkip> = {}): CodeGraphPreciseSkip => ({
    folders: { defaults: DEFAULTS, stopped: ['examples'], added: ['e2e-app'] },
    latestCommit: {
      sha: 'c'.repeat(40),
      skipped: [],
      read: [
        { root: 'packages/web', indexer: 'scip-typescript' },
        { root: 'packages/api', indexer: 'scip-typescript' },
      ],
    },
    failedRun: null,
    covered: true,
    ...overrides,
  });
  const status = (preciseSkip: CodeGraphPreciseSkip | null) =>
    ({ state: 'indexed', preciseSkip }) as unknown as CodeGraphIndexStatus;

  it('draws nothing without the member', () => {
    expect(derivePreciseSkip(status(null))).toBeNull();
  });

  it('counts the projects read and the folders in force', () => {
    expect(derivePreciseSkip(status(skip()))).toEqual({
      state: 'reading',
      projectCount: 2,
      folderCount: 3,
      failure: null,
    });
  });

  it('counts no project before a commit is indexed', () => {
    expect(derivePreciseSkip(status(skip({ latestCommit: null, covered: null })))).toMatchObject({
      state: 'reading',
      projectCount: 0,
    });
  });

  it('says no indexer covers the repository only when the service says so', () => {
    expect(derivePreciseSkip(status(skip({ covered: false })))).toEqual({ state: 'no_indexer' });
  });

  it('names the folder a failed run’s button skips, and none for the top folder', () => {
    const run = {
      indexer: 'scip-typescript',
      reason: 'timeout',
      message: 'm',
      failedAt: '2026-12-22T10:00:00.000Z',
    };
    expect(
      derivePreciseSkip(status(skip({ failedRun: { ...run, root: 'examples/app' } }))),
    ).toMatchObject({ failure: { skipName: 'app', root: 'examples/app' } });
    const top = derivePreciseSkip(status(skip({ failedRun: { ...run, root: '.' } })));
    expect(top).toMatchObject({ failure: { skipName: null } });
  });
});
