import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { memberPageContext, pageScope } from '@/lib/pages/projectPageContext';
import { BuildProgressSkeleton } from './_components/BuildProgressSkeleton';
import { ProjectBuild } from './_components/ProjectBuild';

// THE BUILD PAGE (Story MOTIR-8364 · MOTIR-13277, design MOTIR-8369): what the project's
// one build is doing, live, and then the running app itself in the preview.
//
// ⚠️ THE KIND GATE FIRST, THEN THE FRAME. A regular project has no build page, so it gets
// the page's `notFound()`, and the in-page <Suspense> sits after that decision, never a
// `loading.tsx`, which would send a 200 before the 404 was known.

export default async function BuildPage() {
  const ctx = await memberPageContext();
  if (ctx.project.kind !== 'build_directly') notFound();
  const { projectId, workspaceId, userId } = pageScope(ctx);
  return (
    <Suspense fallback={<BuildProgressSkeleton />}>
      <ProjectBuild projectId={projectId} workspaceId={workspaceId} userId={userId} />
    </Suspense>
  );
}
