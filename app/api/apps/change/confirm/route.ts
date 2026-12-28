import { requireCompliantSession } from '@/lib/auth/requireCompliantSession';
import { getActiveProject } from '@/lib/projects';
import { directChangeConversationService } from '@/lib/services/directChangeConversationService';
import { noActiveProject } from '../_errors';
import { answerChangeStart } from '../_startRoute';

// POST /api/apps/change/confirm (Story MOTIR-9816 · MOTIR-13582) — confirm the Change
// summary the thread ends on. Body `{ summaryTurnId, projectId? }`. Writes ONE change
// record and starts ONE change job, and answers `{ changeId, jobId }`.
//
// Needs `app:deploy`: a change that is written goes online by itself, so only a person
// who may put the app online may start one. The project and workspace come from
// the active-project context, never the request. Nothing is written to the
// app's repository here, and no plan or work item is created.
//
// Refusals: 403 without the permission, 404 for a project the caller cannot see, 409 for
// a project that was not built directly, a first build that has not succeeded, a summary
// that is not current, a change already running (with the running change) or an app with
// no stored key, 402 for no credit or an exhausted budget, 503 for an unreadable standing.
export async function POST(request: Request): Promise<Response> {
  const gate = await requireCompliantSession();
  if (!gate.ok) return gate.response;

  const ctx = await getActiveProject();
  if (!ctx) return noActiveProject();

  return answerChangeStart(request, ctx, 'summaryTurnId', (active, summaryTurnId) =>
    directChangeConversationService.confirmChangeSummary(active, summaryTurnId),
  );
}
