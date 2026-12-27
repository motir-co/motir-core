'use server';

import type { DirectDeployState } from '@/generated/prisma/client';
import { DirectDeployTransitionError } from '@/lib/buildDirectly/errors';
import type { WorkspaceContext } from '@/lib/workspaces/context';
import type { ChangeHistoryPageDTO } from '@/lib/dto/directChange';
import { WorkspacePermissionDeniedError } from '@/lib/workspaces/errors';
import { getActiveProject } from '@/lib/projects';
import { buildProgressService } from '@/lib/services/buildProgressService';
import { directBuildDeployTriggerService } from '@/lib/services/directBuildDeployTriggerService';
import { directChangeService } from '@/lib/services/directChangeService';
import { onboardingChoiceService } from '@/lib/services/onboardingChoiceService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import {
  recordCreateProjectChoiceAction,
  type RecordCreateProjectChoiceResult,
} from '../_project-actions';

// THE TWO WAYS ON from a build that did not succeed (Story MOTIR-8364 · MOTIR-13278). Both
// take the idea this project was built from back to the shipped create-project choice
// action, which records a fresh pick and redirects. Nothing is created here. Below them,
// Try again for an app that is built and did not go online (MOTIR-13488).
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

/** What Try again on a deploy came to: the state it is in now, or why it was refused. */
export type DeployActionOutcome =
  | { ok: true; state: DirectDeployState }
  | { ok: false; code: 'FORBIDDEN' | 'NOT_FOUND' | 'NOT_MOVABLE' | 'FAILED' };

function deployRefusal(error: unknown): DeployActionOutcome {
  if (error instanceof WorkspacePermissionDeniedError) return { ok: false, code: 'FORBIDDEN' };
  if (error instanceof DirectDeployTransitionError) {
    return { ok: false, code: error.state === null ? 'NOT_FOUND' : 'NOT_MOVABLE' };
  }
  console.error('[build-page] the deploy could not be started again', { detail: String(error) });
  return { ok: false, code: 'FAILED' };
}

/**
 * Put the active project's app online again after its deploy failed (MOTIR-13488). The
 * client sends only the deploy it is showing, or null for a build that was never given one;
 * who is asking and for which project is read here, and only a person who may deploy moves it.
 */
export async function retryDeployAction(deployId: string | null): Promise<DeployActionOutcome> {
  try {
    const active = await getActiveProject();
    if (!active) return { ok: false, code: 'NOT_FOUND' };
    const { userId, workspaceId, projectId } = active;
    const deploy = await directBuildDeployTriggerService.retryDeploy(
      { projectId, deployId },
      { userId, workspaceId },
    );
    return { ok: true, state: deploy.state };
  } catch (error) {
    return deployRefusal(error);
  }
}

/** One more page of the Build history, or why there is none to give. */
export type BuildHistoryPageOutcome =
  | { ok: true; page: ChangeHistoryPageDTO }
  | { ok: false; code: 'NOT_FOUND' | 'NOT_BUILD_DIRECTLY' | 'FAILED' };

/**
 * The next page of the active project's Build history (MOTIR-13586). A READ, open to anyone
 * who can browse the project: it asserts no deploy permission. The client sends only the
 * cursor the last page gave it; which project is read here, and a project that was not
 * built directly has no history to page.
 */
export async function readBuildHistoryPageAction(
  cursor: string | null,
): Promise<BuildHistoryPageOutcome> {
  try {
    const active = await getActiveProject();
    if (!active) return { ok: false, code: 'NOT_FOUND' };
    if (active.project.kind !== 'build_directly') return { ok: false, code: 'NOT_BUILD_DIRECTLY' };
    const { userId, workspaceId, projectId } = active;
    await projectAccessService.assertCanBrowse(projectId, { userId, workspaceId });
    const page = await directChangeService.listChangeHistory(
      projectId,
      { workspaceId },
      { cursor },
    );
    return { ok: true, page };
  } catch (error) {
    console.error('[build-history] the next page could not be read', { detail: String(error) });
    return { ok: false, code: 'FAILED' };
  }
}
