/**
 * buildDirectlyUseCase — the three values a build-directly launch needs, read from the idea text
 * alone (Story MOTIR-8363 · MOTIR-13207).
 *
 * RULE
 * The use case is `recommendChoice`'s answer, projected: `internal_tool` when it answers
 * `build_directly`, `mvp` when it answers `plan` or has no signal (`null`). It is never
 * `planned_product` — the return type admits only the two build-directly members of
 * `HOSTING_USE_CASES`, so the compiler holds the closed list. Because the value IS that function's
 * answer, it can never disagree with the recommendation the person was shown. This module restates
 * neither the classification nor the starter ranking: those stay in `recommendChoice` and
 * `matchSeedEntry`.
 *
 * The web repository the launch creates is hosted on `serverless` at size `small` (the pair the
 * starter library offers for both use cases), with no `shape` — only the `aws` target takes one.
 *
 * PURE: synchronous and total; it reads nothing outside its arguments — no database, session,
 * environment value, clock or model call — so the launch can derive the use case before it
 * checks credit. The registry entries are an argument: the caller makes the one registry read.
 */
import { recommendChoice } from '@/lib/onboarding/recommendChoice';
import type { HostingUseCase } from '@/lib/hosting/vocabulary';
import type { HostingValues } from '@/lib/projectRepos/hostingChoice';
import {
  matchSeedEntry,
  type SeedMatch,
  type SeedMatchInput,
} from '@/lib/projectRepos/seedMatching';

/** The two use cases a build-directly launch can derive — never `planned_product`. */
export type BuildDirectlyHostingUseCase = Extract<HostingUseCase, 'internal_tool' | 'mvp'>;

/** `internal_tool` when the recommendation is build_directly; `mvp` for plan or no signal. */
export function deriveHostingUseCase(ideaText: unknown): BuildDirectlyHostingUseCase {
  return recommendChoice(ideaText) === 'build_directly' ? 'internal_tool' : 'mvp';
}

/** The hosting values the new web repository row carries. */
export function buildDirectlyHostingValues(
  ideaText: unknown,
): HostingValues & { useCase: BuildDirectlyHostingUseCase } {
  return {
    target: 'serverless',
    useCase: deriveHostingUseCase(ideaText),
    size: 'small',
  };
}

/** The input the shipped seed matching takes for the new web repository. */
export function buildDirectlySeedMatchInput(ideaText: unknown): SeedMatchInput {
  return {
    role: 'web',
    stack: null,
    hostingTarget: 'serverless',
    useCase: deriveHostingUseCase(ideaText),
    size: 'small',
  };
}

/** The starter the shipped matching answers for this idea over the entries it is given. */
export function matchBuildDirectlyStarter(
  ideaText: unknown,
  entries: Parameters<typeof matchSeedEntry>[1],
): SeedMatch {
  return matchSeedEntry(buildDirectlySeedMatchInput(ideaText), entries);
}
