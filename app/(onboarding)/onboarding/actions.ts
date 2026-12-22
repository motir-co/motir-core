'use server';

import { redirect } from 'next/navigation';
import { clearPendingIdea, setPendingIdea } from '@/lib/onboarding/pendingIdea';
import { getActiveProject } from '@/lib/projects';
import { ONBOARDING_ENTRY_PATH } from '@/lib/navigation/landing';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { EmptyOnboardingIdeaError, InvalidOnboardingChoiceError } from '@/lib/onboarding/errors';

// The discovery onboarding's only Server Action (Subtask 7.3.5 / MOTIR-833):
// drop the preserved-idea cookie once it has been seeded as the first chat turn.
// The page READS the idea during render (`readPendingIdea`) to seed the loop, but
// a cookie can only be MUTATED in a Server Action / Route Handler — so the client
// fires this once on mount to complete the 7.3.14 → 7.3.5 seam (read + clear) and
// stop a stale idea from re-seeding a later visit.
export async function clearPendingIdeaAction(): Promise<void> {
  await clearPendingIdea();
}

// The onboarding ENTRANCE's Start-planning action (Subtask 7.22.4 / MOTIR-1462).
// The entrance form (`OnboardingEntrance`) posts the typed idea here; we persist
// it through the SAME preserved-idea cookie the discovery chat already reads to
// seed its first turn (`lib/onboarding/pendingIdea.ts`), then forward to the
// discovery route. Reusing that seam means the entrance needs no new prop
// plumbing — the idea flows entrance → cookie → discovery exactly as the
// motir.co-hero idea does. `setPendingIdea` trims + clamps and is a no-op for an
// empty idea, so "Start planning" with an empty box just opens the chat (which
// asks the first question) — the box is a head-start, not a gate.
export async function startPlanningAction(formData: FormData): Promise<void> {
  const raw = formData.get('idea');
  const idea = typeof raw === 'string' ? raw : '';
  await setPendingIdea(idea);
  // An idea in hand goes to the choice step (MOTIR-8360): the entrance re-renders
  // with the carried idea and asks Build it directly or Make a plan. An empty box
  // still opens the discovery chat, which asks the first question.
  redirect(idea.trim() ? ONBOARDING_ENTRY_PATH : '/onboarding/discovery');
}

/** What `recordChoiceAction` returns when it does NOT redirect. */
export type RecordChoiceResult = { ok: false; code: 'INVALID' | 'FAILED' };

// The choice step's action (MOTIR-8360 / MOTIR-13104): records the person's pick
// against the active project, then forwards — Make a plan seeds the discovery chat
// through the same preserved-idea cookie, Build it directly goes to the build route
// addressed by the record's id. The redirects sit OUTSIDE the try/catch because
// `redirect()` throws.
export async function recordChoiceAction(formData: FormData): Promise<RecordChoiceResult> {
  const idea = formData.get('idea');
  const choice = formData.get('choice');
  if (typeof idea !== 'string' || !idea.trim()) return { ok: false, code: 'INVALID' };
  if (choice !== 'build_directly' && choice !== 'plan') return { ok: false, code: 'INVALID' };

  let recorded: { id: string };
  try {
    const ctx = await getActiveProject();
    if (!ctx) return { ok: false, code: 'FAILED' };
    recorded = await onboardingChoiceService.createChoice({
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      userId: ctx.userId,
      ideaText: idea,
      choice,
    });
  } catch (err) {
    if (err instanceof EmptyOnboardingIdeaError || err instanceof InvalidOnboardingChoiceError) {
      return { ok: false, code: 'INVALID' };
    }
    console.error('recordChoiceAction failed', err);
    return { ok: false, code: 'FAILED' };
  }

  if (choice === 'plan') {
    await setPendingIdea(idea);
    redirect('/onboarding/discovery');
  }
  redirect(`/onboarding/build/${recorded.id}`);
}
