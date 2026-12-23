'use server';

import type { WorkspaceContext } from '@/lib/workspaces/context';
import { getActiveProject } from '@/lib/projects';
import { buildProgressService } from '@/lib/services/buildProgressService';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import {
  recordCreateProjectChoiceAction,
  type RecordCreateProjectChoiceResult,
} from '../_project-actions';

// THE TWO WAYS ON from a build that did not succeed (Story MOTIR-8364 · MOTIR-13278). Both
// take the idea this project was built from back to the shipped create-project choice
// action, which records a fresh pick and redirects. Nothing is created here.
//
// ⚠️ THE CLIENT SENDS NOTHING. The idea is read back from the active project's own build, so
// the page cannot be driven with somebody else's words.

/** The idea the active project was built from; null when any hop answers nothing. */
async function recordedIdea(): Promise<string | null> {
  const active = await getActiveProject();
  if (!active) return null;
  const context: WorkspaceContext = { userId: active.userId, workspaceId: active.workspaceId };
  const build = await buildProgressService.readProjectBuild(active.projectId, context);
  if (!build) return null;
  const choice = await onboardingChoiceService.getChoice(build.choiceId, context);
  return choice?.ideaText ?? null;
}

async function choose(choice: 'build_directly' | 'plan'): Promise<RecordCreateProjectChoiceResult> {
  let idea: string | null;
  try {
    idea = await recordedIdea();
  } catch (error) {
    console.error('[build-page] the recorded idea could not be read', { detail: String(error) });
    idea = null;
  }
  if (idea === null) return { ok: false, code: 'FAILED' };
  // Outside the try: a success redirects, and `redirect()` throws.
  return recordCreateProjectChoiceAction(idea, choice);
}

/** Build the same idea again, as a fresh launch with its own project and repository. */
export async function tryAgainAction(): Promise<RecordCreateProjectChoiceResult> {
  return choose('build_directly');
}

/** Take the same idea to planning, in a new regular project. */
export async function makePlanAction(): Promise<RecordCreateProjectChoiceResult> {
  return choose('plan');
}
