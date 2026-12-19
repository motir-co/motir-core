import { describe, expect, it } from 'vitest';
import {
  groupModelsByProvider,
  modelsForKey,
  selectedCount,
  UNKNOWN_PROVIDER_ID,
} from '@/app/(authed)/settings/organization/api-keys/_components/keys/modelGroups';
import type { MintModelOption } from '@/app/(authed)/settings/organization/api-keys/_components/keys/MintKeyForm';

// MOTIR-13025 — the grouping and selection arithmetic behind the Allowed models
// section, with no DOM.

const opt = (id: string, provider: [string, string] | null): MintModelOption => ({
  id,
  price: 'p',
  provider: provider ? { id: provider[0], name: provider[1] } : null,
});

describe('groupModelsByProvider', () => {
  it('lists each model once, under its provider, providers by name and models in list order', () => {
    const groups = groupModelsByProvider([
      opt('z-1', ['z-ai', 'Z.ai']),
      opt('c-2', ['anthropic', 'Anthropic']),
      opt('z-0', ['z-ai', 'Z.ai']),
      opt('c-1', ['anthropic', 'Anthropic']),
      opt('o-1', ['openai', 'OpenAI']),
    ]);
    expect(groups.map((g) => [g.name, g.models.map((m) => m.id)])).toEqual([
      ['Anthropic', ['c-2', 'c-1']],
      ['OpenAI', ['o-1']],
      ['Z.ai', ['z-1', 'z-0']],
    ]);
  });

  it('breaks a tie on name by provider id, so the order never depends on the input', () => {
    const groups = groupModelsByProvider([opt('b', ['b-id', 'Same']), opt('a', ['a-id', 'Same'])]);
    expect(groups.map((g) => g.id)).toEqual(['a-id', 'b-id']);
  });

  it('collects models with no provider in one last group, so they can still be seen', () => {
    const groups = groupModelsByProvider([
      opt('x', null),
      opt('c', ['anthropic', 'Anthropic']),
      opt('y', null),
    ]);
    expect(groups.map((g) => g.id)).toEqual(['anthropic', UNKNOWN_PROVIDER_ID]);
    expect(groups[1]!.models.map((m) => m.id)).toEqual(['x', 'y']);
  });

  it('draws no group for a list with no models', () => {
    expect(groupModelsByProvider([])).toEqual([]);
  });
});

describe('selection arithmetic', () => {
  const models = [opt('a', ['p', 'P']), opt('b', ['p', 'P']), opt('c', ['q', 'Q'])];

  it('counts a group’s selected models', () => {
    const [p, q] = groupModelsByProvider(models);
    expect(selectedCount(p!, new Set(['a', 'c', 'gone']))).toBe(1);
    expect(selectedCount(q!, new Set())).toBe(0);
  });

  it('is an unrestricted key (null) when every model is selected', () => {
    expect(modelsForKey(models, new Set(['a', 'b', 'c']))).toBeNull();
    expect(modelsForKey([], new Set())).toBeNull();
  });

  it('is exactly the selected ids, in the list’s order, for a smaller selection', () => {
    expect(modelsForKey(models, new Set(['c', 'a']))).toEqual(['a', 'c']);
  });

  it('ignores a selected id the list no longer carries', () => {
    expect(modelsForKey(models, new Set(['a', 'b', 'c', 'gone']))).toBeNull();
    expect(modelsForKey(models, new Set(['a', 'gone']))).toEqual(['a']);
  });
});
