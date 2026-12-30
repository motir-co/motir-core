import { NextResponse } from 'next/server';
import { requireCompliantWorkspaceContext } from '@/lib/auth/requireCompliantSession';
import { ProjectAccessDeniedError } from '@/lib/projects/errors';
import { workItemsService } from '@/lib/services/workItemsService';
import { WorkItemNotFoundError } from '@/lib/workItems/errors';

// GET /api/work-items/[id]/development (bug MOTIR-13801) — the pull-request rows of
// one item, re-read by a quick view while it is open (`useQuickViewRead`). Narrow on
// purpose: the peek's whole payload is some twenty reads, and an open view asks again
// every few seconds.
//
// Addressed by the item's id, not by key against the ACTIVE project as `peek` is, so
// a project switched in another tab does not turn an open view's re-reads into 404s.
//
// Members only: a Visitor's quick view carries no pull request, so it never asks.
//
// 404 for an unknown, deleted, cross-workspace or unbrowsable item — never a 403.
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const gate = await requireCompliantWorkspaceContext();
  if (!gate.ok) return gate.response;

  const { id } = await params;
  try {
    return NextResponse.json(await workItemsService.getQuickViewDevelopment(id, gate.ctx), {
      headers: { 'Cache-Control': 'private, no-store' },
    });
  } catch (err) {
    if (err instanceof WorkItemNotFoundError || err instanceof ProjectAccessDeniedError) {
      return NextResponse.json(
        { code: 'NOT_FOUND', error: 'Work item not available.' },
        { status: 404 },
      );
    }
    throw err;
  }
}
