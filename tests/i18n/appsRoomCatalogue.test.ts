// MOTIR-13359 — the Apps settings room's copy, held at the catalogue in every locale: the same
// eighteen keys everywhere, the wording the design fixes in en and zh, the same ICU arguments,
// no word for where code lives, no question about a use case, and never the word the product
// does not use for an app a person builds.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { locales, type Locale } from '@/lib/i18n/locales';

type Tree = { [key: string]: Tree | string };

function leaves(node: Tree | string | undefined, path: string): [string, string][] {
  if (node === undefined) return [];
  if (typeof node === 'string') return [[path, node]];
  return Object.entries(node).flatMap(([key, value]) => leaves(value, `${path}.${key}`));
}

/** The room's two namespaces and its one row of the refusal section, as `path → value`. */
function roomCopy(locale: Locale): Map<string, string> {
  const { settings } = JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8')) as {
    settings: { nav: Tree; apps?: Tree; noAccess: { section: Tree } };
  };
  return new Map([
    ...leaves(settings.nav.apps, 'settings.nav.apps'),
    ...leaves(settings.apps, 'settings.apps'),
    ...leaves(settings.noAccess.section.apps, 'settings.noAccess.section.apps'),
  ]);
}

const copy = Object.fromEntries(locales.map((l) => [l, roomCopy(l)])) as Record<
  Locale,
  Map<string, string>
>;

const KEYS = [
  'settings.nav.apps',
  'settings.apps.title',
  'settings.apps.lede',
  'settings.apps.list.label',
  'settings.apps.row.open',
  'settings.apps.row.openAria',
  'settings.apps.empty.title',
  'settings.apps.empty.body',
  'settings.apps.empty.action',
  'settings.apps.showMore',
  'settings.apps.loading.status',
  'settings.apps.error.title',
  'settings.apps.error.body',
  'settings.apps.error.retry',
  'settings.apps.notFound.title',
  'settings.apps.notFound.body',
  'settings.apps.notFound.back',
  'settings.noAccess.section.apps',
];

// Assembled, as `tests/buildDirectly/appsCopyGate.test.ts` does, so this file does not hold it.
const FORBIDDEN = [['proto', 'type'].join(''), String.fromCharCode(0x539f, 0x578b)];
// Where code lives, in each shipped language's own word for it.
const CODE_HOME = /repositor|repozytor|dépôt|仓库|リポジトリ|저장소|レポジトリ/i;
const USE_CASE =
  /use[\s-]?case|internal tool|\bmvp\b|planned product|用例|使用场景|内部工具|ユースケース|社内ツール|사용 사례|내부 도구/i;

const args = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe.each(locales)('%s', (locale) => {
  const values = [...copy[locale]];

  it('holds exactly the room’s eighteen keys, each saying something', () => {
    expect(values.map(([key]) => key).sort()).toEqual([...KEYS].sort());
    expect(values.filter(([, value]) => value.trim() === '')).toEqual([]);
  });

  it('never names where code lives', () => {
    expect(values.filter(([, value]) => CODE_HOME.test(value))).toEqual([]);
  });

  it('never says the forbidden word', () => {
    expect(
      values.filter(([, value]) => FORBIDDEN.some((word) => value.toLowerCase().includes(word))),
    ).toEqual([]);
  });

  it('never offers, asks about or labels a use case', () => {
    expect(values.filter(([, value]) => USE_CASE.test(value))).toEqual([]);
    expect(values.filter(([key]) => /\.pill(\.|$)/.test(key))).toEqual([]);
  });

  it('takes the arguments English takes, and keeps the product’s name', () => {
    for (const [key, value] of values) {
      const english = copy.en.get(key)!;
      expect([key, args(value)]).toEqual([key, args(english)]);
      expect([key, value.includes('Motir')]).toEqual([key, english.includes('Motir')]);
    }
    expect(args(copy[locale].get('settings.apps.row.openAria')!)).toEqual(['name']);
  });
});

it('carries the wording the design fixes, in English and Chinese', () => {
  const pairs: Record<string, [string, string]> = {
    'settings.nav.apps': ['Apps', '应用'],
    'settings.apps.title': ['Apps', '应用'],
    'settings.apps.lede': ['The apps Motir hosts for this project.', 'Motir 为此项目托管的应用。'],
    'settings.apps.list.label': ['Apps', '应用'],
    'settings.apps.row.open': ['Open app', '打开应用'],
    'settings.apps.row.openAria': ['Open app for {name}', '打开{name}的应用'],
    'settings.apps.empty.title': ['No apps yet', '还没有应用'],
    'settings.apps.empty.body': [
      'An app Motir hosts for this project will appear here.',
      'Motir 为此项目托管的应用会出现在这里。',
    ],
    'settings.apps.empty.action': ['Start from an idea', '从想法开始'],
    'settings.apps.showMore': ['Show more apps', '显示更多应用'],
    'settings.apps.loading.status': ['Loading apps…', '正在加载应用…'],
    'settings.apps.error.title': ['We couldn’t load your apps', '无法加载应用'],
    'settings.apps.error.body': [
      'Nothing was changed. Try again in a moment.',
      '没有任何改动。请稍后再试。',
    ],
    'settings.apps.error.retry': ['Try again', '重试'],
    'settings.apps.notFound.title': ['Page not found', '找不到页面'],
    'settings.apps.notFound.body': [
      'This settings page is not available for this project.',
      '此项目没有这个设置页。',
    ],
    'settings.apps.notFound.back': ['Back to project settings', '返回项目设置'],
    'settings.noAccess.section.apps': [
      'The apps Motir hosts for this project are shown to people who can browse the project. Ask a project admin if you need to see them.',
      'Motir 为此项目托管的应用只向可以浏览项目的人显示。如果你需要查看，请联系项目管理员。',
    ],
  };
  expect(Object.keys(pairs).sort()).toEqual([...KEYS].sort());
  for (const [key, [english, chinese]] of Object.entries(pairs)) {
    expect([key, copy.en.get(key)]).toEqual([key, english]);
    expect([key, copy.zh.get(key)]).toEqual([key, chinese]);
  }
});

it('says the not-found state in the words the shipped settings not-found state uses', () => {
  for (const locale of locales) {
    const { settings } = JSON.parse(readFileSync(`messages/${locale}.json`, 'utf8')) as {
      settings: { projectType: { notFound: Record<string, string> } };
    };
    for (const part of ['title', 'body', 'back']) {
      expect([locale, part, copy[locale].get(`settings.apps.notFound.${part}`)]).toEqual([
        locale,
        part,
        settings.projectType.notFound[part],
      ]);
    }
  }
});
