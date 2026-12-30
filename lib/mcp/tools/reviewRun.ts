import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  ReviewNothingToReviewError,
  ReviewTargetNotRunTargetError,
} from '@/lib/agentReview/errors';
import type { RunningReviewDto } from '@/lib/dto/agentReview';
import { skillReviewRunService } from '@/lib/services/skillReviewRunService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import type { McpContextResolver } from '../context';
import { exempt } from '../payloads/define';
import { toToolError, toolError, toolOk } from '../toolResult';
import { harnessField, modelField } from './workItemRun';
import { resolveWorkItemByKey, workItemKeyField } from './workItemRef';

// `start_review_run` (MOTIR-13771; `agent-reported-runs.md` AMENDMENT 1, `approval-gates.md`
// §12.19) — an agent running the `motir review` skill says its review has begun, so the card
// reads *Reviewing* from that moment and not only once the verdict is in.
//
// ⚠️ NOT `start_work_item_run` WITH A FLAG. That tool opens a BUILD over a claim, and its
// delivered close names the implementer. A review holds no claim, moves nothing on the card
// and implements nothing, so it has its own door, its own permission reading (whoever may
// submit the verdict) and its own answer: `already_running`, which a build never gets.
//
// The run is then reported and closed with the shared tools, by its `runId`:
// `report_action { key, runId, action }` and `close_work_item_run`. The service decides
// everything; this file shapes arguments in and answers out.

export const START_REVIEW_RUN_TOOL_NAME = 'start_review_run';

/** One review session's own name for itself. No colon: the run key is split on them. */
const REQUEST_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const inputSchema = {
  key: workItemKeyField,
  harness: harnessField,
  model: modelField,
  requestKey: z
    .string()
    .regex(REQUEST_KEY_PATTERN)
    .describe(
      'A value you make up once for this review and send every time you call for it — 1-64 ' +
        'letters, digits, `-` or `_`. The same value again answers the run you already opened ' +
        '(`mine`) instead of telling you another review is running.',
    ),
};

/** Where the review already running runs, in one phrase. */
function whereOf(running: RunningReviewDto): string {
  if (running.origin === 'hosted') return 'in Motir agent';
  return running.agentName ? `in ${running.agentName}` : 'in an agent';
}

/** `start_review_run` — open the caller's review run of one card. */
export async function runStartReviewRun(
  args: { key: string; harness: string; model?: string | undefined; requestKey: string },
  ctx: ServiceContext,
): Promise<CallToolResult> {
  try {
    const item = await resolveWorkItemByKey(args.key, ctx);
    const started = await skillReviewRunService.start(
      item.projectId,
      item.identifier,
      { harness: args.harness, model: args.model, requestKey: args.requestKey },
      ctx,
    );
    if (started.outcome === 'already_running') {
      const { running } = started;
      const who = running.byCaller ? 'you' : (running.startedByName ?? 'someone');
      return toolOk(
        `NOT started: ${started.key} is already being reviewed ${whereOf(running)}, started by ` +
          `${who} at ${running.startedAt} (run ${running.runId}). One review of a card runs at a ` +
          'time: tell the person where it runs, and stop.' +
          (running.byCaller && running.origin === 'local'
            ? ' If that session is gone, close_work_item_run with this run id ends it.'
            : ''),
        exempt(START_REVIEW_RUN_TOOL_NAME, {
          outcome: 'already_running',
          key: started.key,
          runId: null,
          running,
        }),
      );
    }
    return toolOk(
      `${started.outcome === 'started' ? 'Started' : 'Already yours:'} review run ` +
        `${started.runId} on ${started.key}, at ${started.subjectVersion}.\n` +
        'Call report_action with `key`, this `runId` and a one-line `action` before every step, ' +
        'and at least every 20 minutes: only that keeps a review run alive, and one silent for ' +
        '60 minutes is closed. A verdict that is accepted ends the run. On any other exit call ' +
        'close_work_item_run.',
      exempt(START_REVIEW_RUN_TOOL_NAME, {
        outcome: started.outcome,
        key: started.key,
        runId: started.runId,
        subjectVersion: started.subjectVersion,
        gateId: started.gateId,
      }),
    );
  } catch (err) {
    // The verdict door's own refusals of the card, answered before the review is done.
    if (err instanceof ReviewTargetNotRunTargetError || err instanceof ReviewNothingToReviewError) {
      return toolError(err.code, err.message);
    }
    return toToolError(err);
  }
}

export function registerStartReviewRun(
  server: McpServer,
  resolveContext: McpContextResolver,
): void {
  server.registerTool(
    START_REVIEW_RUN_TOOL_NAME,
    {
      title: 'Start your review run',
      description:
        'Say YOUR review of a RUN-TARGET card has begun — what `motir review` calls before it ' +
        'reads the code — so the card reads Reviewing, with your harness, when it started and a ' +
        'link to the run. Needs `work_item:edit` on the card, like the verdict itself, and NO ' +
        'claim: it changes no status, no assignee and no implementer. Answers `started` with ' +
        'the `runId`; `mine` when this `requestKey` already opened it (carry on with that run); ' +
        'or `already_running` with who is reviewing, where and since when, which opens nothing ' +
        '— tell the person and stop. Then call `report_action` with that `runId` before every ' +
        'step and at least every 20 minutes: a review run is kept alive by nothing else, and ' +
        'one silent for 60 minutes is closed. `submit_review_verdict` ends the run with a ' +
        'verdict it accepts; on every other exit call `close_work_item_run`. REFUSALS: ' +
        '`REVIEW_TARGET_NOT_RUN_TARGET` names the card to review instead; ' +
        '`REVIEW_NOTHING_TO_REVIEW` — it delivers no pull request. A review with no run can ' +
        'still submit its verdict.',
      inputSchema,
    },
    async (args, extra) => runStartReviewRun(args, resolveContext(extra)),
  );
}
