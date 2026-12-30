import { generationJobService } from '@/lib/services/generationJobService';
import { answerControl, openControl } from '../_controlRoute';

// POST /api/generation-jobs/<id>/stop (Story MOTIR-13273 · MOTIR-13750) — ask a queued or
// running job to stop, a first build and a change alike. No body. The job ends at the end
// of the stage it is on, so the answer says the request was recorded and nothing more.
//
// The project comes from the active-project context, never the request. The service asks
// `app:deploy` (R109): a caller without it gets 403 naming the key, whatever the page draws.
// A job of another project or none at all answers one 404, an ended job 409.
//
// NOT rate-limited: it submits no model job.
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const opened = await openControl();
  if (!opened.ok) return opened.response;
  return answerControl(opened.ctx, params, (target, scope) =>
    generationJobService.requestStop(target, scope),
  );
}
