// MOTIR-13278 — the two ways on: the idea read back on the server, and the hand-off to the
// shipped create-project choice action, whose own redirect is the success.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const stubs = vi.hoisted(() => ({
  getActiveProject: vi.fn(),
  readProjectBuild: vi.fn(),
  getChoice: vi.fn(),
  recordChoice: vi.fn(),
}));
vi.mock('@/lib/projects', () => ({ getActiveProject: stubs.getActiveProject }));
vi.mock('@/lib/services/buildProgressService', () => ({
  buildProgressService: { readProjectBuild: stubs.readProjectBuild },
}));
vi.mock('@/lib/services/onboardingChoiceService', () => ({
  onboardingChoiceService: { getChoice: stubs.getChoice },
}));
vi.mock('@/lib/services/directBuildDeployTriggerService', () => ({
  directBuildDeployTriggerService: { retryDeploy: vi.fn() },
}));
vi.mock('@/app/(authed)/_project-actions', () => ({
  recordCreateProjectChoiceAction: stubs.recordChoice,
}));

import * as actions from '@/app/(authed)/apps/_actions';

const { makePlanAction, tryAgainAction } = actions;
const context = { userId: 'user-1', workspaceId: 'workspace-1' };

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  stubs.getActiveProject.mockResolvedValue({ ...context, projectId: 'project-1' });
  stubs.readProjectBuild.mockResolvedValue({ id: 'build-1', choiceId: 'choice-1' });
  stubs.getChoice.mockResolvedValue({ id: 'choice-1', ideaText: 'Track expenses' });
});

describe.each([
  ['tryAgainAction', tryAgainAction, 'build_directly'],
  ['makePlanAction', makePlanAction, 'plan'],
] as const)('%s', (_name, action, choice) => {
  it('takes the idea the active project was built from to the shipped action', async () => {
    const redirected = new Error('NEXT_REDIRECT');
    stubs.recordChoice.mockRejectedValue(redirected);
    // The shipped action's redirect passes through untouched.
    await expect(action()).rejects.toBe(redirected);
    expect(stubs.readProjectBuild).toHaveBeenCalledWith('project-1', context);
    expect(stubs.getChoice).toHaveBeenCalledWith('choice-1', context);
    expect(stubs.recordChoice.mock.calls).toEqual([['Track expenses', choice]]);
    expect(action).toHaveLength(0);
  });

  it('returns the shipped action’s failure when it does not redirect', async () => {
    stubs.recordChoice.mockResolvedValue({ ok: false, code: 'INVALID' });
    expect(await action()).toEqual({ ok: false, code: 'INVALID' });
  });

  it.each([
    ['there is no active project', () => stubs.getActiveProject.mockResolvedValue(null)],
    ['the project has no build', () => stubs.readProjectBuild.mockResolvedValue(null)],
    ['the choice is gone', () => stubs.getChoice.mockResolvedValue(null)],
    ['a read throws', () => stubs.getChoice.mockRejectedValue(new Error('db down'))],
  ])('fails, recording nothing, when %s', async (_why, arrange) => {
    arrange();
    expect(await action()).toEqual({ ok: false, code: 'FAILED' });
    expect(stubs.recordChoice).not.toHaveBeenCalled();
  });
});

it('exports the two ways on, the deploy retry and the Build history read, and nothing else', () => {
  expect(Object.keys(actions).sort()).toEqual([
    'makePlanAction',
    'readBuildHistoryPageAction',
    'retryDeployAction',
    'tryAgainAction',
  ]);
});
