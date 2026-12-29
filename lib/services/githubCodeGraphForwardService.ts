import { enqueueCodeGraphForward } from '@/lib/jobs/codeGraphForward';
import type { CodeGraphForwardData } from '@/lib/jobs/types';
import {
  asRecord,
  logRef,
  nonEmpty,
  readId,
  resolveDeliveryScope as resolveScope,
} from './githubDeliveryScope';

// THE GITHUB → CODE-GRAPH FORWARD (MOTIR-12056 · story MOTIR-11870) — a second
// listener on two webhook deliveries, beside the handling they already get.
//
//   pull_request  opened / reopened / ready_for_review / converted_to_draft
//                                   → state `open`, with `draft` when it is one
//                 closed            → `merged` (with `mergedAt`) or `closed`
//                 head in the SAME repository only — a fork's branch is not one
//                 motir-codegraph holds
//   push          `deleted: true` on `refs/heads/<branch>` → retire `<branch>`
//
// Each enqueues AT MOST ONE `system.code-graph-forward` run, which owns every retry
// (`lib/jobs/definitions/codeGraphForward.ts`).
//
// ⚠️ A DRAFT IS REPORTED OPEN WITH ITS FLAG (MOTIR-13718). motir-codegraph keeps a
// branch only for an open pull request that is not a draft, so both changes of the
// flag are reported: `converted_to_draft` lets the branch go, `ready_for_review`
// keeps it. `draft` travels only when true.
//
// ⚠️ IT RUNS AFTER THE DELIVERY'S EXISTING HANDLING, from `handleEvent`, and cannot
// change its result. `handlePullRequest` returns early on `dequeued`, `enqueued` and
// every unhandled action, and `handlePush` answers a delete `ignored_ref` before it
// resolves anything, so a listener inside either would miss deliveries. Every path
// here is caught and logged: a webhook ack must never fail because of a forward.
//
// ⚠️ NO DEFAULT-BRANCH JUDGEMENT. Whether a branch is the default one is the
// service's call; a pull request whose head is the default branch, or a push that
// deletes it, is forwarded like any other and answered by the service.
//
// ⚠️ THE SCOPE READ IS SHARED with the pull-request head index listener
// (`githubDeliveryScope.ts`, MOTIR-12257), which binds the workspace before it
// reads the organisation.

/** What one listener did; for tests and the log, never part of the delivery's answer. */
export type CodeGraphForwardOutcome =
  | 'enqueued'
  | 'ignored_action'
  | 'fork_head'
  | 'not_open'
  | 'ignored_ref'
  | 'unknown_installation'
  | 'unknown_repo'
  | 'malformed'
  | 'failed';

const BRANCH_REF = 'refs/heads/';

/** An ISO time GitHub wrote, kept as GitHub wrote it, or null when it does not parse. */
function readTime(value: unknown): string | null {
  return nonEmpty(value) && !Number.isNaN(Date.parse(value)) ? value : null;
}

/** One pull request's state, or why the delivery forwards nothing. */
type PullRequestReading =
  | { kind: 'state'; providerRepoId: string; fields: PullRequestFields }
  | { kind: 'skip'; outcome: CodeGraphForwardOutcome; warn?: string };

type PullRequestFields = Pick<
  Extract<CodeGraphForwardData, { kind: 'pull_request_state' }>,
  'ref' | 'pullRequestNumber' | 'state' | 'draft' | 'mergedAt' | 'reportedAt'
>;

function readPullRequest(body: Record<string, unknown>): PullRequestReading {
  const action = body['action'];
  const draftChange = action === 'converted_to_draft' || action === 'ready_for_review';
  if (action !== 'opened' && action !== 'reopened' && action !== 'closed' && !draftChange) {
    return { kind: 'skip', outcome: 'ignored_action' };
  }
  const pr = asRecord(body['pull_request']);
  const head = asRecord(pr?.['head']);
  const repositoryId = readId(asRecord(body['repository'])?.['id']);
  const headRepoId = readId(asRecord(head?.['repo'])?.['id']);
  // A deleted fork's `head.repo` is null; a fork's is another repository.
  if (!repositoryId || headRepoId !== repositoryId) return { kind: 'skip', outcome: 'fork_head' };
  // The flag of a closed pull request can change too; its close is already reported.
  if (draftChange && pr?.['state'] !== 'open') return { kind: 'skip', outcome: 'not_open' };

  const ref = head?.['ref'];
  const number = pr?.['number'];
  const reportedAt = readTime(pr?.['updated_at']);
  if (!nonEmpty(ref) || !Number.isInteger(number) || (number as number) < 1 || !reportedAt) {
    return { kind: 'skip', outcome: 'malformed', warn: 'no head ref, number or updated_at' };
  }
  const fields: PullRequestFields = {
    ref,
    pullRequestNumber: number as number,
    state: action === 'closed' ? (pr?.['merged'] === true ? 'merged' : 'closed') : 'open',
    reportedAt,
  };
  if (fields.state === 'open' && pr?.['draft'] === true) fields.draft = true;
  if (fields.state === 'merged') {
    // A merged report needs its merge time; a guessed `now` would read as a measurement.
    const mergedAt = readTime(pr?.['merged_at']);
    if (!mergedAt) return { kind: 'skip', outcome: 'malformed', warn: 'merged with no merged_at' };
    fields.mergedAt = mergedAt;
  }
  return { kind: 'state', providerRepoId: repositoryId, fields };
}

/** Run one listener: whatever it throws is logged and answered `failed`. */
async function guarded(
  eventType: 'pull_request' | 'push',
  body: Record<string, unknown>,
  listen: () => Promise<CodeGraphForwardOutcome>,
): Promise<CodeGraphForwardOutcome> {
  try {
    return await listen();
  } catch (err) {
    console.error(
      `[githubCodeGraphForward] ${eventType} for ${logRef(body)} forwarded nothing:`,
      err instanceof Error ? err.message : String(err),
    );
    return 'failed';
  }
}

export const githubCodeGraphForwardService = {
  /** A `pull_request` delivery: ONE state report for a same-repository head, or nothing. */
  onPullRequest(body: Record<string, unknown>): Promise<CodeGraphForwardOutcome> {
    return guarded('pull_request', body, async () => {
      const reading = readPullRequest(body);
      if (reading.kind === 'skip') {
        if (reading.warn) {
          console.warn(
            `[githubCodeGraphForward] pull_request for ${logRef(body)} forwarded nothing: ${reading.warn}`,
          );
        }
        return reading.outcome;
      }
      const scope = await resolveScope(body, reading.providerRepoId);
      if (scope.kind !== 'resolved') return scope.kind;
      await enqueueCodeGraphForward({
        kind: 'pull_request_state',
        coreOrganizationId: scope.coreOrganizationId,
        repoRef: scope.repoRef,
        ...reading.fields,
      });
      return 'enqueued';
    });
  },

  /** A `push` delivery: ONE retire for a deleted branch, or nothing. */
  onPush(body: Record<string, unknown>): Promise<CodeGraphForwardOutcome> {
    return guarded('push', body, async () => {
      if (body['deleted'] !== true) return 'ignored_ref';
      const fullRef = body['ref'];
      if (typeof fullRef !== 'string' || !fullRef.startsWith(BRANCH_REF)) return 'ignored_ref';
      const branch = fullRef.slice(BRANCH_REF.length);
      if (branch === '') return 'ignored_ref';
      const repositoryId = readId(asRecord(body['repository'])?.['id']);
      if (!repositoryId) return 'malformed';
      const scope = await resolveScope(body, repositoryId);
      if (scope.kind !== 'resolved') return scope.kind;
      await enqueueCodeGraphForward({
        kind: 'retire',
        coreOrganizationId: scope.coreOrganizationId,
        repoRef: scope.repoRef,
        ref: branch,
      });
      return 'enqueued';
    });
  },
};
