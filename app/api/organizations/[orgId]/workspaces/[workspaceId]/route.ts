import { NextResponse } from 'next/server';
import { requireCompliantSession } from '@/lib/auth/requireCompliantSession';
import { workspacesService } from '@/lib/services/workspacesService';
import { mapOrgError } from '@/lib/organizations/errorResponse';
import {
  WorkspaceHostingBusyError,
  WorkspaceHostingTeardownError,
  WorkspaceNotFoundError,
  type WorkspaceHostingBusyReason,
} from '@/lib/workspaces/errors';

/** What the person reads when the workspace's hosting stops the delete. The
 *  provider's own words stay in the log. */
const HOSTING_UNFINISHED =
  'Motir could not remove everything this workspace hosts, so the workspace was kept. Remove it again to finish.';
const HOSTING_BUSY: Record<WorkspaceHostingBusyReason, string> = {
  handover:
    'The AWS account this workspace hosts its applications in is being handed over. Remove the workspace once the handover has finished.',
  release:
    'An application in this workspace is being released. Remove the workspace once the release has finished.',
  restarted:
    'Something in this workspace started again while it was being removed, so the workspace was kept. Remove it again to finish.',
};

// /api/organizations/[orgId]/workspaces/[workspaceId] (MOTIR-6309) — REMOVE a
// workspace at the org tier, the one interactive door onto deleting one.
// Session-gated (401), then one service call. The service owns every gate: the
// org-Admin capability (404 non-member / 403 Member), and that the workspace is
// this org's (a workspace addressed through another org's URL reads as 404).
// The actor needs NO membership in the workspace itself. What the workspace hosts
// is removed at its providers first (MOTIR-13739): 502 when a provider call failed,
// 409 while a handover or a release is under way; the workspace is kept either way.
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ orgId: string; workspaceId: string }> },
): Promise<Response> {
  const gate = await requireCompliantSession();
  if (!gate.ok) return gate.response;
  const { session } = gate;
  const { orgId, workspaceId } = await params;

  try {
    await workspacesService.removeWorkspaceAsOrgAdmin({
      workspaceId,
      organizationId: orgId,
      actorUserId: session.user.id,
    });
    return NextResponse.json({ ok: true });
  } catch (err) {
    if (err instanceof WorkspaceNotFoundError) {
      return NextResponse.json({ code: err.code, error: err.message }, { status: 404 });
    }
    if (err instanceof WorkspaceHostingTeardownError) {
      return NextResponse.json({ code: err.code, error: HOSTING_UNFINISHED }, { status: 502 });
    }
    if (err instanceof WorkspaceHostingBusyError) {
      return NextResponse.json(
        { code: err.code, error: HOSTING_BUSY[err.reason] },
        { status: 409 },
      );
    }
    const mapped = mapOrgError(err);
    if (mapped) return mapped;
    throw err;
  }
}
