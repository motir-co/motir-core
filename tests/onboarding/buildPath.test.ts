import { describe, expect, it } from 'vitest';
import {
  BUILD_PAGE_PATH,
  CREATE_PROJECT_CHOICE_PARAM,
  ONBOARDING_BLOCKED_PARAM,
  buildPathBlockedHref,
  buildPathDestination,
  buildPathEntranceHref,
} from '@/lib/onboarding/buildPath';
import {
  AUTHED_LANDING_PATH,
  NO_PROJECT_PATH,
  ONBOARDING_ENTRY_PATH,
} from '@/lib/navigation/landing';
import type { BuildDirectlyLaunchResult } from '@/lib/services/buildDirectlyLaunchService';

describe('the entrance addresses', () => {
  it('is the onboarding entrance for a choice that carried a project, the signed-in landing otherwise', () => {
    expect(buildPathEntranceHref(true)).toBe(ONBOARDING_ENTRY_PATH);
    expect(buildPathEntranceHref(false)).toBe(AUTHED_LANDING_PATH);
  });

  it('carries the choice id in the parameter each entrance reads, URL-encoded', () => {
    expect(buildPathBlockedHref('c 1/&', true)).toBe(
      `${ONBOARDING_ENTRY_PATH}?${ONBOARDING_BLOCKED_PARAM}=c%201%2F%26`,
    );
    expect(buildPathBlockedHref('c1', false)).toBe(
      `${AUTHED_LANDING_PATH}?${CREATE_PROJECT_CHOICE_PARAM}=c1`,
    );
  });

  it('names the parameters the entrance readers read', () => {
    expect(ONBOARDING_BLOCKED_PARAM).toBe('blocked');
    expect(CREATE_PROJECT_CHOICE_PARAM).toBe('createProjectChoice');
  });

  it('reopens the create-project question from /no-project for a reader with no active project', () => {
    expect(buildPathBlockedHref('c1', false, false)).toBe(
      `${NO_PROJECT_PATH}?${CREATE_PROJECT_CHOICE_PARAM}=c1`,
    );
    // the onboarding entrance is unaffected: it has no project gate
    expect(buildPathBlockedHref('c1', true, false)).toBe(
      `${ONBOARDING_ENTRY_PATH}?${ONBOARDING_BLOCKED_PARAM}=c1`,
    );
  });
});

describe('the outcome mapping', () => {
  const launched: BuildDirectlyLaunchResult = {
    outcome: 'launched',
    projectId: 'p',
    repositoryId: 'r',
    jobId: 'j',
  };
  const refused = (
    entrance: 'onboarding_choice' | 'create_project',
  ): BuildDirectlyLaunchResult => ({
    outcome: 'refused',
    choiceId: 'c1',
    code: 'no_credit',
    message: 'm',
    entrance,
  });
  const failed = (
    projectId: string | null,
    entrance: 'onboarding_choice' | 'create_project',
  ): BuildDirectlyLaunchResult => ({
    outcome: 'failed',
    projectId,
    failureCode: 'x',
    failureMessage: 'y',
    entrance,
  });

  it('lands a launched build on the build page', () => {
    expect(BUILD_PAGE_PATH).toBe('/apps');
    expect(buildPathDestination(launched, true, 'c1')).toBe(BUILD_PAGE_PATH);
  });

  it('sends a refusal back to the entrance the choice was made on', () => {
    expect(buildPathDestination(refused('onboarding_choice'), true, 'c1')).toBe(
      '/onboarding?blocked=c1',
    );
    expect(buildPathDestination(refused('create_project'), true, 'c1')).toBe(
      '/workbench?createProjectChoice=c1',
    );
    expect(buildPathDestination(refused('create_project'), false, 'c1')).toBe(
      '/no-project?createProjectChoice=c1',
    );
  });

  it('lands on the build page of a project a failure or a running launch left, and returns to the bare entrance otherwise', () => {
    expect(buildPathDestination(failed('p', 'onboarding_choice'), true, 'c1')).toBe(
      BUILD_PAGE_PATH,
    );
    expect(buildPathDestination(failed(null, 'onboarding_choice'), true, 'c1')).toBe('/onboarding');
    expect(buildPathDestination(failed(null, 'create_project'), true, 'c1')).toBe('/workbench');
    expect(
      buildPathDestination(
        { outcome: 'in_progress', projectId: 'p', entrance: 'create_project' },
        true,
        'c1',
      ),
    ).toBe(BUILD_PAGE_PATH);
    expect(
      buildPathDestination(
        { outcome: 'in_progress', projectId: null, entrance: 'onboarding_choice' },
        true,
        'c1',
      ),
    ).toBe('/onboarding');
  });
});
