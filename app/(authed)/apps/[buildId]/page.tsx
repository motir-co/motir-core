import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import { memberPageContext, pageScope } from '@/lib/pages/projectPageContext';
import { buildProgressService } from '@/lib/services/buildProgressService';
import { AppPageLoading } from './_components/AppPageLoading';
import { AppsReadError } from '../_components/AppsReadError';
import { BuiltApp } from './_components/BuiltApp';

// THE BUILT APP'S PAGE (Story MOTIR-8364 · MOTIR-13276, design MOTIR-13133 §16.5): the
// running app in its frame, and nothing else.
//
// ⚠️ THE NOT-FOUND DECISION SETTLES BEFORE ANY FALLBACK CAN FLUSH: the owned-build read runs
// here, above the in-page <Suspense>, and there is no `loading.tsx` — either would send a
// 200 before the 404 was known.
//
// ⚠️ NO PROJECT-KIND GATE. The page answers in a build-directly project and in a regular one
// (a converted project keeps its app), so it does not consult `projectNavAccess`, whose
// `/apps` entry decides only whether the Build nav row is offered.

export default async function BuiltAppPage({ params }: { params: Promise<{ buildId: string }> }) {
  const [{ projectId, workspaceId }, { buildId }] = await Promise.all([
    memberPageContext().then(pageScope),
    params,
  ]);

  let build: BuildRecordDTO | null;
  try {
    build = await buildProgressService.readOwnedBuild(buildId, projectId, { workspaceId });
  } catch (error) {
    console.error('[built-app-page] the build read failed', {
      buildId,
      detail: String(error),
    });
    return <AppsReadError />;
  }
  if (!build) notFound();

  return (
    <Suspense fallback={<AppPageLoading />}>
      <BuiltApp workspaceId={workspaceId} repositoryId={build.repositoryId} />
    </Suspense>
  );
}
