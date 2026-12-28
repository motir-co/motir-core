import { Suspense } from 'react';
import { notFound } from 'next/navigation';
import { memberPageContext, pageScope } from '@/lib/pages/projectPageContext';
import { BuildHistory } from './_components/BuildHistory';
import { BuildHistorySkeleton } from './_components/BuildHistorySkeleton';

// THE BUILD HISTORY PAGE (Story MOTIR-9816 · MOTIR-13586; design/build-directly § 17.3):
// the first build and every change asked for on a directly built app, newest first. A page
// of the PROJECT, open to anyone who can browse it, and never part of the running app.
//
// ⚠️ THE KIND GATE FIRST, THEN THE FRAME, as on the build page: a regular project has no
// build history, so it gets `notFound()` before the in-page <Suspense> can flush anything.
// `history` is a static segment beside `[buildId]`, and a static segment is matched first.

export default async function BuildHistoryPage() {
  const ctx = await memberPageContext();
  if (ctx.project.kind !== 'build_directly') notFound();
  const { projectId, workspaceId } = pageScope(ctx);
  return (
    <Suspense fallback={<BuildHistorySkeleton />}>
      <BuildHistory projectId={projectId} workspaceId={workspaceId} />
    </Suspense>
  );
}
