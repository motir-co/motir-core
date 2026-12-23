import {
  AUTHED_LANDING_PATH,
  NO_PROJECT_PATH,
  ONBOARDING_ENTRY_PATH,
} from '@/lib/navigation/landing';
import type { BuildDirectlyLaunchResult } from '@/lib/services/buildDirectlyLaunchService';

// THE BUILD PATH'S ADDRESSES (Story MOTIR-8363 · MOTIR-13211). The route at
// `/onboarding/build/<choiceId>` renders nothing: it turns the launch's one outcome into one
// redirect. The addresses and the mapping live here so the query parameter each entrance
// reads is named once, and the mapping is tested without rendering a page.

/** The build page: where a launch that produced a project puts the person (MOTIR-13279). */
export const BUILD_PAGE_PATH = '/apps';

/** The query parameter the onboarding entrance reads to show a recorded refusal. */
export const ONBOARDING_BLOCKED_PARAM = 'blocked';

/** The query parameter the authed shell's project switcher reads to reopen the question. */
export const CREATE_PROJECT_CHOICE_PARAM = 'createProjectChoice';

/** The entrance a choice was made on: the onboarding entrance when it carried a project. */
export function buildPathEntranceHref(hasProject: boolean): string {
  return hasProject ? ONBOARDING_ENTRY_PATH : AUTHED_LANDING_PATH;
}

/**
 * The entrance carrying the choice id in that entrance's own parameter. A reader with no
 * active project cannot stand on `/workbench`, which sends them to `/no-project` and drops
 * the query, so the create-project question is reopened from `/no-project` instead.
 */
export function buildPathBlockedHref(
  choiceId: string,
  hasProject: boolean,
  hasActiveProject: boolean = true,
): string {
  const param = hasProject ? ONBOARDING_BLOCKED_PARAM : CREATE_PROJECT_CHOICE_PARAM;
  const base = hasProject || hasActiveProject ? buildPathEntranceHref(hasProject) : NO_PROJECT_PATH;
  return `${base}?${param}=${encodeURIComponent(choiceId)}`;
}

/** Where the person goes for one launch outcome. Nothing here reports a success that did not happen. */
export function buildPathDestination(
  result: BuildDirectlyLaunchResult,
  hasActiveProject: boolean,
  choiceId: string,
): string {
  switch (result.outcome) {
    case 'launched':
      return BUILD_PAGE_PATH;
    case 'refused':
      return buildPathBlockedHref(
        choiceId,
        result.entrance === 'onboarding_choice',
        hasActiveProject,
      );
    case 'failed':
    case 'in_progress':
      return result.projectId
        ? BUILD_PAGE_PATH
        : buildPathEntranceHref(result.entrance === 'onboarding_choice');
  }
}
