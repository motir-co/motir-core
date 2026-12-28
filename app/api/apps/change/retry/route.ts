import { requireCompliantSession } from '@/lib/auth/requireCompliantSession';
import { getActiveProject } from '@/lib/projects';
import { directChangeConversationService } from '@/lib/services/directChangeConversationService';
import { noActiveProject } from '../_errors';
import { answerChangeStart } from '../_startRoute';

// POST /api/apps/change/retry (Story MOTIR-9816 · MOTIR-13582) — ask again for a change
// whose job failed. Body `{ changeJobId, projectId? }`. Writes ONE new change record with
// the failed change's text and starts ONE new change job, and answers `{ changeId, jobId }`.
// The failed record keeps its outcome.
//
// Needs `app:deploy`, like the confirm. The project and workspace come from the
// active-project context, never the request. It refuses exactly as the
// confirm does, and answers 409 `change_not_retryable` for a job that is not the app's
// current change's job or did not end failed.
export async function POST(request: Request): Promise<Response> {
  const gate = await requireCompliantSession();
  if (!gate.ok) return gate.response;

  const ctx = await getActiveProject();
  if (!ctx) return noActiveProject();

  return answerChangeStart(request, ctx, 'changeJobId', (active, changeJobId) =>
    directChangeConversationService.retryFailedChange(active, changeJobId),
  );
}
