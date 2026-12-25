import { notFound, redirect } from 'next/navigation';
import { getLocale } from 'next-intl/server';
import {
  BuildLaunchChoiceNotFoundError,
  BuildLaunchNotBuildDirectlyError,
} from '@/lib/buildDirectly/errors';
import { defaultLocale, isLocale } from '@/lib/i18n/locales';
import { buildPathDestination } from '@/lib/onboarding/buildPath';
import {
  buildDirectlyLaunchService,
  type BuildDirectlyLaunchResult,
} from '@/lib/services/buildDirectlyLaunchService';
import { projectsService } from '@/lib/services/projectsService';
import { getWorkspaceContext } from '@/lib/workspaces';
import { WorkspacePermissionDeniedError } from '@/lib/workspaces/errors';

// THE BUILD PATH (Story MOTIR-8363 · MOTIR-13211): `/onboarding/build/<choiceId>`.
//
// Renders nothing. It hands the recorded choice's id, the request's workspace context and the
// person's locale to the one idempotent launch action and turns its outcome into one redirect
// (`buildPathDestination`), or the shipped not-found response for a choice that is absent,
// another person's or not a build-directly pick, and for a person who may not create a project —
// all alike. The session gate, the 2FA
// hold and the re-consent hold are the `(onboarding)` layout's. No loading boundary sits above
// this page: it would flush a 200 before a not-found could answer.
//
// Idempotency is the service's: every visit re-invokes the same action, so a reload redirects
// the same way and creates nothing further, and a visit to a failed record is the retry.
//
// ⚠️ The `try`/`catch` wraps ONLY the launch call. `redirect()` and `notFound()` signal by
// throwing, so every one of them sits after it.

export default async function BuildPathPage({
  params,
}: {
  params: Promise<{ choiceId: string }>;
}): Promise<never> {
  const { choiceId } = await params;
  const ctx = await getWorkspaceContext();
  if (!ctx) notFound();
  const requested = await getLocale();
  const locale = isLocale(requested) ? requested : defaultLocale;

  let result: BuildDirectlyLaunchResult | null = null;
  try {
    result = await buildDirectlyLaunchService.launchBuildDirectly({
      choiceId,
      userId: ctx.userId,
      workspaceId: ctx.workspaceId,
      locale,
    });
  } catch (err) {
    if (
      !(err instanceof BuildLaunchChoiceNotFoundError) &&
      !(err instanceof BuildLaunchNotBuildDirectlyError) &&
      !(err instanceof WorkspacePermissionDeniedError)
    ) {
      throw err;
    }
  }
  if (!result) notFound();

  // Only a create-project refusal needs to know: /workbench sends a reader with no active
  // project to /no-project and drops the query.
  const hasActiveProject =
    result.outcome === 'refused' && result.entrance === 'create_project'
      ? (await projectsService.getActiveProject(ctx.userId, ctx.workspaceId)) !== null
      : true;
  redirect(buildPathDestination(result, hasActiveProject, choiceId));
}
