import { describe, expect, it } from 'vitest';
import { DEFAULT_PROJECT_KIND_SCOPE, isProjectKindInScope } from '@/lib/settings/projectKindScope';
import { PROJECT_KIND_VALUES } from '@/lib/dto/projects';

// The one project-kind scope rule (Story MOTIR-13098 · MOTIR-13166) both registries read.

describe('isProjectKindInScope', () => {
  it('the default scope holds the regular kind alone', () => {
    expect(DEFAULT_PROJECT_KIND_SCOPE).toEqual(['regular']);
  });

  it('an absent scope reads the default — regular in, build_directly out', () => {
    expect(isProjectKindInScope(undefined, 'regular')).toBe(true);
    expect(isProjectKindInScope(undefined, 'build_directly')).toBe(false);
  });

  it('a declared scope answers by membership', () => {
    expect(isProjectKindInScope(['build_directly'], 'build_directly')).toBe(true);
    expect(isProjectKindInScope(['build_directly'], 'regular')).toBe(false);
    for (const kind of PROJECT_KIND_VALUES) {
      expect(isProjectKindInScope(PROJECT_KIND_VALUES, kind)).toBe(true);
    }
  });

  it('an empty scope offers nothing', () => {
    expect(isProjectKindInScope([], 'regular')).toBe(false);
  });
});
