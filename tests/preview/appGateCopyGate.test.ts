// MOTIR-13612 — the copy of the app gate's door on app.motir.co: the page a signed-in person
// reads when they are not a member of the workspace that owns the app. It is held in every
// catalogue the product declares: every key says something, takes the arguments English takes,
// and speaks of an app and its workspace, never of a preview, a project, an early build or the
// place the code is kept. English and Chinese are held character for character.
import { describe, expect, it } from 'vitest';
import { locales, type Locale } from '@/lib/i18n/locales';
import { getMessagesFor } from '@/lib/i18n/messages';

const EN: Record<string, string> = {
  'refused.metaTitle': 'App access',
  'refused.pill': 'Members only',
  'refused.title': 'You don’t have access to this app',
  'refused.body':
    'This app opens only for members of the workspace that owns it. If someone shared this link with you, ask them to add you to the workspace, then open the link again.',
  'refused.signedInAs': 'Signed in as <strong>{email}</strong>',
  'refused.home': 'Go to Motir',
  'refused.switch': 'Sign in with a different account',
  'refused.switchHint': 'You’ll come back to this app after you sign in.',
};

const ZH: Record<string, string> = {
  'refused.metaTitle': '应用访问',
  'refused.pill': '仅限成员',
  'refused.title': '你无权访问此应用',
  'refused.body':
    '此应用仅对拥有它的工作区的成员开放。如果是别人分享给你的链接，请让对方把你加入该工作区，然后重新打开链接。',
  'refused.signedInAs': '当前登录：<strong>{email}</strong>',
  'refused.home': '前往 Motir',
  'refused.switch': '使用其他账号登录',
  'refused.switchHint': '登录后你会回到此应用。',
};

const KEYS = Object.keys(EN);
// Sentences no other language writes the way English does: a key the English fallback filled in a
// translated catalogue is seen here.
const SENTENCES = ['refused.title', 'refused.body', 'refused.switch', 'refused.switchHint'];

// Assembled, as `tests/settings/appSurfaceCopyGate.test.ts` does, so this file does not hold them.
const EARLY_BUILD = [
  ['proto', 'type'].join(''),
  ['proto', 'typ'].join(''),
  '原型',
  '试作',
  '試作',
  '시제품',
];
const CODE_PLACE = /repositor|repozytor|dépôt|dépot|仓库|代码库|リポジトリ|저장소|리포지토리/i;
const PREVIEW =
  /preview|vorschau|aperçu|vista previa|anteprima|podgląd|prévia|预览|プレビュー|미리\s?보기/i;
const PROJECT = /pro[jy]e[ck]t|projet|proyecto|progetto|projeto|项目|プロジェクト|프로젝트/i;
const HOST = /https?:|\b[a-z0-9-]+\.(?:site|co|com|dev)\b/i;

function read(locale: Locale, key: string): unknown {
  return key
    .split('.')
    .reduce<unknown>(
      (node, part) => (node as Record<string, unknown> | undefined)?.[part],
      (getMessagesFor(locale) as Record<string, unknown>)['appGate'],
    );
}
const args = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const tags = (value: string) => [...value.matchAll(/<(\/?\w+)>/g)].map((m) => m[1]);
const said = (locale: Locale) => KEYS.map((key) => [key, String(read(locale, key))] as const);

it('covers the page, in every locale the product ships', () => {
  expect(Object.keys(ZH)).toEqual(KEYS);
  expect(KEYS).toHaveLength(8);
  expect(locales).toHaveLength(11);
});

it('holds the English words character for character', () => {
  expect(Object.fromEntries(said('en'))).toEqual(EN);
});

it('holds the Chinese words character for character', () => {
  expect(Object.fromEntries(said('zh'))).toEqual(ZH);
});

it('takes the signed-in address and nothing else', () => {
  for (const key of KEYS) {
    expect(args(EN[key]!), key).toEqual(key === 'refused.signedInAs' ? ['email'] : []);
  }
});

describe.each(locales)('%s', (locale) => {
  it('holds exactly these keys, each saying something', () => {
    const gate = (getMessagesFor(locale) as Record<string, unknown>)['appGate'] as Record<
      string,
      Record<string, string>
    >;
    expect(Object.keys(gate)).toEqual(['refused']);
    expect(
      Object.keys(gate['refused']!)
        .map((key) => `refused.${key}`)
        .sort(),
    ).toEqual([...KEYS].sort());
    expect(said(locale).filter(([, value]) => value.trim() === '')).toEqual([]);
  });

  it('takes the same arguments and tags as English', () => {
    for (const [key, value] of said(locale)) {
      expect(args(value), key).toEqual(args(EN[key]!));
      expect(tags(value), key).toEqual(tags(EN[key]!));
    }
  });

  it('never speaks of a preview, a project, an early build, the code or an address', () => {
    expect(
      said(locale).filter(
        ([, value]) =>
          EARLY_BUILD.some((word) => value.toLowerCase().includes(word)) ||
          [CODE_PLACE, PREVIEW, PROJECT, HOST].some((banned) => banned.test(value)),
      ),
    ).toEqual([]);
  });

  it.skipIf(locale === 'en')('is written in its own language, not answered by the fallback', () => {
    expect(SENTENCES.filter((key) => read(locale, key) === EN[key])).toEqual([]);
  });
});
