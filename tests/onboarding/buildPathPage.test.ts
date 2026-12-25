import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BuildLaunchChoiceNotFoundError,
  BuildLaunchNotBuildDirectlyError,
} from '@/lib/buildDirectly/errors';
import { WorkspacePermissionDeniedError } from '@/lib/workspaces/errors';

class RedirectSignal extends Error {
  constructor(public to: string) {
    super(`REDIRECT:${to}`);
  }
}
class NotFoundSignal extends Error {}
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new RedirectSignal(to);
  },
  notFound: () => {
    throw new NotFoundSignal('NOT_FOUND');
  },
}));

const getLocale = vi.fn();
vi.mock('next-intl/server', () => ({ getLocale: () => getLocale() }));

const getWorkspaceContext = vi.fn();
vi.mock('@/lib/workspaces', () => ({ getWorkspaceContext: () => getWorkspaceContext() }));

const launchBuildDirectly = vi.fn();
vi.mock('@/lib/services/buildDirectlyLaunchService', () => ({
  buildDirectlyLaunchService: {
    launchBuildDirectly: (...a: unknown[]) => launchBuildDirectly(...a),
  },
}));

const getActiveProject = vi.fn();
vi.mock('@/lib/services/projectsService', () => ({
  projectsService: { getActiveProject: (...a: unknown[]) => getActiveProject(...a) },
}));

import { BUILD_PAGE_PATH } from '@/lib/onboarding/buildPath';
import BuildPathPage from '@/app/(onboarding)/onboarding/build/[choiceId]/page';

const params = (choiceId = 'c1') => ({ params: Promise.resolve({ choiceId }) });
const CTX = { userId: 'u1', workspaceId: 'w1' };

beforeEach(() => {
  vi.clearAllMocks();
  getWorkspaceContext.mockResolvedValue(CTX);
  getLocale.mockResolvedValue('zh');
  getActiveProject.mockResolvedValue({ id: 'p1' });
});

describe('/onboarding/build/[choiceId]', () => {
  it('passes the choice id, the context and the locale to the launch and lands a launched build', async () => {
    launchBuildDirectly.mockResolvedValue({
      outcome: 'launched',
      projectId: 'p',
      repositoryId: 'r',
      jobId: 'j',
    });
    await expect(BuildPathPage(params())).rejects.toThrow(`REDIRECT:${BUILD_PAGE_PATH}`);
    expect(launchBuildDirectly).toHaveBeenCalledWith({
      choiceId: 'c1',
      userId: 'u1',
      workspaceId: 'w1',
      locale: 'zh',
    });
  });

  it('falls back to the default locale for one it does not serve', async () => {
    getLocale.mockResolvedValue('xx');
    launchBuildDirectly.mockResolvedValue({
      outcome: 'launched',
      projectId: 'p',
      repositoryId: null,
      jobId: 'j',
    });
    await expect(BuildPathPage(params())).rejects.toThrow(`REDIRECT:${BUILD_PAGE_PATH}`);
    expect(launchBuildDirectly.mock.calls[0]![0]).toMatchObject({ locale: 'en' });
  });

  it('is not found when no workspace resolves, without calling the launch', async () => {
    getWorkspaceContext.mockResolvedValue(null);
    await expect(BuildPathPage(params())).rejects.toBeInstanceOf(NotFoundSignal);
    expect(launchBuildDirectly).not.toHaveBeenCalled();
  });

  it.each([
    new BuildLaunchChoiceNotFoundError(),
    new BuildLaunchNotBuildDirectlyError(),
    new WorkspacePermissionDeniedError('w1', 'project:create'),
  ])('is not found, identically, for %s', async (err) => {
    launchBuildDirectly.mockRejectedValue(err);
    await expect(BuildPathPage(params())).rejects.toBeInstanceOf(NotFoundSignal);
  });

  it('lets any other error surface instead of redirecting', async () => {
    launchBuildDirectly.mockRejectedValue(new Error('boom'));
    await expect(BuildPathPage(params())).rejects.toThrow('boom');
  });

  it('sends a refusal to the entrance with the choice id', async () => {
    launchBuildDirectly.mockResolvedValue({
      outcome: 'refused',
      choiceId: 'c1',
      code: 'no_credit',
      message: 'm',
      entrance: 'onboarding_choice',
    });
    await expect(BuildPathPage(params())).rejects.toThrow('REDIRECT:/onboarding?blocked=c1');
    expect(getActiveProject).not.toHaveBeenCalled();
  });

  it('reopens the create-project question from the workbench, or /no-project with no active project', async () => {
    launchBuildDirectly.mockResolvedValue({
      outcome: 'refused',
      choiceId: 'c1',
      code: 'budget_exhausted',
      message: 'm',
      entrance: 'create_project',
    });
    await expect(BuildPathPage(params())).rejects.toThrow(
      'REDIRECT:/workbench?createProjectChoice=c1',
    );
    getActiveProject.mockResolvedValue(null);
    await expect(BuildPathPage(params())).rejects.toThrow(
      'REDIRECT:/no-project?createProjectChoice=c1',
    );
  });

  it('never reports a success for a failure with no project', async () => {
    launchBuildDirectly.mockResolvedValue({
      outcome: 'failed',
      projectId: null,
      failureCode: 'x',
      failureMessage: 'y',
      entrance: 'onboarding_choice',
    });
    await expect(BuildPathPage(params())).rejects.toThrow('REDIRECT:/onboarding');
  });

  it('keeps no state between visits: each one invokes the launch again', async () => {
    launchBuildDirectly.mockResolvedValue({
      outcome: 'in_progress',
      projectId: 'p',
      entrance: 'create_project',
    });
    await expect(BuildPathPage(params())).rejects.toThrow(`REDIRECT:${BUILD_PAGE_PATH}`);
    await expect(BuildPathPage(params())).rejects.toThrow(`REDIRECT:${BUILD_PAGE_PATH}`);
    expect(launchBuildDirectly).toHaveBeenCalledTimes(2);
  });
});
