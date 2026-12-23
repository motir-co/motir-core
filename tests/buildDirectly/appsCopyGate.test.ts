// MOTIR-13280 — the copy of the build page and the built app's page, in both catalogues the
// story names: the same keys, a sentence for every stage, no question about a use case, and
// never the word the product does not use for an app a person builds.
import { describe, expect, it } from 'vitest';
import { GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';

function leaves(node: unknown, path = ''): [string, string][] {
  if (typeof node === 'string') return [[path, node]];
  return Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
    leaves(value, path ? `${path}.${key}` : key),
  );
}
const catalogues = { en: leaves(en.apps), zh: leaves(zh.apps) };

// Assembled, as `lib/hosting/generationStageEvents.ts` does, so this file does not hold it.
const FORBIDDEN = [['proto', 'type'].join(''), String.fromCharCode(0x539f, 0x578b)];
const USE_CASE = /use[\s-]?case|internal tool|\bmvp\b|planned product|用例|使用场景|内部工具/i;

it('holds the same keys in both languages', () => {
  const keys = (locale: keyof typeof catalogues) => catalogues[locale].map(([key]) => key).sort();
  expect(keys('en').length).toBeGreaterThan(30);
  expect(keys('zh')).toEqual(keys('en'));
});

describe.each(['en', 'zh'] as const)('%s', (locale) => {
  const values = catalogues[locale];

  it('says something under every key, for every stage', () => {
    expect(values.filter(([, value]) => value.trim() === '')).toEqual([]);
    const keys = new Set(values.map(([key]) => key));
    expect(GENERATION_STAGES.filter((stage) => !keys.has(`progress.stage.${stage}`))).toEqual([]);
  });

  it('never says the forbidden word', () => {
    const said = values.filter(([, value]) =>
      FORBIDDEN.some((word) => value.toLowerCase().includes(word)),
    );
    expect(said).toEqual([]);
  });

  it('never asks for a use case', () => {
    expect(values.filter(([, value]) => USE_CASE.test(value))).toEqual([]);
  });

  it('takes the same arguments as the other language', () => {
    const args = (rows: [string, string][]) =>
      Object.fromEntries(
        rows.map(([key, value]) => [
          key,
          [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort(),
        ]),
      );
    expect(args(values)).toEqual(args(catalogues.en));
  });
});
