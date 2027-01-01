// MOTIR-13852 — what a create and an edit may say: the input arrives unchecked.
import { describe, expect, it } from 'vitest';
import type { CreateReleaseTrainInput, UpdateReleaseTrainInput } from '@/lib/dto/releaseTrains';
import {
  MAX_NAME_LENGTH,
  MAX_VERSION_LENGTH,
  readRepositories,
  readTrainDraft,
} from '@/lib/releaseTrains/input';

const base: CreateReleaseTrainInput = {
  name: 'Web',
  repositoryIds: ['r1'],
  cadence: 'monthly',
  nextReleaseDate: '2026-11-03',
  timezone: 'Europe/Amsterdam',
};
const create = (over: Record<string, unknown> = {}) =>
  readTrainDraft({ ...base, ...over } as CreateReleaseTrainInput, null);
const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (err) {
    return (err as { code?: string }).code;
  }
  return null;
};

describe('a create', () => {
  it('reads every field, trims text and defaults to the calendar scheme', () => {
    expect(create({ name: '  Web  ' })).toEqual({
      name: 'Web',
      cadence: 'monthly',
      cadenceWeeks: null,
      nextReleaseDate: '2026-11-03',
      timezone: 'Europe/Amsterdam',
      versionScheme: 'calendar',
      version: null,
    });
    expect(
      create({
        cadence: 'every_n_weeks',
        cadenceWeeks: 6,
        versionScheme: 'semantic',
        version: ' 2.4 ',
      }),
    ).toMatchObject({ cadenceWeeks: 6, versionScheme: 'semantic', version: '2.4' });
  });

  it.each([
    ['RELEASE_TRAIN_INVALID_NAME', { name: undefined }],
    ['RELEASE_TRAIN_INVALID_NAME', { name: '   ' }],
    ['RELEASE_TRAIN_INVALID_NAME', { name: 7 }],
    ['RELEASE_TRAIN_INVALID_NAME', { name: 'a\u0000b' }],
    ['RELEASE_TRAIN_INVALID_NAME', { name: 'x'.repeat(MAX_NAME_LENGTH + 1) }],
    ['RELEASE_TRAIN_INVALID_CADENCE', { cadence: undefined }],
    ['RELEASE_TRAIN_INVALID_CADENCE', { cadence: 'daily' }],
    ['RELEASE_TRAIN_INVALID_CADENCE', { cadence: 'toString' }],
    ['RELEASE_TRAIN_INVALID_CADENCE', { cadence: 'monthly', cadenceWeeks: 2 }],
    ['RELEASE_TRAIN_INVALID_CADENCE', { cadence: 'every_n_weeks' }],
    ['RELEASE_TRAIN_INVALID_CADENCE', { cadence: 'every_n_weeks', cadenceWeeks: null }],
    ['RELEASE_TRAIN_INVALID_CADENCE', { cadence: 'every_n_weeks', cadenceWeeks: 0 }],
    ['RELEASE_TRAIN_INVALID_CADENCE', { cadence: 'every_n_weeks', cadenceWeeks: 1.5 }],
    ['RELEASE_TRAIN_INVALID_CADENCE', { cadence: 'every_n_weeks', cadenceWeeks: '6' }],
    ['RELEASE_TRAIN_INVALID_CADENCE', { cadence: 'every_n_weeks', cadenceWeeks: 2 ** 31 }],
    ['RELEASE_TRAIN_INVALID_RELEASE_DATE', { nextReleaseDate: undefined }],
    ['RELEASE_TRAIN_INVALID_RELEASE_DATE', { nextReleaseDate: '2026-02-30' }],
    ['RELEASE_TRAIN_INVALID_TIMEZONE', { timezone: undefined }],
    ['RELEASE_TRAIN_INVALID_TIMEZONE', { timezone: 'Mars/Olympus' }],
    ['RELEASE_TRAIN_INVALID_TIMEZONE', { timezone: '+02:00' }],
    ['RELEASE_TRAIN_INVALID_VERSION', { versionScheme: 'roman' }],
    ['RELEASE_TRAIN_INVALID_VERSION', { versionScheme: 'semantic' }],
    ['RELEASE_TRAIN_INVALID_VERSION', { versionScheme: 'free_name', version: ' ' }],
    [
      'RELEASE_TRAIN_INVALID_VERSION',
      { versionScheme: 'semantic', version: '1'.repeat(MAX_VERSION_LENGTH + 1) },
    ],
    ['RELEASE_TRAIN_INVALID_VERSION', { version: '1.0' }],
  ])('%s: %j', (code, over) => {
    expect(codeOf(() => create(over))).toBe(code);
  });
});

describe('an edit', () => {
  const stored = create({
    cadence: 'every_n_weeks',
    cadenceWeeks: 6,
    versionScheme: 'semantic',
    version: '2.4.0',
  });
  const edit = (input: UpdateReleaseTrainInput) => readTrainDraft(input, stored);

  it('keeps every field it leaves out', () => {
    expect(edit({})).toEqual(stored);
    expect(edit({ name: 'Mobile' })).toEqual({ ...stored, name: 'Mobile' });
    expect(edit({ cadenceWeeks: 8 })).toEqual({ ...stored, cadenceWeeks: 8 });
  });

  it('drops the week count and the version their new choice has no place for', () => {
    expect(edit({ cadence: 'monthly' }).cadenceWeeks).toBeNull();
    expect(edit({ versionScheme: 'calendar' }).version).toBeNull();
  });

  it('refuses a field that is there and empty', () => {
    expect(codeOf(() => edit({ name: '' }))).toBe('RELEASE_TRAIN_INVALID_NAME');
    expect(codeOf(() => edit({ version: null }))).toBe('RELEASE_TRAIN_INVALID_VERSION');
    expect(codeOf(() => edit({ cadenceWeeks: null }))).toBe('RELEASE_TRAIN_INVALID_CADENCE');
  });
});

describe('the repositories', () => {
  const own = new Map([['r1', { id: 'r1', name: 'web' }]]);

  it('are each named once', () => {
    expect(readRepositories(['r1', 'r1'], own)).toEqual([{ id: 'r1', name: 'web' }]);
  });

  it.each([undefined, null, [], 'r1'])('%j names none', (ids) => {
    expect(codeOf(() => readRepositories(ids, own))).toBe('RELEASE_TRAIN_REPOSITORY_REQUIRED');
  });

  it.each(['r2', 7, null])('%j is not the project’s', (id) => {
    expect(() => readRepositories(['r1', id], own)).toThrowError(
      expect.objectContaining({
        code: 'RELEASE_TRAIN_UNKNOWN_REPOSITORY',
        repositoryId: String(id),
      }),
    );
  });
});
