// @vitest-environment happy-dom
// MOTIR-13452 — the app's own surface's components over the real en and zh catalogues:
// every state the design lists, what each draws and what it must not, and the
// accessibility contract. The components take the read's DTO as props and fetch nothing but
// the Access place's own setting (`appSurfaceAccessPlace.test.tsx`), so nothing here is
// stubbed but that request and the router the retry calls.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import type {
  ProjectAppSurfaceCreditDto,
  ProjectAppSurfaceExpiredAppDto,
  ProjectAppSurfaceLiveDto,
} from '@/lib/dto/projectAppSurface';
import { ONBOARDING_ENTRY_PATH } from '@/lib/navigation/landing';
import { CHOOSE_PLAN_HREF } from '@/lib/settings/choosePlanHref';
import { renderWithIntl } from '../helpers/renderWithIntl';

const stubs = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: stubs.refresh }),
}));

import { AccessPlace } from '@/app/(authed)/settings/project/app/[appId]/_components/AccessPlace';
import { AppSurface } from '@/app/(authed)/settings/project/app/[appId]/_components/AppSurface';
import { AppSurfaceError } from '@/app/(authed)/settings/project/app/[appId]/_components/AppSurfaceError';
import { AppSurfaceNotFound } from '@/app/(authed)/settings/project/app/[appId]/_components/AppSurfaceNotFound';
import { AppSurfaceSkeleton } from '@/app/(authed)/settings/project/app/[appId]/_components/AppSurfaceSkeleton';
import { CreditBlock } from '@/app/(authed)/settings/project/app/[appId]/_components/CreditBlock';
import { ExpiredBlock } from '@/app/(authed)/settings/project/app/[appId]/_components/ExpiredBlock';
import {
  ExpiryBlock,
  remainingParts,
} from '@/app/(authed)/settings/project/app/[appId]/_components/ExpiryBlock';

const COMPONENTS = join(process.cwd(), 'app/(authed)/settings/project/app/[appId]/_components');
const NOW = new Date('2026-12-26T08:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const IN_6_DAYS_4_H = new Date(NOW.getTime() + (6 * 24 + 4) * HOUR + 59_000);

const LOCALES = [
  ['en', en],
  ['zh', zh],
] as const;
type Catalogue = (typeof LOCALES)[number][1];

function credit(over: Partial<ProjectAppSurfaceCreditDto> = {}): ProjectAppSurfaceCreditDto {
  return {
    spent: 212,
    cap: 600,
    percent: 35,
    band: 'normal',
    source: 'free_allowance',
    nearLimitPercent: 80,
    ...over,
  };
}
const NO_CAP = credit({ spent: 1080, cap: null, percent: null, source: 'plan' });
const NEAR = credit({ spent: 480, percent: 80, band: 'near_limit' });
const OUT = credit({ spent: 300, cap: 300, percent: 100, band: 'reached' });

/** What the surface hands the Access place beside its DTO. */
const PLACE = { projectKey: 'EX', repositoryId: 'repo_1', address: 'expenses--acme.motir.site' };

function surface(
  over: Partial<ProjectAppSurfaceLiveDto> = {},
): ProjectAppSurfaceLiveDto & typeof PLACE {
  return {
    ...PLACE,
    name: 'Expense approvals',
    starting: false,
    expiresAt: null,
    credit: credit(),
    expired: null,
    ...over,
  };
}

const EXPIRED_AT = new Date('2026-12-24T09:15:00.000Z');
function expiredSurface(keptForHours = 30 * 24): ProjectAppSurfaceExpiredAppDto & typeof PLACE {
  return { ...PLACE, name: 'Expense approvals', expired: { at: EXPIRED_AT, keptForHours } };
}
/** Puts the viewer in `timeZone`, whatever zone the machine running the test is in. */
function viewerIn(timeZone: string) {
  const resolved = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (
    this: Intl.DateTimeFormat,
  ) {
    return { ...resolved.call(this), timeZone };
  });
}
/** The kept-for time as the catalogue words it; both catalogues' plurals are `#`-only. */
const durationOf = (message: string, n: number) =>
  (/one \{([^}]*)\}/.exec(message)?.[1] && n === 1
    ? /one \{([^}]*)\}/.exec(message)![1]!
    : /other \{([^}]*)\}/.exec(message)![1]!
  ).replace('#', String(n));

/** An ICU message with its arguments filled, as the component is expected to print it. */
const fill = (message: string, args: Record<string, string | number>) =>
  message.replace(/\{(\w+)\}/g, (_m, key: string) => String(args[key]));

beforeEach(() => {
  vi.clearAllMocks();
  // The Access place's read stays in flight: what it answers is its own suite's.
  vi.stubGlobal('fetch', () => new Promise(() => {}));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(LOCALES)('in %s', (locale, messages: Catalogue) => {
  const copy = messages.settings.appSurface;
  const show = (ui: React.ReactElement) => renderWithIntl(ui, { locale, messages, now: NOW });

  describe('the surface', () => {
    it('draws the name as the one level-1 heading, the header and the one Access place', () => {
      show(<AppSurface {...surface()} />);
      const headings = screen.getAllByRole('heading');
      expect(headings.map((h) => [h.tagName, h.textContent])).toEqual([
        ['H1', 'Expense approvals'],
        ['H2', copy.access.heading],
      ]);
      expect(screen.getByTestId('app-surface-header')).toBeTruthy();
      const regions = screen.getAllByRole('region');
      expect(regions.map((r) => r.getAttribute('aria-label'))).toEqual([copy.accessPlace]);
      expect(screen.queryByRole('separator')).toBeNull();
      expect(screen.queryByTestId('app-surface-starting')).toBeNull();
      expect(screen.queryByTestId('app-surface-expiry')).toBeNull();
      expect(screen.queryByRole('link')).toBeNull();
      expect(screen.queryByRole('button')).toBeNull();
    });

    it('with an expiry draws the Expiry block beside the credit block, stacked at a narrow width', () => {
      show(<AppSurface {...surface({ expiresAt: IN_6_DAYS_4_H })} />);
      const expiry = screen.getByTestId('app-surface-expiry');
      const grid = expiry.parentElement as HTMLElement;
      expect(grid.contains(screen.getByTestId('app-surface-credit'))).toBe(true);
      expect(grid.className).toContain('grid-cols-1');
      expect(grid.className).toContain('md:grid-cols-2');
      // The place follows the header in the one column, at every width.
      const column = screen.getByTestId('app-surface');
      expect([...column.children].at(-1)).toBe(screen.getByTestId('app-surface-access-place'));
      expect(column.className).toContain('flex-col');
    });

    it('while the build is being set up says so in the header and draws no Expiry block', () => {
      show(<AppSurface {...surface({ starting: true, expiresAt: IN_6_DAYS_4_H })} />);
      const header = screen.getByTestId('app-surface-header');
      expect(within(header).getByText(copy.starting)).toBeTruthy();
      expect(within(header).getByRole('progressbar')).toBeTruthy();
      expect(screen.queryByTestId('app-surface-expiry')).toBeNull();
      expect(screen.queryByRole('time')).toBeNull();
      expect(screen.getByRole('region').getAttribute('aria-label')).toBe(copy.accessPlace);
    });

    it('names no kind of app, no early build and no place the code is kept', () => {
      const { container } = show(
        <AppSurface {...surface({ expiresAt: IN_6_DAYS_4_H, credit: OUT })} />,
      );
      const text = container.textContent ?? '';
      expect(text).not.toMatch(/internal tool|\bmvp\b|use[\s-]?case|用例|内部工具|使用场景/i);
      expect(text.toLowerCase()).not.toContain(['proto', 'type'].join(''));
      expect(text).not.toMatch(/repositor|仓库|原型/i);
      expect(text).not.toMatch(/sign in to keep|登录以保留/i);
    });
  });

  describe('the expired surface', () => {
    const shared = messages.expiredApp;
    const date = locale === 'en' ? 'Dec 24, 2026, 9:15 AM' : '2026年12月24日 09:15';

    it('draws the name with the Expired pill, then the expired block, and nothing of the live surface', () => {
      show(<AppSurface {...expiredSurface()} />);
      expect(screen.getAllByRole('heading').map((h) => [h.tagName, h.textContent])).toEqual([
        ['H1', 'Expense approvals'],
        ['H2', shared.heading],
      ]);
      const pill = screen.getByText(copy.expired.pill);
      const header = screen.getByRole('heading', { level: 1 }).parentElement as HTMLElement;
      expect(header.contains(pill)).toBe(true);
      expect(header.className).toContain('flex-wrap');
      expect(pill.className).toContain('bg-(--el-archived-pill-bg)');
      const column = screen.getByTestId('app-surface');
      expect([...column.children]).toEqual([header, screen.getByTestId('app-surface-expired')]);
      for (const gone of [
        'app-surface-header',
        'app-surface-credit',
        'app-surface-expiry',
        'app-surface-starting',
        'app-surface-access-place',
      ]) {
        expect(screen.queryByTestId(gone)).toBeNull();
      }
      expect(screen.queryByRole('progressbar')).toBeNull();
      expect(screen.queryByRole('region')).toBeNull();
      expect(screen.queryByRole('separator')).toBeNull();
      expect(screen.queryByRole('button')).toBeNull();
      expect(screen.queryByText(copy.expiry.keep)).toBeNull();
    });

    it('says when it expired in a time element, how long it was kept for and that it is not served', () => {
      viewerIn('UTC');
      show(<ExpiredBlock expired={expiredSurface().expired} />);
      const time = screen.getByRole('time');
      expect(time.getAttribute('datetime')).toBe(EXPIRED_AT.toISOString());
      expect(time.textContent).toBe(fill(copy.expired.moment, { date }));
      const duration = durationOf(shared.duration.days, 30);
      expect(screen.getByText(fill(copy.expired.body, { duration }))).toBeTruthy();
      expect(screen.getByText(copy.expired.noWayBack)).toBeTruthy();
      expect(document.body.textContent).not.toMatch(/\{|settings\.appSurface|expiredApp\./);
    });

    // 01:15Z on the 24th is still the 23rd in Los Angeles, so a UTC print has the date wrong too.
    const lateUtc = { at: new Date('2026-12-24T01:15:00.000Z'), keptForHours: 30 * 24 };
    const lateIn =
      locale === 'en'
        ? { utc: 'Dec 24, 2026, 1:15 AM', la: 'Dec 23, 2026, 5:15 PM' }
        : { utc: '2026年12月24日 01:15', la: '2026年12月23日 17:15' };

    it("prints the moment in the viewer's own time zone, not the app-wide UTC default", () => {
      viewerIn('America/Los_Angeles');
      show(<ExpiredBlock expired={lateUtc} />);
      const time = screen.getByRole('time');
      expect(time.textContent).toBe(fill(copy.expired.moment, { date: lateIn.la }));
      expect(time.getAttribute('datetime')).toBe(lateUtc.at.toISOString());
    });

    it("hydrates over the server's UTC text without a mismatch, then shows the viewer's zone", async () => {
      viewerIn('America/Los_Angeles');
      const ui = (
        <NextIntlClientProvider locale={locale} messages={messages} timeZone="UTC" now={NOW}>
          <ExpiredBlock expired={lateUtc} />
        </NextIntlClientProvider>
      );
      const container = document.createElement('div');
      container.innerHTML = renderToString(ui);
      const printed = () => container.querySelector('time')?.textContent;
      expect(printed()).toBe(fill(copy.expired.moment, { date: lateIn.utc }));

      const onRecoverableError = vi.fn();
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      let root: Root | undefined;
      await act(async () => {
        root = hydrateRoot(container, ui, { onRecoverableError });
      });
      expect(onRecoverableError).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
      expect(printed()).toBe(fill(copy.expired.moment, { date: lateIn.la }));
      await act(async () => root?.unmount());
    });

    it.each([
      [36, 'hours', 36],
      [24, 'days', 1],
      [1, 'hours', 1],
      [48, 'days', 2],
    ] as const)('kept for %i hours reads as %s', (hours, unit, n) => {
      show(<ExpiredBlock expired={expiredSurface(hours).expired} />);
      const duration = durationOf(shared.duration[unit], n);
      expect(screen.getByText(fill(copy.expired.body, { duration }))).toBeTruthy();
    });

    it('offers the two ways on as links in reading order, primary first, with the shipped focus ring', () => {
      show(<ExpiredBlock expired={expiredSurface().expired} />);
      const links = screen.getAllByRole('link');
      expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
        [shared.startAgain, ONBOARDING_ENTRY_PATH],
        [shared.choosePlan, CHOOSE_PLAN_HREF],
      ]);
      expect(CHOOSE_PLAN_HREF).toBe('/settings/organization/billing');
      expect(links[0]!.className).toContain('bg-(--el-accent)');
      expect(links[1]!.className).not.toContain('bg-(--el-accent)');
      for (const link of links) {
        expect(link.className).toContain('focus-visible:ring-(--focus-ring-color)');
        expect(link.hasAttribute('aria-disabled')).toBe(false);
      }
    });

    it('announces the status as text, with the clock glyph hidden and no muted or faint ink', () => {
      const { container } = show(<AppSurface {...expiredSurface()} />);
      expect(screen.getByText(copy.expired.pill).textContent).toBe(copy.expired.pill);
      const glyph = container.querySelector('svg');
      expect(glyph?.getAttribute('aria-hidden')).toBe('true');
      expect(container.innerHTML).not.toMatch(/--el-text-(muted|faint)/);
      expect(container.innerHTML).not.toMatch(/animate-/);
    });

    it('names no kind of app, no early build and no place the code is kept', () => {
      const { container } = show(<AppSurface {...expiredSurface(36)} />);
      const text = container.textContent ?? '';
      expect(text).not.toMatch(/internal tool|\bmvp\b|use[\s-]?case|用例|内部工具|使用场景/i);
      expect(text.toLowerCase()).not.toContain(['proto', 'type'].join(''));
      expect(text).not.toMatch(/repositor|仓库|原型/i);
    });
  });

  describe('the credit block', () => {
    it('prints the figures and carries them on a progressbar named for them', () => {
      show(<CreditBlock credit={credit()} />);
      const value = fill(copy.credit.value, { spent: 212, cap: 600, percent: 35 });
      expect(screen.getByText(copy.credit.label)).toBeTruthy();
      expect(screen.getByText(value)).toBeTruthy();
      const meter = screen.getByRole('progressbar');
      expect(meter.getAttribute('aria-valuemin')).toBe('0');
      expect(meter.getAttribute('aria-valuemax')).toBe('600');
      expect(meter.getAttribute('aria-valuenow')).toBe('212');
      const named = (meter.getAttribute('aria-labelledby') ?? '')
        .split(' ')
        .map((id) => document.getElementById(id)?.textContent);
      expect(named).toEqual([copy.credit.label, value]);
      expect((meter.firstElementChild as HTMLElement).className).toContain('bg-(--el-accent)');
      expect((meter.firstElementChild as HTMLElement).style.width).toBe('35%');
      expect(screen.getByText(copy.credit.source.free)).toBeTruthy();
      expect(screen.queryByText(copy.meter.near)).toBeNull();
      expect(screen.queryByText(copy.meter.out)).toBeNull();
      expect(screen.queryByText(copy.meter.outLineFree)).toBeNull();
    });

    it('near the budget takes the warning fill, the Near limit pill and its line', () => {
      show(<CreditBlock credit={{ ...NEAR, nearLimitPercent: 75 }} />);
      const fillBar = screen.getByRole('progressbar').firstElementChild as HTMLElement;
      expect(fillBar.className).toContain('bg-(--el-warning)');
      expect(screen.getByText(copy.meter.near).className).toContain('bg-(--el-tint-peach)');
      // The threshold is the DTO's, not a number written here.
      expect(screen.getByText(fill(copy.meter.nearLine, { percent: 75 }))).toBeTruthy();
      expect(screen.queryByText(copy.meter.out)).toBeNull();
    });

    it('at the cap takes the danger fill, the Limit reached pill and its line', () => {
      show(<CreditBlock credit={OUT} />);
      const fillBar = screen.getByRole('progressbar').firstElementChild as HTMLElement;
      expect(fillBar.className).toContain('bg-(--el-danger)');
      expect(fillBar.style.width).toBe('100%');
      expect(screen.getByText(copy.meter.out).className).toContain('bg-(--el-tint-rose)');
      const line = screen.getByText(copy.meter.outLineFree);
      expect(line.className).toContain('text-(--el-danger-on-surface)');
      expect(screen.queryByText(copy.meter.near)).toBeNull();
    });

    it('over the cap keeps the meter full and prints the overspend', () => {
      show(
        <CreditBlock credit={credit({ spent: 390, cap: 300, percent: 130, band: 'reached' })} />,
      );
      const meter = screen.getByRole('progressbar');
      expect(meter.getAttribute('aria-valuenow')).toBe('300');
      expect((meter.firstElementChild as HTMLElement).style.width).toBe('100%');
      expect(
        screen.getByText(fill(copy.credit.value, { spent: 390, cap: 300, percent: 130 })),
      ).toBeTruthy();
    });

    it('with no cap draws the label, the credits spent and whose credits they are, and no meter', () => {
      show(<CreditBlock credit={{ ...NO_CAP, band: 'reached' }} />);
      expect(screen.getByText(copy.credit.label)).toBeTruthy();
      expect(screen.getByText(fill(copy.credit.spentOnly, { spent: '1,080' }))).toBeTruthy();
      expect(screen.getByText(copy.credit.source.organisation)).toBeTruthy();
      expect(screen.queryByRole('progressbar')).toBeNull();
      expect(screen.queryByText(/%/)).toBeNull();
      expect(screen.queryByText(copy.meter.out)).toBeNull();
      expect(screen.queryByText(copy.meter.outLineFree)).toBeNull();
      expect(screen.queryByText(copy.credit.source.free)).toBeNull();
    });
  });

  describe('the expiry block', () => {
    it('reads as text in a time element carrying the instant, with what happens and the way to keep it', () => {
      show(<ExpiryBlock expiresAt={IN_6_DAYS_4_H} />);
      const time = screen.getByRole('time');
      expect(time.getAttribute('datetime')).toBe(IN_6_DAYS_4_H.toISOString());
      const phrase = locale === 'en' ? '6 days 4 hr' : '6天4小时';
      expect(time.textContent).toBe(fill(copy.expiry.label, { time: phrase }));
      expect(screen.getByText(copy.expiry.end)).toBeTruthy();
      const keep = screen.getByRole('link', { name: copy.expiry.keep });
      // Plan and billing settings, where a plan is chosen: the destination the expired page's
      // own Choose a plan action reads from the same constant (MOTIR-13596). Never `/plans`,
      // which is the planning Plans room.
      expect(keep.getAttribute('href')).toBe(CHOOSE_PLAN_HREF);
      expect(CHOOSE_PLAN_HREF).toBe('/settings/organization/billing');
      expect(keep.className).toContain('focus-visible:ring-(--focus-ring-color)');
      expect(screen.queryByRole('button')).toBeNull();
    });

    it('counts hours and minutes in the last day, and never below nothing', () => {
      show(<ExpiryBlock expiresAt={new Date(NOW.getTime() + 23 * HOUR + 41 * 60_000)} />);
      const phrase = locale === 'en' ? '23 hr 41 min' : '23小时41分钟';
      expect(screen.getByRole('time').textContent).toBe(fill(copy.expiry.label, { time: phrase }));
      cleanup();
      show(<ExpiryBlock expiresAt={new Date(NOW.getTime() - HOUR)} />);
      expect(screen.getByRole('time').textContent).toMatch(/0/);
    });
  });

  describe('the Access place', () => {
    it('is one labelled region holding the Access heading and the Access setting', async () => {
      const read = { access: 'members_only', editable: true };
      vi.stubGlobal('fetch', async () => new Response(JSON.stringify(read)));
      show(<AccessPlace {...PLACE} />);
      const place = screen.getByRole('region', { name: copy.accessPlace });
      expect(place.hasAttribute('tabindex')).toBe(false);
      expect(within(place).getByRole('heading', { level: 2 }).textContent).toBe(
        copy.access.heading,
      );
      const group = await within(place).findByRole('radiogroup', { name: copy.access.heading });
      expect(within(group).getAllByRole('radio')).toHaveLength(2);
      expect(screen.getAllByRole('radio')).toHaveLength(2);
    });
  });

  describe('the states that replace the surface', () => {
    it('loading is a busy container of static blocks with a status line and no content', () => {
      const { container } = show(<AppSurfaceSkeleton />);
      expect(screen.getByRole('status').textContent).toBe(copy.loading);
      expect(screen.getByTestId('app-surface-loading').getAttribute('aria-busy')).toBe('true');
      for (const role of ['heading', 'progressbar', 'region', 'alert', 'link', 'button']) {
        expect(screen.queryByRole(role)).toBeNull();
      }
      expect(container.innerHTML).not.toMatch(/animate-/);
      expect(screen.queryByText(copy.notFound.title)).toBeNull();
    });

    it('the read error is an alert that keeps the name as the heading, with no header card or place', () => {
      show(<AppSurfaceError name="Expense approvals" />);
      const alert = screen.getByRole('alert');
      expect(within(alert).getByText(copy.readError.title)).toBeTruthy();
      expect(within(alert).getByText(copy.readError.body)).toBeTruthy();
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Expense approvals');
      for (const gone of ['app-surface-header', 'app-surface-credit', 'app-surface-access-place']) {
        expect(screen.queryByTestId(gone)).toBeNull();
      }
      expect(screen.queryByRole('region')).toBeNull();
      expect(screen.queryByText(copy.notFound.title)).toBeNull();
    });

    it('Try again reads the server section again, with no page reload', () => {
      show(<AppSurfaceError name="Expense approvals" />);
      fireEvent.click(screen.getByRole('button', { name: copy.readError.retry }));
      expect(stubs.refresh).toHaveBeenCalledTimes(1);
    });

    it.each([[undefined], [null], ['']])(
      'the read error with no name (%s) is the alert alone',
      (name) => {
        show(<AppSurfaceError name={name} />);
        expect(screen.getByRole('alert')).toBeTruthy();
        expect(screen.queryByRole('heading', { level: 1 })).toBeNull();
      },
    );

    it('not found is the settings not-found shape with a link back to a room that opens', () => {
      show(<AppSurfaceNotFound backHref="/settings/project/project-type" />);
      const card = screen.getByTestId('app-surface-not-found');
      expect(within(card).getByText(copy.notFound.title)).toBeTruthy();
      expect(within(card).getByText(copy.notFound.body)).toBeTruthy();
      const back = within(card).getByRole('link', { name: copy.notFound.back });
      expect(back.getAttribute('href')).toBe('/settings/project/project-type');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByRole('region')).toBeNull();
    });

    it.each([[undefined], [null]])(
      'not found with no room to offer (%s) draws no link',
      (backHref) => {
        show(<AppSurfaceNotFound backHref={backHref} />);
        expect(screen.getByText(copy.notFound.title)).toBeTruthy();
        expect(screen.queryByRole('link')).toBeNull();
      },
    );
  });
});

describe('the remaining time', () => {
  const MIN = 60_000;
  it.each([
    [
      (6 * 24 + 4) * HOUR,
      [
        ['day', 6],
        ['hour', 4],
      ],
    ],
    [6 * 24 * HOUR, [['day', 6]]],
    [24 * HOUR + 30 * MIN, [['day', 1]]],
    [
      23 * HOUR + 41 * MIN,
      [
        ['hour', 23],
        ['minute', 41],
      ],
    ],
    [2 * HOUR, [['hour', 2]]],
    [41 * MIN + 59_000, [['minute', 41]]],
    [30_000, [['minute', 0]]],
    [0, [['minute', 0]]],
    [-5 * HOUR, [['minute', 0]]],
  ])('%i ms left reads %j', (ms, parts) => {
    expect(remainingParts(ms)).toEqual(parts);
  });
});

describe('the component sources', () => {
  const sources = readdirSync(COMPONENTS).map(
    (file) => [file, readFileSync(join(COMPONENTS, file), 'utf8')] as const,
  );

  it('are the ten components', () => {
    expect(sources.map(([file]) => file).sort()).toEqual([
      'AccessBadge.tsx',
      'AccessPlace.tsx',
      'AppSurface.tsx',
      'AppSurfaceError.tsx',
      'AppSurfaceNotFound.tsx',
      'AppSurfaceSkeleton.tsx',
      'CreditBlock.tsx',
      'ExpiredBlock.tsx',
      'ExpiryBlock.tsx',
      'MakePublicConfirmation.tsx',
    ]);
  });

  it.each(sources)('%s draws no colour literal and no palette class', (_file, text) => {
    expect(text).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(text).not.toMatch(/\b(rgb|rgba|hsl|hsla|oklch)\(/);
    expect(text).not.toMatch(/\b(bg|text|border|ring|fill|stroke)-[a-z]+-\d{2,3}\b/);
    expect(text).not.toMatch(/--color-/);
  });

  it.each(sources)('%s fetches nothing and writes nothing', (_file, text) => {
    expect(text).not.toMatch(/@\/lib\/(services|repositories|db|gateway)\b/);
    expect(text).not.toMatch(/\bfetch\(|['"]use server['"]|\/api\//);
  });

  it.each(sources)('%s hard-codes no copy', (_file, text) => {
    const jsxText = [...text.matchAll(/>\s*([A-Za-z][^<>{}]*?)\s*</g)].map((m) => m[1]);
    expect(jsxText).toEqual([]);
    expect(text).not.toMatch(/aria-label="/);
  });
});
