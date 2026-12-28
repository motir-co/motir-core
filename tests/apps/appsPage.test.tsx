// @vitest-environment happy-dom
// MOTIR-13277 — the build page with its reads stubbed: the kind gate, what each read hands
// the view, and the loading and read-error faces.
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, screen } from '@testing-library/react';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import en from '@/messages/en.json';
import { buildReading } from '../helpers/buildReading';
import { holdFramePages } from '../helpers/holdFramePages';
import { renderWithIntl } from '../helpers/renderWithIntl';

const stubs = vi.hoisted(() => ({
  kind: 'build_directly',
  refresh: vi.fn(),
  readProjectBuild: vi.fn(),
  readJobProgress: vi.fn(),
  readCurrentChangeRun: vi.fn(),
  getFirstBuildDeploy: vi.fn(),
  getApplication: vi.fn(),
  getChoice: vi.fn(),
  canDeploy: vi.fn(),
  canCreate: vi.fn(),
}));
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  notFound: () => {
    throw new Error('NEXT_HTTP_ERROR_FALLBACK;404');
  },
  useRouter: () => ({ refresh: stubs.refresh }),
}));
vi.mock('@/lib/pages/projectPageContext', () => ({
  memberPageContext: async () => ({ project: { kind: stubs.kind } }),
  pageScope: () => ({ projectId: 'project-1', workspaceId: 'workspace-1', userId: 'user-1' }),
}));
vi.mock('@/app/(authed)/apps/_actions', () => ({
  tryAgainAction: vi.fn(),
  makePlanAction: vi.fn(),
  retryDeployAction: vi.fn(),
}));
vi.mock('@/lib/services/directBuildDeployService', () => ({
  directBuildDeployService: { getFirstBuildDeploy: stubs.getFirstBuildDeploy },
}));
vi.mock('@/lib/services/hostedApplicationService', () => ({
  hostedApplicationService: { getApplicationForRepository: stubs.getApplication },
}));
vi.mock('@/lib/services/onboardingChoiceService', () => ({
  onboardingChoiceService: { getChoice: stubs.getChoice },
}));
vi.mock('@/lib/services/projectsService', () => ({
  projectsService: { canOfferCreateProject: stubs.canCreate },
}));
vi.mock('@/lib/services/projectAccessService', () => ({
  projectAccessService: { canActorDeployApp: stubs.canDeploy },
}));
vi.mock('@/lib/services/buildProgressService', () => ({
  buildProgressService: {
    readProjectBuild: stubs.readProjectBuild,
    readJobProgress: stubs.readJobProgress,
    readCurrentChangeRun: stubs.readCurrentChangeRun,
  },
}));

import BuildPage from '@/app/(authed)/apps/page';
import { ProjectBuild } from '@/app/(authed)/apps/_components/ProjectBuild';

const scope = { workspaceId: 'workspace-1' };
const actor = { ...scope, userId: 'user-1' };
const build = {
  id: 'build-1',
  choiceId: 'choice-1',
  repositoryId: 'repository-1',
  expiredAt: null as Date | null,
  releaseStartedAt: null,
  generationJobId: 'job-1',
  outcome: 'launched',
  failureMessage: null,
};

const deploy = {
  id: 'deploy-1',
  state: 'failed',
  failureReason: 'release_failed',
  failureDetail: 'exit 137 in acme/web',
};
/** The first build's deploy, with nothing after it. */
const only = (over = {}) => ({ deploy: { ...deploy, ...over }, later: null });

beforeEach(() => {
  vi.resetAllMocks();
  holdFramePages();
  stubs.kind = 'build_directly';
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', () => new Promise(() => {}));
  stubs.readProjectBuild.mockResolvedValue(build);
  stubs.readJobProgress.mockResolvedValue(buildReading(2));
  stubs.getFirstBuildDeploy.mockResolvedValue(null);
  stubs.readCurrentChangeRun.mockResolvedValue(null);
  stubs.getApplication.mockResolvedValue(null);
  stubs.getChoice.mockResolvedValue({ ideaText: 'A booking page' });
  stubs.canDeploy.mockResolvedValue(true);
  stubs.canCreate.mockResolvedValue(true);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const show = async () => renderWithIntl(await ProjectBuild({ projectId: 'project-1', ...actor }));

describe('the gate', () => {
  it('answers not-found in a regular project, before any read', async () => {
    stubs.kind = 'regular';
    await expect(BuildPage()).rejects.toThrow('404');
    expect(stubs.readProjectBuild).not.toHaveBeenCalled();
  });

  it('streams the project’s build over the skeleton: a title block and six rows', async () => {
    const boundary = (await BuildPage()) as ReactElement<{
      fallback: ReactElement;
      children: ReactElement;
    }>;
    expect(boundary.props.children.props).toEqual({ projectId: 'project-1', ...actor });
    const { container } = renderWithIntl(boundary.props.fallback);
    expect(screen.getByTestId('build-page').getAttribute('aria-busy')).toBe('true');
    expect(container.querySelectorAll('[data-skeleton-title]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-skeleton-row]')).toHaveLength(6);
    expect(container.textContent).toBe('');
  });
});

describe('the build', () => {
  it('is read for the active project, and its job’s stored stages are the first paint', async () => {
    await show();
    expect(stubs.readProjectBuild).toHaveBeenCalledWith('project-1', scope);
    expect(stubs.readJobProgress).toHaveBeenCalledWith('job-1', 'project-1', scope);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      en.apps.progress.stage.designing_domain,
    );
    expect(screen.getByTestId('build-page').hasAttribute('aria-busy')).toBe(false);
  });

  it('opens the app of the project’s own build record', async () => {
    stubs.readJobProgress.mockResolvedValue(buildReading(5, { state: 'succeeded' }));
    stubs.getFirstBuildDeploy.mockResolvedValue(only({ state: 'online' }));
    stubs.getApplication.mockResolvedValue({
      currentRelease: { id: 'release-1' },
      productionAddress: 'app.motir.e2e',
    });
    await show();
    expect(screen.getByRole('link', { name: en.apps.progress.openApp }).getAttribute('href')).toBe(
      builtAppPageHref('build-1'),
    );
    expect(screen.getAllByText('app.motir.e2e')).toHaveLength(2);
    expect(stubs.getApplication).toHaveBeenCalledWith('workspace-1', 'repository-1');
    // The FIRST BUILD's own deploy, and the app's current change for the first paint.
    expect(stubs.getFirstBuildDeploy).toHaveBeenCalledWith('project-1', actor);
    expect(stubs.readCurrentChangeRun).toHaveBeenCalledWith('project-1', actor);
  });

  it('shows the idea it was built from', async () => {
    await show();
    expect(screen.getByText('“A booking page”')).toBeTruthy();
    expect(stubs.getChoice).toHaveBeenCalledWith('choice-1', actor);
  });

  it.each([
    [true, true],
    [false, false],
  ])('offers Try again by the deploy permission alone: %s', async (canDeploy, offered) => {
    stubs.readJobProgress.mockResolvedValue(buildReading(5, { state: 'succeeded' }));
    stubs.getFirstBuildDeploy.mockResolvedValue(only());
    stubs.canDeploy.mockResolvedValue(canDeploy);
    await show();
    expect(stubs.canDeploy).toHaveBeenCalledWith('workspace-1', actor);
    expect(screen.queryByRole('button', { name: en.apps.deploy.tryAgain }) !== null).toBe(offered);
    // The stored detail is never on the page.
    expect(document.body.innerHTML).not.toContain(deploy.failureDetail);
  });

  it('reads as online once a later change went online, whatever its first deploy came to', async () => {
    stubs.readJobProgress.mockResolvedValue(buildReading(5, { state: 'succeeded' }));
    stubs.getFirstBuildDeploy.mockResolvedValue({ deploy, later: 'online' });
    stubs.getApplication.mockResolvedValue({
      currentRelease: { id: 'release-2' },
      productionAddress: 'app.motir.e2e',
    });
    await show();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(
      en.apps.deploy.heading.online,
    );
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: en.apps.deploy.tryAgain })).toBeNull();
  });

  it.each([true, false])('offers the ways on from a stop by that answer alone: %s', async (may) => {
    stubs.readJobProgress.mockResolvedValue(buildReading(4, { state: 'failed' }));
    stubs.canCreate.mockResolvedValue(may);
    await show();
    expect(stubs.canCreate).toHaveBeenCalledWith('user-1', 'workspace-1');
    expect(screen.queryAllByRole('button')).toHaveLength(may ? 2 : 0);
    expect(screen.queryByText(en.shell.project.whoCanCreate) === null).toBe(may);
  });

  it('keeps an expired app’s address, where its visitors read that it has expired', async () => {
    stubs.readProjectBuild.mockResolvedValue({ ...build, expiredAt: new Date() });
    stubs.readJobProgress.mockResolvedValue(buildReading(5, { state: 'succeeded' }));
    stubs.getFirstBuildDeploy.mockResolvedValue(only({ state: 'online' }));
    stubs.getApplication.mockResolvedValue({
      currentRelease: null,
      productionAddress: 'app.motir.e2e',
    });
    await show();
    expect(screen.getAllByText('app.motir.e2e').length).toBeGreaterThan(0);
  });

  it.each([
    ['no build is recorded yet', null],
    ['the build names no job yet', { ...build, generationJobId: null, outcome: 'launching' }],
  ])('is starting while %s', async (_name, row) => {
    stubs.readProjectBuild.mockResolvedValue(row);
    await show();
    expect(screen.getByRole('heading').textContent).toBe(en.apps.progress.starting);
    expect(stubs.readJobProgress).not.toHaveBeenCalled();
  });

  it.each([
    'readProjectBuild',
    'readJobProgress',
    'getFirstBuildDeploy',
    'readCurrentChangeRun',
    'getApplication',
    'canDeploy',
    'canCreate',
  ] as const)(
    'shows the read error, not an empty or a starting page, when %s throws',
    async (read) => {
      stubs[read].mockRejectedValue(new Error('db down'));
      await show();
      expect(screen.getByText(en.apps.readError.title)).toBeTruthy();
      expect(screen.getByText(en.apps.readError.body)).toBeTruthy();
      expect(screen.queryByText(en.apps.progress.starting)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: en.apps.readError.retry }));
      expect(stubs.refresh).toHaveBeenCalledTimes(1);
    },
  );
});
