import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { SeedRegistryEntryDto } from '@/lib/dto/seedRegistry';
import {
  buildDirectlyHostingValues,
  buildDirectlySeedMatchInput,
  deriveHostingUseCase,
  matchBuildDirectlyStarter,
} from '@/lib/hosting/buildDirectlyUseCase';
import { HOSTING_USE_CASES } from '@/lib/hosting/vocabulary';
import { recommendChoice } from '@/lib/onboarding/recommendChoice';
import { hostingValuesProblem } from '@/lib/projectRepos/hostingChoice';
import { matchSeedEntry } from '@/lib/projectRepos/seedMatching';
import { SEED_SOURCE_INITIALISED } from '@/lib/projectRepos/vocabulary';

// MOTIR-13207: the derived hosting use case is the recommendation, projected, and the starter is
// the shipped matching's own answer. Pure — no database, no mocks.

const IDEAS: Array<[string, unknown]> = [
  ['own use', 'an internal tool for my team to track returns'],
  ['multi-tenant', 'a SaaS booking platform for many businesses'],
  ['both signals (tie goes to plan)', 'an internal tool that many businesses use'],
  ['no signal', 'a thing'],
  ['empty', ''],
  ['whitespace', '   \n '],
  ['null', null],
  ['undefined', undefined],
  ['number', 42],
  ['object', { text: 'my business' }],
];

type Entry = Pick<
  SeedRegistryEntryDto,
  | 'key'
  | 'role'
  | 'stack'
  | 'status'
  | 'useCases'
  | 'sizes'
  | 'hostingTargets'
  | 'promotedAt'
  | 'createdAt'
>;

function entry(key: string, over: Partial<Entry> = {}): Entry {
  return {
    key,
    role: 'web',
    stack: 'nextjs',
    status: 'active',
    useCases: ['internal_tool', 'mvp'],
    sizes: ['small'],
    hostingTargets: ['serverless'],
    promotedAt: null,
    createdAt: '2026-10-01T00:00:00.000Z',
    ...over,
  };
}

const ENTRIES: Entry[] = [
  entry('serverless-web'),
  entry('fly-web', {
    useCases: ['mvp', 'planned_product'],
    hostingTargets: ['fly'],
    promotedAt: '2026-11-20T00:00:00.000Z',
  }),
];

describe('deriveHostingUseCase', () => {
  it.each(IDEAS)('agrees with recommendChoice for %s', (_name, idea) => {
    const expected = recommendChoice(idea) === 'build_directly' ? 'internal_tool' : 'mvp';
    expect(deriveHostingUseCase(idea)).toBe(expected);
  });

  it('is internal_tool for an own-use idea and mvp for plan and no-signal ideas', () => {
    expect(recommendChoice(IDEAS[0]![1])).toBe('build_directly');
    expect(deriveHostingUseCase(IDEAS[0]![1])).toBe('internal_tool');
    expect(recommendChoice(IDEAS[1]![1])).toBe('plan');
    expect(deriveHostingUseCase(IDEAS[1]![1])).toBe('mvp');
    expect(recommendChoice(IDEAS[3]![1])).toBeNull();
    expect(deriveHostingUseCase(IDEAS[3]![1])).toBe('mvp');
  });

  it('is always a hosting use case, never planned_product, and never throws', () => {
    for (const [, idea] of IDEAS) {
      const value = deriveHostingUseCase(idea);
      expect(HOSTING_USE_CASES).toContain(value);
      expect(value).not.toBe('planned_product');
    }
  });

  it('is deterministic', () => {
    for (const [, idea] of IDEAS)
      expect(deriveHostingUseCase(idea)).toBe(deriveHostingUseCase(idea));
  });
});

describe('buildDirectlyHostingValues', () => {
  it.each(IDEAS)('is serverless, small, shapeless and well-formed for %s', (_name, idea) => {
    const values = buildDirectlyHostingValues(idea);
    expect(values).toEqual({
      target: 'serverless',
      useCase: deriveHostingUseCase(idea),
      size: 'small',
    });
    expect(values).not.toHaveProperty('shape');
    expect(hostingValuesProblem(values)).toBeNull();
  });
});

describe('buildDirectlySeedMatchInput and matchBuildDirectlyStarter', () => {
  it.each(IDEAS)('builds the web, serverless, small input for %s', (_name, idea) => {
    expect(buildDirectlySeedMatchInput(idea)).toEqual({
      role: 'web',
      stack: null,
      hostingTarget: 'serverless',
      useCase: deriveHostingUseCase(idea),
      size: 'small',
    });
  });

  it('returns exactly what matchSeedEntry returns for that input', () => {
    for (const [, idea] of IDEAS) {
      expect(matchBuildDirectlyStarter(idea, ENTRIES)).toEqual(
        matchSeedEntry(buildDirectlySeedMatchInput(idea), ENTRIES),
      );
    }
  });

  it('answers the serverless entry for both derived values, writing no starter key', () => {
    expect(matchBuildDirectlyStarter(IDEAS[0]![1], ENTRIES).key).toBe('serverless-web');
    expect(matchBuildDirectlyStarter(IDEAS[1]![1], ENTRIES).key).toBe('serverless-web');
  });

  it('answers the matching’s own fallback when no entry fits', () => {
    expect(matchBuildDirectlyStarter(IDEAS[0]![1], [ENTRIES[1]!])).toEqual({
      key: SEED_SOURCE_INITIALISED,
      result: 'no_match',
    });
  });
});

describe('module purity', () => {
  const source = readFileSync('lib/hosting/buildDirectlyUseCase.ts', 'utf8');
  const imports = [...source.matchAll(/^import[^;]*?from '([^']+)'/gm)].map((m) => m[1]);

  it('imports only the pure onboarding, hosting and seed-matching modules', () => {
    expect(imports.sort()).toEqual(
      [
        '@/lib/hosting/vocabulary',
        '@/lib/onboarding/recommendChoice',
        '@/lib/projectRepos/hostingChoice',
        '@/lib/projectRepos/seedMatching',
      ].sort(),
    );
  });

  it('reads no environment, clock or model and says nothing user-facing', () => {
    expect(source).not.toMatch(/process\.env|Date\.now|new Date|fetch\(|Prototype/);
  });
});
