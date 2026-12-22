import { afterEach, describe, expect, it, vi } from 'vitest';

// recordCreateProjectChoiceAction + readCreateProjectChoiceAction (MOTIR-8360 /
// MOTIR-13109), in the pattern of start-new-ai-project-action.test.ts: the service seams
// are mocked, the action's own logic (validation, ordering, redirects, failure return) is
// what is under test.

const { getSession } = vi.hoisted(() => ({
  getSession: vi.fn(async (): Promise<{ user: { id: string } } | null> => ({ user: { id: 'u1' } })),
}));
const { getWorkspaceContext } = vi.hoisted(() => ({
  getWorkspaceContext: vi.fn(async () => ({ workspaceId: 'ws1' })),
}));
const { createProject, setActiveProject } = vi.hoisted(() => ({
  createProject: vi.fn(async (_input: Record<string, unknown>) => ({ id: 'p_new' })),
  setActiveProject: vi.fn(async (_input: Record<string, unknown>) => undefined),
}));
const { createChoice, getChoice } = vi.hoisted(() => ({
  createChoice: vi.fn(async (_input: Record<string, unknown>) => ({ id: 'c1', choice: 'plan' })),
  getChoice: vi.fn(),
}));
const { setPendingIdea } = vi.hoisted(() => ({ setPendingIdea: vi.fn(async () => undefined) }));

class RedirectError extends Error {
  constructor(public to: string) {
    super(`REDIRECT:${to}`);
  }
}
const { redirect } = vi.hoisted(() => ({ redirect: vi.fn() }));

vi.mock('@/lib/auth', () => ({ getSession }));
vi.mock('@/lib/workspaces', () => ({ getWorkspaceContext }));
vi.mock('@/lib/services/projectsService', () => ({
  projectsService: { createProject, setActiveProject },
}));
vi.mock('@/lib/services/onboardingChoiceService', () => ({
  onboardingChoiceService: { createChoice, getChoice },
}));
vi.mock('@/lib/onboarding/pendingIdea', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/onboarding/pendingIdea')>()),
  setPendingIdea,
}));
vi.mock('next/navigation', () => ({ redirect }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('next-intl/server', () => ({
  getTranslations: vi.fn(
    async () => (key: string) => (key === 'project.untitled' ? 'Untitled project' : key),
  ),
}));

import {
  readCreateProjectChoiceAction,
  recordCreateProjectChoiceAction,
} from '@/app/(authed)/_project-actions';

afterEach(() => {
  vi.clearAllMocks();
  redirect.mockImplementation((to: string) => {
    throw new RedirectError(to);
  });
});
redirect.mockImplementation((to: string) => {
  throw new RedirectError(to);
});

describe('recordCreateProjectChoiceAction', () => {
  it('refuses an empty idea and an unknown choice, writing nothing', async () => {
    expect(await recordCreateProjectChoiceAction('   ', 'plan')).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(await recordCreateProjectChoiceAction('an idea', 'internal_tool')).toEqual({
      ok: false,
      code: 'INVALID',
    });
    expect(createChoice).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('Build it directly records a project-less pick and redirects to the build path', async () => {
    createChoice.mockResolvedValueOnce({ id: 'c9', choice: 'build_directly' });
    await expect(
      recordCreateProjectChoiceAction('  a booking page  ', 'build_directly'),
    ).rejects.toThrow('REDIRECT:/onboarding/build/c9');
    expect(createChoice).toHaveBeenCalledWith({
      workspaceId: 'ws1',
      projectId: null,
      userId: 'u1',
      ideaText: 'a booking page',
      choice: 'build_directly',
    });
    expect(createProject).not.toHaveBeenCalled();
    expect(setPendingIdea).not.toHaveBeenCalled();
  });

  it('Make a plan records, creates one new active project, saves the idea, opens discovery', async () => {
    await expect(recordCreateProjectChoiceAction('a platform', 'plan')).rejects.toThrow(
      'REDIRECT:/onboarding/discovery',
    );
    expect(createChoice).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: null, choice: 'plan', ideaText: 'a platform' }),
    );
    expect(createProject).toHaveBeenCalledTimes(1);
    expect(createProject).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'ws1', actorUserId: 'u1', name: 'Untitled project' }),
    );
    expect(setActiveProject).toHaveBeenCalledWith({
      userId: 'u1',
      workspaceId: 'ws1',
      projectId: 'p_new',
    });
    expect(setPendingIdea).toHaveBeenCalledWith('a platform');
  });

  it('returns FAILED, never redirecting, when the write throws or the session is gone', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    createChoice.mockRejectedValueOnce(new Error('db'));
    expect(await recordCreateProjectChoiceAction('x', 'plan')).toEqual({
      ok: false,
      code: 'FAILED',
    });
    getSession.mockResolvedValueOnce(null);
    expect(await recordCreateProjectChoiceAction('x', 'build_directly')).toEqual({
      ok: false,
      code: 'FAILED',
    });
    expect(createProject).not.toHaveBeenCalled();
    expect(redirect).not.toHaveBeenCalled();
  });
});

describe('readCreateProjectChoiceAction', () => {
  it('returns the idea and the refusal of the caller own project-less record', async () => {
    getChoice.mockResolvedValueOnce({
      id: 'c1',
      userId: 'u1',
      projectId: null,
      ideaText: 'idea',
      refusalCode: 'no_credit',
      refusalMessage: 'Add credit.',
    });
    expect(await readCreateProjectChoiceAction('c1')).toEqual({
      ideaText: 'idea',
      refusal: { code: 'no_credit', message: 'Add credit.' },
    });
    expect(getChoice).toHaveBeenCalledWith('c1', { userId: 'u1', workspaceId: 'ws1' });
  });

  it('has a null refusal when none was recorded', async () => {
    getChoice.mockResolvedValueOnce({
      id: 'c1',
      userId: 'u1',
      projectId: null,
      ideaText: 'idea',
      refusalCode: null,
      refusalMessage: null,
    });
    expect(await readCreateProjectChoiceAction('c1')).toEqual({ ideaText: 'idea', refusal: null });
  });

  it('reads null for another person, a project-tied record, a missing one and a failure', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const base = { id: 'c', ideaText: 'i', refusalCode: null, refusalMessage: null };
    getChoice.mockResolvedValueOnce({ ...base, userId: 'someone-else', projectId: null });
    expect(await readCreateProjectChoiceAction('c')).toBeNull();
    getChoice.mockResolvedValueOnce({ ...base, userId: 'u1', projectId: 'p1' });
    expect(await readCreateProjectChoiceAction('c')).toBeNull();
    getChoice.mockResolvedValueOnce(null);
    expect(await readCreateProjectChoiceAction('c')).toBeNull();
    getChoice.mockRejectedValueOnce(new Error('x'));
    expect(await readCreateProjectChoiceAction('c')).toBeNull();
  });
});
