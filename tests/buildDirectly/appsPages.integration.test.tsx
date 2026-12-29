// MOTIR-13280 — the build page and the built app's page over rows the shipped writers left
// in real Postgres, rendered to HTML with every child of the page run.
//
// Mocked, as `tests/pages/pagesServerPages.test.tsx` does: the session, the active project
// and the Next calls only a request can honour. The translator is the REAL catalogue in
// both languages, and an unresolved key throws.
import type { ReactNode } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectDTO } from '@/lib/dto/projects';

class NotFound extends Error {}
class Redirect extends Error {
  constructor(readonly to: string) {
    super(`REDIRECT:${to}`);
  }
}
interface Reader {
  userId: string;
  workspaceId: string;
  projectId: string;
  project: ProjectDTO;
}
const reader = vi.hoisted(() => ({ current: null as Reader | null }));
vi.mock('@/lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth')>()),
  getSession: async () =>
    reader.current ? { user: { id: reader.current.userId, name: 'Reader' } } : null,
}));
vi.mock('@/lib/projects', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/projects')>()),
  getActiveProject: async () => reader.current,
}));
vi.mock('next/headers', () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
}));
vi.mock('next/navigation', async () => ({
  ...(await import('../helpers/serverPageHarness')).navigationHooks(),
  notFound: () => {
    throw new NotFound('NEXT_NOT_FOUND');
  },
  redirect: (to: string) => {
    throw new Redirect(to);
  },
}));
vi.mock('next-intl/server', async () => ({
  getTranslations: (await import('../helpers/serverPageHarness')).serverTranslations,
}));

import BuildPage from '@/app/(authed)/apps/page';
import BuiltAppPage from '@/app/(authed)/apps/[buildId]/page';
import { makePlanAction, tryAgainAction } from '@/app/(authed)/apps/_actions';
import { db } from '@/lib/db';
import * as appKeyClient from '@/lib/gateway/appKeyClient';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import { BUILD_PAGE_PATH, buildPathDestination } from '@/lib/onboarding/buildPath';
import { hostedApplicationService } from '@/lib/services/hostedApplicationService';
import { projectsService } from '@/lib/services/projectsService';
import en from '@/messages/en.json';
import zh from '@/messages/zh.json';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { renderToHtml } from '../helpers/serverPageHarness';
import { countRows, seedBuildProject, writeLaunch, type BuildOwner } from './buildProgressFixtures';

const CATALOGUES = { en, zh };
type Locale = keyof typeof CATALOGUES;

let regular: BuildOwner;
let mine: BuildOwner;

beforeEach(async () => {
  await truncateAuthTables();
  vi.restoreAllMocks();
  regular = await makeWorkItemFixture({ name: 'Acme', identifier: 'REG' });
  await adminDb.publicAddress.create({
    data: {
      workspaceId: regular.workspaceId,
      hostname: 'acme.motir.site',
      kind: 'workspace_subdomain',
      status: 'active',
    },
  });
  mine = await seedBuildProject(regular, 'BLD');
  await open(mine);
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** Make `o`'s project the reader's active one. */
async function open(o: BuildOwner) {
  await projectsService.setActiveProject({
    userId: o.ownerId,
    workspaceId: o.workspaceId,
    projectId: o.projectId,
  });
  const project = await projectsService.getActiveProject(o.ownerId, o.workspaceId);
  reader.current = {
    userId: o.ownerId,
    workspaceId: o.workspaceId,
    projectId: o.projectId,
    project: project!,
  };
}

const SCRIPT_END = '</script>';

/** The page's whole HTML in one language; a key the catalogue lacks fails the render. */
async function html(page: ReactNode, locale: Locale = 'en'): Promise<string> {
  const markup = await renderToHtml(
    <NextIntlClientProvider
      locale={locale}
      messages={CATALOGUES[locale]}
      timeZone="UTC"
      now={new Date()}
      onError={(error) => {
        throw error;
      }}
    >
      {page}
    </NextIntlClientProvider>,
  );
  // The settled page only: React streams it after the fallback it replaces, with a script
  // to swap them. It separates neighbouring text with comments and escapes apostrophes.
  const settled = markup.indexOf('<div hidden id="S:');
  const [first, ...scripts] = markup.slice(Math.max(0, settled)).split('<script');
  return [first, ...scripts.map((part) => part.slice(part.indexOf(SCRIPT_END) + SCRIPT_END.length))]
    .join('')
    .replaceAll('<!-- -->', '')
    .replaceAll('&#x27;', "'");
}
const buildPage = async (locale?: Locale) => html(await BuildPage(), locale);
const appPage = async (buildId: string, locale?: Locale) =>
  html(await BuiltAppPage({ params: Promise.resolve({ buildId }) }), locale);

/** `[stage, mark, is current]` for each row, in the order drawn. */
function rows(markup: string): [string, string, boolean][] {
  return [...markup.matchAll(/<li [^>]*data-stage="[^>]*>/g)].map(([tag]) => [
    /data-stage="([^"]*)"/.exec(tag)![1]!,
    /data-mark="([^"]*)"/.exec(tag)![1]!,
    tag.includes('aria-current="step"'),
  ]);
}
const heading = (markup: string) => /<h1[^>]*>([^<]*)<\/h1>/.exec(markup)?.[1];
/** What a reader sees: no tag, and none of the time, which moves between two renders. */
const words = (markup: string) =>
  markup.replace(/(role="timer"[^>]*>)[^<]*/g, '$1').replace(/<[^>]*>/g, '\n');

/** The hosted app of a repository, at its address. */
async function host(repositoryId: string): Promise<string> {
  await adminDb.projectRepo.update({
    where: { id: repositoryId },
    data: { seedSource: 'initialised', state: 'created', hostingTarget: 'fly' },
  });
  const app = await hostedApplicationService.ensureApplication(repositoryId);
  expect(app.productionAddress).toMatch(/--acme\.motir\.site$/);
  return app.productionAddress!;
}

const REACHED = GENERATION_STAGES.slice(0, 3);

describe('the build page over stored rows', () => {
  it('draws the five stages and the deploy in order from the events the job’s recorder stored', async () => {
    await writeLaunch(mine, { stages: REACHED });
    const markup = await buildPage();
    expect(rows(markup)).toEqual([
      ['reading_idea', 'done', false],
      ['designing_domain', 'done', false],
      ['writing_schema', 'inProgress', true],
      ['writing_screens', 'waiting', false],
      ['finishing', 'waiting', false],
      ['deploy', 'waiting', false],
    ]);
    expect(heading(markup)).toBe(en.apps.progress.stage.writing_schema);
  });

  it('is starting before the first event', async () => {
    await writeLaunch(mine);
    const markup = await buildPage();
    expect(heading(markup)).toBe(en.apps.progress.starting);
    expect(rows(markup).map(([, mark]) => mark)).toEqual(Array(6).fill('waiting'));
  });

  it('shows the same progress when it is opened again, and writes nothing', async () => {
    await writeLaunch(mine, { stages: REACHED });
    const before = await countRows();
    const [first, second] = [await buildPage(), await buildPage()];
    expect(rows(second)).toEqual(rows(first));
    expect(words(second)).toBe(words(first));
    expect(await countRows()).toEqual(before);
  });

  it('shows only the active project’s own build', async () => {
    const other = await seedBuildProject(regular, 'OTH');
    await writeLaunch(other, { stages: GENERATION_STAGES });
    expect(heading(await buildPage())).toBe(en.apps.progress.starting);
    await writeLaunch(mine, { stages: GENERATION_STAGES.slice(0, 1) });
    expect(heading(await buildPage())).toBe(en.apps.progress.stage.reading_idea);
  });

  it('opens the build’s own app once the job succeeded', async () => {
    const { buildId, repositoryId } = await writeLaunch(mine, {
      stages: GENERATION_STAGES,
      job: { status: 'succeeded', endedAt: new Date() },
    });
    const address = await host(repositoryId);
    const app = await adminDb.hostedApplication.findFirstOrThrow();
    const at = { workspaceId: mine.workspaceId, commitSha: 'a'.repeat(40) };
    const release = await adminDb.hostedRelease.create({
      data: { ...at, applicationId: app.id, state: 'live', cause: 'direct_build' },
    });
    await adminDb.hostedApplication.update({
      where: { id: app.id },
      data: { currentReleaseId: release.id },
    });
    await adminDb.directDeploy.create({
      data: {
        ...at,
        projectRepositoryId: repositoryId,
        buildRecordId: buildId,
        requestedByUserId: mine.ownerId,
        state: 'online',
      },
    });
    const markup = await buildPage();
    expect(heading(markup)).toBe(en.apps.deploy.heading.online);
    expect(rows(markup).map(([, mark]) => mark)).toEqual(Array(6).fill('done'));
    expect(markup).toContain(`href="${builtAppPageHref(buildId)}"`);
    expect(markup).toContain(`https://${address}`);
  });

  it('says in words why a launch failed, with no spinner and no success', async () => {
    const failureMessage = 'The code host refused the repository.';
    await writeLaunch(mine, { job: null, failure: { failureCode: 'refused', failureMessage } });
    const markup = await buildPage();
    expect(heading(markup)).toBe(en.apps.stopped.launchFailed);
    expect(markup).toContain(en.apps.stopped.reason.replace('{reason}', failureMessage));
    expect(markup).not.toContain('animate-');
    for (const claim of [en.apps.progress.starting, en.apps.deploy.heading.online]) {
      expect(markup).not.toContain(claim);
    }
  });

  it('is not found in a regular project', async () => {
    await writeLaunch(regular, { stages: REACHED });
    await open(regular);
    await expect(BuildPage()).rejects.toBeInstanceOf(NotFound);
  });
});

describe('the built app’s page over stored rows', () => {
  it.each([
    ['a build-directly project', () => mine],
    ['a regular project', () => regular],
  ])('frames the running app, alone, in %s', async (_kind, owner) => {
    const { buildId, repositoryId } = await writeLaunch(owner());
    const address = await host(repositoryId);
    await open(owner());
    const markup = await appPage(buildId);
    const copy = en.apps.appPage;
    expect(markup).toContain(`aria-label="${copy.frameRegionName}"`);
    expect(markup).toContain(`href="https://${address}"`);
    // Every line on the page belongs to the frame.
    const seen = new Set(
      words(markup)
        .split('\n')
        .filter((line) => line.trim() !== ''),
    );
    expect([...seen].sort()).toEqual(
      [
        copy.addressLabel,
        address,
        copy.reload,
        copy.openInNewTab,
        copy.opening.replace('{address}', address),
      ].sort(),
    );
    expect(markup).not.toContain('<h1');
  });

  it('is not found for another project’s build, and reads no address for it', async () => {
    const other = await seedBuildProject(regular, 'OTH');
    const { buildId } = await writeLaunch(other);
    const read = vi.spyOn(hostedApplicationService, 'getApplicationForRepository');
    await expect(appPage(buildId)).rejects.toBeInstanceOf(NotFound);
    expect(read).not.toHaveBeenCalled();
    await open(other);
    expect(await appPage(buildId)).toContain(en.apps.appPage.frameRegionName);
  });
});

describe('both languages', () => {
  /** Every value of a catalogue's `apps` group, as a pattern its rendered form matches. */
  function patterns(locale: Locale): RegExp[] {
    const out: RegExp[] = [];
    const visit = (node: unknown) => {
      if (typeof node === 'object' && node !== null) return Object.values(node).forEach(visit);
      const literal = String(node).split(/\{[^}]*\}/);
      out.push(
        new RegExp(`^${literal.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.+')}$`),
      );
    };
    visit(CATALOGUES[locale].apps);
    return out;
  }

  it.each(['en', 'zh'] as const)(
    'every sentence either page draws is the %s catalogue’s',
    async (locale) => {
      const known = patterns(locale);
      const { buildId } = await writeLaunch(mine, {
        stages: REACHED,
        job: { status: 'failed', reason: 'The code writer gave up.', endedAt: new Date() },
      });
      for (const markup of [await buildPage(locale), await appPage(buildId, locale)]) {
        const lines = words(markup)
          .split('\n')
          .filter((line) => line.trim() !== '');
        expect(lines.length).toBeGreaterThan(2);
        expect(lines.filter((line) => !known.some((pattern) => pattern.test(line)))).toEqual([]);
      }
    },
  );
});

describe('the ways on', () => {
  it('Try again records a pick, creates nothing, and goes to the launch path', async () => {
    const { choiceId } = await writeLaunch(mine, { idea: 'Approve team expenses' });
    const mint = vi.spyOn(appKeyClient, 'mintGatewayAppKey');
    const counts = async () => ({
      ...(await countRows()),
      direct: await adminDb.project.count({ where: { kind: 'build_directly' } }),
    });
    const before = await counts();
    const left = await tryAgainAction().catch((error: unknown) => error);
    expect(left).toBeInstanceOf(Redirect);
    const fresh = await adminDb.onboardingChoice.findFirstOrThrow({
      where: { id: { not: choiceId } },
    });
    expect((left as Redirect).to).toBe(`/onboarding/build/${fresh.id}`);
    expect(fresh).toMatchObject({
      ideaText: 'Approve team expenses',
      choice: 'build_directly',
      projectId: null,
    });
    expect(await counts()).toEqual(before);
    expect(mint).not.toHaveBeenCalled();
  });

  it('Make a plan takes the same idea to discovery in a new regular project', async () => {
    await writeLaunch(mine, { idea: 'Approve team expenses' });
    const direct = { where: { kind: 'build_directly' as const } };
    const before = await adminDb.project.count(direct);
    await expect(makePlanAction()).rejects.toMatchObject({ to: '/onboarding/discovery' });
    expect(await adminDb.project.count(direct)).toBe(before);
    const active = await projectsService.getActiveProject(mine.ownerId, mine.workspaceId);
    expect(active).toMatchObject({ kind: 'regular' });
    expect([mine.projectId, regular.projectId]).not.toContain(active!.id);
  });
});

describe('where a launch lands', () => {
  const failed = (projectId: string | null) =>
    ({
      outcome: 'failed',
      projectId,
      failureCode: 'x',
      failureMessage: 'y',
      entrance: 'onboarding_choice',
    }) as const;

  it('is the build page for every outcome that produced a project, and the entrance otherwise', () => {
    const to = (result: Parameters<typeof buildPathDestination>[0]) =>
      buildPathDestination(result, true, 'c1');
    const running = { outcome: 'in_progress', entrance: 'onboarding_choice' } as const;
    expect(to({ outcome: 'launched', projectId: 'p', repositoryId: 'r', jobId: 'j' })).toBe(
      BUILD_PAGE_PATH,
    );
    expect(to(failed('p'))).toBe(BUILD_PAGE_PATH);
    expect(to({ ...running, projectId: 'p' })).toBe(BUILD_PAGE_PATH);
    expect(
      to({
        outcome: 'refused',
        choiceId: 'c1',
        code: 'no_credit',
        message: 'm',
        entrance: 'onboarding_choice',
      }),
    ).toBe('/onboarding?blocked=c1');
    expect(to(failed(null))).toBe('/onboarding');
    expect(to({ ...running, projectId: null })).toBe('/onboarding');
  });
});
