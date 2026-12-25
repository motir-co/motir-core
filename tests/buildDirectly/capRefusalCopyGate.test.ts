// MOTIR-13391 — the words of the live-app cap refusal: three strings, in every declared
// locale, that name the cap and never its number, a repository, credit or budget.
import { describe, expect, it } from 'vitest';
import { locales } from '@/lib/i18n/locales';
import { getMessagesFor } from '@/lib/i18n/messages';

const KEYS = [
  'onboarding.build.refusal.liveAppCap',
  'onboarding.choice.blocked.liveAppCap.heading',
  'onboarding.choice.blocked.liveAppCap.body',
] as const;

function valueOf(locale: (typeof locales)[number], key: string): string {
  const value = key
    .split('.')
    .reduce<unknown>(
      (node, part) => (node as Record<string, unknown> | undefined)?.[part],
      getMessagesFor(locale),
    );
  return typeof value === 'string' ? value : '';
}

// Assembled, as `appsCopyGate.test.ts` does, so this file does not hold the word.
const PRODUCT_WORD = [['proto', 'type'].join(''), String.fromCharCode(0x539f, 0x578b)];
const BANNED = [...PRODUCT_WORD, 'repository', '仓库', 'credit', 'budget', '额度', '预算'];

describe.each(locales)('%s', (locale) => {
  it.each(KEYS)('says something under %s, with no argument', (key) => {
    const value = valueOf(locale, key);
    expect(value.trim()).not.toBe('');
    expect(value).not.toMatch(/[{}\d]/);
  });
});

describe.each(['en', 'zh'] as const)('the words in %s', (locale) => {
  it.each(KEYS)('keeps the banned words out of %s', (key) => {
    const value = valueOf(locale, key).toLowerCase();
    expect(BANNED.filter((word) => value.includes(word))).toEqual([]);
  });
});

it('keeps the shipped refusal shape and offers the plan', () => {
  expect(valueOf('en', KEYS[0])).toMatch(
    /^Motir did not start the build: .*live apps.*\. Nothing was created\.$/,
  );
  expect(valueOf('zh', KEYS[0])).toMatch(/^Motir 没有开始构建：.*在线应用.*。没有创建任何内容。$/);
  expect(valueOf('en', KEYS[2])).toMatch(/You can still make a plan\.$/);
  expect(valueOf('zh', KEYS[2])).toMatch(/你仍然可以做一份计划。$/);
});
