import { generationJobService } from '@/lib/services/generationJobService';
import { answerControl, badRequest, openControl } from '../_controlRoute';

const ANSWERS = ['keep_building', 'finish_up'] as const;

/** The answer a check-in body carries, or null when it carries none of the two. */
async function readAnswer(request: Request): Promise<(typeof ANSWERS)[number] | null> {
  const body: unknown = await request.json().catch(() => null);
  const answer = (body as { answer?: unknown } | null)?.answer;
  return ANSWERS.find((known) => known === answer) ?? null;
}

// POST /api/generation-jobs/<id>/check-in (Story MOTIR-13273 · MOTIR-13750) — answer the
// question a job asks when its app has spent 80% of its budget. Body
// `{ "answer": "keep_building" | "finish_up" }`; anything else is a 400 and reaches no job.
//
// The gates and refusals are the stop door's (`../_controlRoute.ts`). 409 `job_not_paused`
// for a job that is not waiting for an answer, a pause someone else answered first included;
// 409 `check_in_unavailable` when the build cannot start again, and it stays paused.
//
// NOT rate-limited: it submits no model job of its own.
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const opened = await openControl();
  if (!opened.ok) return opened.response;
  const answer = await readAnswer(request);
  if (!answer) return badRequest('`answer` must be `keep_building` or `finish_up`.');
  return answerControl(opened.ctx, params, (target, scope) =>
    generationJobService.answerCheckIn({ ...target, answer }, scope),
  );
}
