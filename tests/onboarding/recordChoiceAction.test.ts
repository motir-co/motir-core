import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EmptyOnboardingIdeaError, InvalidOnboardingChoiceError } from '@/lib/onboarding/errors';

class RedirectError extends Error {
  constructor(public to: string) {
    super(`REDIRECT:${to}`);
  }
}
const redirect = vi.fn((to: string) => {
  throw new RedirectError(to);
});
vi.mock('next/navigation', () => ({ redirect: (to: string) => redirect(to) }));

const setPendingIdea = vi.fn(async (_idea: string) => {});
vi.mock('@/lib/onboarding/pendingIdea', () => ({
  setPendingIdea: (idea: string) => setPendingIdea(idea),
  clearPendingIdea: vi.fn(),
}));

const getActiveProject = vi.fn();
vi.mock('@/lib/projects', () => ({ getActiveProject: () => getActiveProject() }));

const createChoice = vi.fn();
vi.mock('@/lib/services/onboardingChoiceService', () => ({
  onboardingChoiceService: { createChoice: (...a: unknown[]) => createChoice(...a) },
}));

import { recordChoiceAction, startPlanningAction } from '@/app/(onboarding)/onboarding/actions';

function form(fields: Record<string, string>) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

const CTX = { userId: 'u1', workspaceId: 'w1', projectId: 'p1' };

beforeEach(() => {
  vi.clearAllMocks();
  getActiveProject.mockResolvedValue(CTX);
  createChoice.mockResolvedValue({ id: 'c1', choice: 'plan' });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('recordChoiceAction', () => {
  it('Make a plan records, seeds the cookie and goes to discovery', async () => {
    await expect(recordChoiceAction(form({ idea: 'a crm', choice: 'plan' }))).rejects.toThrow(
      'REDIRECT:/onboarding/discovery',
    );
    expect(createChoice).toHaveBeenCalledWith({
      workspaceId: 'w1',
      projectId: 'p1',
      userId: 'u1',
      ideaText: 'a crm',
      choice: 'plan',
    });
    expect(setPendingIdea).toHaveBeenCalledWith('a crm');
  });

  it('Build it directly goes to the build route by record id', async () => {
    createChoice.mockResolvedValue({ id: 'c9', choice: 'build_directly' });
    await expect(
      recordChoiceAction(form({ idea: 'a crm', choice: 'build_directly' })),
    ).rejects.toThrow('REDIRECT:/onboarding/build/c9');
    expect(setPendingIdea).not.toHaveBeenCalled();
  });

  it('rejects an empty idea or unknown choice without writing', async () => {
    expect(await recordChoiceAction(form({ idea: '  ', choice: 'plan' }))).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await recordChoiceAction(form({ idea: 'x', choice: 'nope' }))).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await recordChoiceAction(new FormData())).toEqual({ ok: false, code: 'INVALID' });
    expect(createChoice).not.toHaveBeenCalled();
  });

  it('maps typed validation errors to INVALID', async () => {
    createChoice.mockRejectedValueOnce(new EmptyOnboardingIdeaError());
    expect(await recordChoiceAction(form({ idea: 'x', choice: 'plan' }))).toEqual({
      ok: false,
      code: 'INVALID',
    });
    createChoice.mockRejectedValueOnce(new InvalidOnboardingChoiceError());
    expect(await recordChoiceAction(form({ idea: 'x', choice: 'plan' }))).toEqual({
      ok: false,
      code: 'INVALID',
    });
  });

  it('returns FAILED for an unexpected error and for no active project, never redirecting', async () => {
    createChoice.mockRejectedValueOnce(new Error('db down'));
    expect(await recordChoiceAction(form({ idea: 'x', choice: 'plan' }))).toEqual({
      ok: false,
      code: 'FAILED',
    });
    getActiveProject.mockResolvedValueOnce(null);
    expect(await recordChoiceAction(form({ idea: 'x', choice: 'plan' }))).toEqual({
      ok: false,
      code: 'FAILED',
    });
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe('startPlanningAction', () => {
  it('a non-empty idea goes to the choice step', async () => {
    await expect(startPlanningAction(form({ idea: ' a crm ' }))).rejects.toThrow(
      'REDIRECT:/onboarding',
    );
    expect(setPendingIdea).toHaveBeenCalledWith(' a crm ');
  });
  it('an empty idea opens discovery as before', async () => {
    await expect(startPlanningAction(form({ idea: '' }))).rejects.toThrow(
      'REDIRECT:/onboarding/discovery',
    );
  });
});
