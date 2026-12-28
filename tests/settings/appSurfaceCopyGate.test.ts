// MOTIR-13450 — the copy of the app's own surface (/settings/project/app/{appId}), its rail row and
// the destination guard's refusal for it, in every catalogue the product declares: every key says
// something, takes the arguments English takes, and never names the place the code is kept, the
// word the product does not use for an app a person builds, or a kind of app. English and Chinese
// are the published copy table's own words (design/build-directly/design-notes.md §16.7, §21.5 for
// the expired state, MOTIR-13404, and §17.5 for who can open the app, MOTIR-13609), so they are held
// character for character. The expired state's heading, its two actions and its kept-for time are the
// expired page's own strings (`expiredApp.*`), which `tests/components/expired-app-page.test.tsx`
// holds.
import { describe, expect, it } from 'vitest';
import { locales, type Locale } from '@/lib/i18n/locales';
import { getMessagesFor } from '@/lib/i18n/messages';

const EN: Record<string, string> = {
  'nav.app': 'App',
  'appSurface.regionName': 'App details',
  'appSurface.starting': 'The app is still being set up.',
  'appSurface.loading': 'Loading the app…',
  'appSurface.credit.label': 'Credit cost',
  'appSurface.credit.value': '{spent} / {cap} credits · {percent}%',
  'appSurface.credit.spentOnly': '{spent} credits',
  'appSurface.credit.source.organisation': 'Uses your organisation’s credits.',
  'appSurface.credit.source.free': 'Cap set by the free allowance, per build.',
  'appSurface.meter.near': 'Near limit',
  'appSurface.meter.nearLine': '{percent}% of the budget is used. New changes may stop at the cap.',
  'appSurface.meter.out': 'Limit reached',
  'appSurface.meter.outLineFree':
    'The budget is used up. The app keeps running. It will not change or generate more until the budget is raised or the allowance resets at 00:00 UTC.',
  'appSurface.expiry.label': 'Expires in {time}',
  'appSurface.expiry.end': 'It is taken down when the time is up.',
  'appSurface.expiry.keep': 'Choose a plan to keep it',
  'appSurface.expired.pill': 'Expired',
  'appSurface.expired.moment': 'Expired on {date}',
  'appSurface.expired.body':
    'This app was built on a free account and was kept for {duration}. That time is up, and the app is no longer served at its address.',
  'appSurface.expired.noWayBack':
    'An expired app cannot be brought back. Apps built on a paid plan do not expire.',
  'appSurface.accessPlace': 'Access place',
  'appSurface.access.heading': 'Who can open this app',
  'appSurface.access.value.membersOnly': 'Members only',
  'appSurface.access.value.public': 'Public',
  'appSurface.access.badge.loading': 'Checking who can open it…',
  'appSurface.access.setting.membersOnlyHint':
    'Signed-in members of the workspace that owns this app can open it. Everyone else is asked to sign in.',
  'appSurface.access.setting.publicHint': 'Anyone with the link can open it.',
  'appSurface.access.setting.address': 'The app’s address is {address}.',
  'appSurface.access.setting.saving': 'Saving…',
  'appSurface.access.setting.saved': 'Saved. Anyone with the link can now open the app.',
  'appSurface.access.setting.saveFailed':
    'The change was not saved. The app is still Members only.',
  'appSurface.access.setting.retry': 'Retry',
  'appSurface.access.setting.readOnly':
    'Only project administrators can change this. You can see the current setting.',
  'appSurface.access.setting.loading': 'Loading the setting…',
  'appSurface.access.setting.readError': 'We couldn’t read who can open this app',
  'appSurface.access.confirm.title': 'Make this app public?',
  'appSurface.access.confirm.body':
    'Anyone with the link can open the app at {address}, without signing in. You can switch back to Members only at any time.',
  'appSurface.access.confirm.cancel': 'Cancel',
  'appSurface.access.confirm.makePublic': 'Make public',
  'appSurface.access.confirm.makingPublic': 'Making public…',
  'appSurface.access.confirm.cancelled':
    'Cancelled. The setting is unchanged: the app is still Members only.',
  'appSurface.readError.title': 'We couldn’t load this app',
  'appSurface.readError.body': 'Nothing was changed. Try again in a moment.',
  'appSurface.readError.retry': 'Try again',
  'appSurface.notFound.title': 'Page not found',
  'appSurface.notFound.body': 'This settings page is not available for this project.',
  'appSurface.notFound.back': 'Back to project settings',
};

const ZH: Record<string, string> = {
  'nav.app': '应用',
  'appSurface.regionName': '应用详情',
  'appSurface.starting': '应用仍在设置中。',
  'appSurface.loading': '正在加载应用…',
  'appSurface.credit.label': '额度消耗',
  'appSurface.credit.value': '{spent} / {cap} 额度 · {percent}%',
  'appSurface.credit.spentOnly': '{spent} 额度',
  'appSurface.credit.source.organisation': '使用你所在组织的额度。',
  'appSurface.credit.source.free': '上限由免费额度设定，按每次构建计。',
  'appSurface.meter.near': '接近上限',
  'appSurface.meter.nearLine': '预算已用掉 {percent}%。新的修改可能会在达到上限时停止。',
  'appSurface.meter.out': '已达上限',
  'appSurface.meter.outLineFree':
    '预算已用完。应用仍会继续运行，但在预算提高或额度于 00:00 UTC 重置之前，不会再修改或生成。',
  'appSurface.expiry.label': '将在 {time} 后过期',
  'appSurface.expiry.end': '时间到后将被下线。',
  'appSurface.expiry.keep': '选择套餐以保留',
  'appSurface.expired.pill': '已过期',
  'appSurface.expired.moment': '已于 {date} 过期',
  'appSurface.expired.body':
    '这个应用由免费账户构建，保留了 {duration}。保留时间已到，它的地址不再提供这个应用。',
  'appSurface.expired.noWayBack': '已过期的应用无法恢复。使用付费套餐构建的应用不会过期。',
  'appSurface.accessPlace': '访问设置位',
  'appSurface.access.heading': '谁可以打开这个应用',
  'appSurface.access.value.membersOnly': '仅限成员',
  'appSurface.access.value.public': '公开',
  'appSurface.access.badge.loading': '正在确认谁可以打开…',
  'appSurface.access.setting.membersOnlyHint':
    '拥有这个应用的工作区中，已登录的成员可以打开。其他人会被要求登录。',
  'appSurface.access.setting.publicHint': '任何拿到链接的人都可以打开。',
  'appSurface.access.setting.address': '应用地址是 {address}。',
  'appSurface.access.setting.saving': '正在保存…',
  'appSurface.access.setting.saved': '已保存。现在任何拿到链接的人都可以打开这个应用。',
  'appSurface.access.setting.saveFailed': '没有保存修改。应用仍是“仅限成员”。',
  'appSurface.access.setting.retry': '重试',
  'appSurface.access.setting.readOnly': '只有项目管理员可以更改这项设置。你可以查看当前设置。',
  'appSurface.access.setting.loading': '正在加载设置…',
  'appSurface.access.setting.readError': '无法读取谁可以打开这个应用',
  'appSurface.access.confirm.title': '要将这个应用设为公开吗？',
  'appSurface.access.confirm.body':
    '任何拿到链接的人都可以不登录就打开 {address} 上的应用。你可以随时改回“仅限成员”。',
  'appSurface.access.confirm.cancel': '取消',
  'appSurface.access.confirm.makePublic': '设为公开',
  'appSurface.access.confirm.makingPublic': '正在设为公开…',
  'appSurface.access.confirm.cancelled': '已取消。设置没有变化：应用仍是“仅限成员”。',
  'appSurface.readError.title': '无法加载这个应用',
  'appSurface.readError.body': '没有任何改动。请稍后再试。',
  'appSurface.readError.retry': '重试',
  'appSurface.notFound.title': '找不到页面',
  'appSurface.notFound.body': '此项目没有这个设置页。',
  'appSurface.notFound.back': '返回项目设置',
};

// The destination guard's refusal description for the `app` entry: worded by this work item in the
// shipped voice, so it is held to the shared rules below but not to a published wording.
const GUARD_KEY = 'noAccess.section.app';
const KEYS = [...Object.keys(EN), GUARD_KEY];

// A translated catalogue is read through the English fallback, which would answer a missing key in
// English. These are sentences no other language writes the way English does, so a key the
// fallback filled is seen here as well as by the parity gate.
const SENTENCES = [
  'appSurface.starting',
  'appSurface.expired.body',
  'appSurface.expired.noWayBack',
  'appSurface.meter.outLineFree',
  'appSurface.readError.body',
  'appSurface.notFound.body',
  'appSurface.access.setting.membersOnlyHint',
  'appSurface.access.setting.saveFailed',
  'appSurface.access.confirm.body',
  'appSurface.access.confirm.cancelled',
];

// Assembled, as `tests/buildDirectly/appsCopyGate.test.ts` does, so this file does not hold them.
const EARLY_BUILD = [
  ['proto', 'type'].join(''),
  ['proto', 'typ'].join(''),
  '原型',
  '试作',
  '시제품',
];
// Who can open the app is a setting of the app, never of the project it was built in (MOTIR-13609).
const THIS_PROJECT = /this project|本项目|此项目/i;
const CODE_PLACE = /repositor|repozytor|dépôt|dépot|仓库|代码库|リポジトリ|저장소|리포지토리/i;
const USE_CASE = /use[\s-]?case|internal tool|\bmvp\b|planned product|用例|使用场景|内部工具/i;
const WITHDRAWN = /sign in to keep|登录以保留|structure|switch to plan|结构面板|切换到计划/i;

function read(locale: Locale, key: string): unknown {
  return key
    .split('.')
    .reduce<unknown>(
      (node, part) => (node as Record<string, unknown> | undefined)?.[part],
      getMessagesFor(locale).settings,
    );
}
const args = (value: string) => [...value.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
const values = (locale: Locale) => KEYS.map((key) => [key, read(locale, key)] as const);

it('covers every string the surface, its rail row and its guard read', () => {
  expect(Object.keys(ZH)).toEqual(Object.keys(EN));
  expect(KEYS).toHaveLength(48);
  expect(locales).toHaveLength(11);
});

it('holds the English words character for character', () => {
  expect(Object.fromEntries(Object.keys(EN).map((key) => [key, read('en', key)]))).toEqual(EN);
});

it('holds the Chinese words character for character', () => {
  expect(Object.fromEntries(Object.keys(ZH).map((key) => [key, read('zh', key)]))).toEqual(ZH);
});

it('takes the arguments the surface passes', () => {
  expect(args(EN['appSurface.credit.value']!)).toEqual(['cap', 'percent', 'spent']);
  expect(args(EN['appSurface.credit.spentOnly']!)).toEqual(['spent']);
  expect(args(EN['appSurface.meter.nearLine']!)).toEqual(['percent']);
  expect(args(EN['appSurface.expiry.label']!)).toEqual(['time']);
  expect(args(EN['appSurface.expired.moment']!)).toEqual(['date']);
  expect(args(EN['appSurface.expired.body']!)).toEqual(['duration']);
  expect(args(EN['appSurface.access.setting.address']!)).toEqual(['address']);
  expect(args(EN['appSurface.access.confirm.body']!)).toEqual(['address']);
});

it('speaks of the app and never of this project where it says who can open the app', () => {
  const access = Object.keys(EN).filter((key) => key.startsWith('appSurface.access.'));
  expect(access).toHaveLength(20);
  for (const locale of ['en', 'zh'] as const) {
    expect(access.filter((key) => THIS_PROJECT.test(String(read(locale, key))))).toEqual([]);
  }
});

it('adds nothing else under the surface: no removed place, no use-case label', () => {
  const surface = read('en', 'appSurface');
  const leaves = (node: unknown, path: string): string[] =>
    typeof node === 'string'
      ? [path]
      : Object.entries(node as Record<string, unknown>).flatMap(([key, value]) =>
          leaves(value, `${path}.${key}`),
        );
  expect(leaves(surface, 'appSurface').sort()).toEqual(
    Object.keys(EN)
      .filter((key) => key.startsWith('appSurface.'))
      .sort(),
  );
});

describe.each(locales)('%s', (locale) => {
  it('says something under every key', () => {
    const blank = values(locale).filter(
      ([, value]) => typeof value !== 'string' || value.trim() === '',
    );
    expect(blank).toEqual([]);
  });

  it('takes the same arguments as English', () => {
    const shape = (l: Locale) =>
      Object.fromEntries(values(l).map(([key, value]) => [key, args(String(value))]));
    expect(shape(locale)).toEqual(shape('en'));
  });

  it('never names the place the code is kept, an early build, a kind of app or a withdrawn place', () => {
    const said = values(locale).filter(([, value]) => {
      const text = String(value);
      return (
        EARLY_BUILD.some((word) => text.toLowerCase().includes(word)) ||
        CODE_PLACE.test(text) ||
        USE_CASE.test(text) ||
        WITHDRAWN.test(text)
      );
    });
    expect(said).toEqual([]);
  });

  it.skipIf(locale === 'en')('is written in its own language, not answered by the fallback', () => {
    expect(SENTENCES.filter((key) => read(locale, key) === EN[key])).toEqual([]);
    expect(read(locale, GUARD_KEY)).not.toEqual(read('en', GUARD_KEY));
  });
});
