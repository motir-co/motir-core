import type { DispatchRunOrigin, Prisma } from '@/generated/prisma/client';
import {
  ReviewGateNotFoundError,
  ReviewVerdictAnswerExistsError,
  ReviewRunTokenRequiredError,
  ReviewStaleError,
  ReviewVerdictAlreadySubmittedError,
  type ReviewStaleCause,
} from '@/lib/agentReview/errors';
import { deliveryMemberVersion, deliverySetVersion } from '@/lib/approvalGates/deliverySetVersion';
import { membersOf } from '@/lib/approvalGates/memberVersion';
import { HOSTED_REVIEW_HARNESS } from '@/lib/agentReview/reviewState';
import {
  ApprovalGateAlreadyDecidedError,
  ApprovalGateNotFoundError,
  ApprovalGateStaleSubjectError,
  ApprovalGateSupersededError,
} from '@/lib/approvalGates/errors';
import {
  assembleReviewPrompt,
  type ReviewCriteriaGroupForPrompt,
  type ReviewPullRequestForPrompt,
  type ReviewRunRecordForPrompt,
  type ReviewVerdict,
} from '@/lib/dispatch/reviewPromptTemplate';
import type {
  AgentReviewVerdictResultDto,
  ReviewLoggedBugDto,
  ReviewPromptDto,
  ReviewPullRequestDto,
} from '@/lib/dto/agentReview';
import { deliverablesOf, splitPlanBody } from '@/lib/markdown/planBody';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import { approvalGateRepository } from '@/lib/repositories/approvalGateRepository';
import { dispatchRunCardRepository } from '@/lib/repositories/dispatchRunCardRepository';
import { dispatchRunEventRepository } from '@/lib/repositories/dispatchRunEventRepository';
import { dispatchRunRepository } from '@/lib/repositories/dispatchRunRepository';
import { reviewVerdictRecordRepository } from '@/lib/repositories/reviewVerdictRecordRepository';
import {
  runDiscrepancyRecordRepository,
  type RunDiscrepancyRecordWithEntries,
} from '@/lib/repositories/runDiscrepancyRecordRepository';
import { reviewVerdictRecordService } from '@/lib/services/reviewVerdictRecordService';
import { workItemDeliveryRepository } from '@/lib/repositories/workItemDeliveryRepository';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import { approvalGatesService } from '@/lib/services/approvalGatesService';
import { recomputeWorkItemFixReason } from '@/lib/services/fixReasonService';
import { DISPATCH_RUN_EVENT_LIMIT } from '@/lib/services/dispatchRunService';
import { reviewBotPostService } from '@/lib/services/reviewBotPostService';
import {
  reviewBugFilingService,
  withLoggedBugs,
  type ReviewBugInput,
} from '@/lib/services/reviewBugFilingService';
import { reviewConventionsService } from '@/lib/services/reviewConventionsService';
import {
  applySendBack,
  decidedAt,
  reviewSubjectDeliveries,
} from '@/lib/services/reviewVerdictService';
import { testInstructionsService } from '@/lib/services/testInstructionsService';
import { workItemsService } from '@/lib/services/workItemsService';
import { workflowsService } from '@/lib/services/workflowsService';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { readProject } from '@/lib/workspaces/tenantRead';

// THE REVIEW RUN's two doors into Motir (Story MOTIR-1626 · MOTIR-6821; ADR
// `docs/decisions/hosted-agent-run.md` §3's pointer and §8.2–§8.4, `approval-gates.md`
// §12.3–§12.5): the REVIEW PROMPT it reads, and the VERDICT it submits.
//
// ⚠️ BOTH ARE A REVIEW RUN'S OWN CREDENTIAL AND NOTHING ELSE. A run token cannot use the
// MCP (`lib/mcp/auth.ts`), so these are run-token REST routes — and they answer ONLY the
// token of a `command: review` run (`ReviewRunTokenRequiredError`, 403): not a person's PAT
// or device token, not a BUILD run's token. The card binding is the shared one — the run's
// legs and scope, `runTokenScopeService`, reached through `getWorkItemByIdentifier` — so a
// review run's token naming another card is `DISPATCH_RUN_TOKEN_OUT_OF_SCOPE` (403), the
// answer every run-token route gives.
//
// ⚠️ THE VERDICT DECIDES AS THE RUN'S ATTRIBUTED USER. The token is owned by the run's
// attributed user (§8.1: assignee → reporter → the workspace's stand-in manager), so
// `ctx.userId` IS that user and becomes `decidedById`; the authority column
// (`review_agent`) is what says a machine decided. The decide door still asserts the
// kind's FLOOR (`work_item:edit`) for that user, as it does for a synced decision's actor:
// an attributed user who has since lost edit on the project is refused
// (`PERMISSION_DENIED`, 403) and nothing is decided. The token's own grant
// (`HOSTED_RUN_TOKEN_GRANT`) already holds the key, so no grant widening was needed.

/** The data a `review_verdict` event carries — what the run concluded and what became of it.
 *  `recorded` is a review with no gate (§12.18): the verdict is the review record. */
type VerdictOutcome = 'decided' | 'recorded' | ReviewStaleCause;

interface ReviewRunRef {
  id: string;
  /**
   * Who executes the run (MOTIR-11953): `hosted` for Motir's review container, `instance`
   * for a review in the person's own agent, whose verdict goes to the user-token verdict door
   * with its own harness and model — never to this hosted door.
   */
  origin: DispatchRunOrigin;
  /** The model the run reviewed on — the verdict record's model. */
  model: string | null;
  /**
   * The version a review with NO GATE was opened at (Story MOTIR-11941 · MOTIR-11952,
   * `approval-gates.md` §12.18) — its `run_opened` names `gateId: null` and this version.
   * Null for a run opened for a gate, whose version is the gate's.
   */
  gateOffVersion: string | null;
}

/**
 * The version a run's `run_opened` event opened a GATE-OFF review at, or null when the event
 * names a gate (or is missing). Decided by the event, never the key's prefix, so any review
 * run opened with no gate — hosted, or a My agents review run — reads the same way.
 */
function gateOffVersionOf(data: unknown): string | null {
  if (typeof data !== 'object' || data === null) return null;
  const opened = data as { gateId?: unknown; subjectVersion?: unknown };
  return opened.gateId === null && typeof opened.subjectVersion === 'string'
    ? opened.subjectVersion
    : null;
}

/** The token's run, when it is a REVIEW run — else the refusal. Nothing is read for a PAT. */
async function requireReviewRun(ctx: ServiceContext): Promise<ReviewRunRef> {
  const runId = ctx.tokenDispatchRunId;
  if (runId === undefined) throw new ReviewRunTokenRequiredError();
  return withWorkspaceContext({ userId: ctx.userId, workspaceId: ctx.workspaceId }, async (tx) => {
    const run = await dispatchRunRepository.findById(runId, tx);
    if (!run || run.command !== 'review') throw new ReviewRunTokenRequiredError();
    const opened = await dispatchRunEventRepository.findLatestOfKind(run.id, 'run_opened', tx);
    return {
      id: run.id,
      origin: run.origin,
      model: run.model,
      gateOffVersion: gateOffVersionOf(opened?.data),
    };
  });
}

function pullRequestUrl(repository: string, number: number): string {
  return `https://github.com/${repository}/pull/${number}`;
}

/**
 * Record a verdict on the RUN — the one `review_verdict` event (§12.5: *"recorded on the
 * review RUN … names the verdict and the version it was about"*). Under the run's row lock,
 * so two appends cannot allocate the same `seq`. On the card's LEG when the run holds one,
 * else run-scoped. A run already at the event ceiling records nothing: the ceiling is the
 * ingest's, and a verdict's outcome is already on the gate (decided) or moot (late).
 */
async function recordVerdict(
  run: ReviewRunRef,
  workItemId: string,
  data: {
    verdict: ReviewVerdict;
    subjectVersion: string;
    outcome: VerdictOutcome;
    gateId: string | null;
    summaryMd: string | null;
    /** The keys of the bugs the verdict logged (MOTIR-10513), in its order — written onto
     *  the event only when there is one, so a verdict that logs none keeps its shape. */
    bugKeys: string[];
  },
  ctx: ServiceContext,
): Promise<void> {
  await withWorkspaceContext({ userId: ctx.userId, workspaceId: ctx.workspaceId }, async (tx) => {
    await dispatchRunRepository.findTerminalStateForUpdate(run.id, tx);
    if ((await dispatchRunEventRepository.countByRun(run.id, tx)) >= DISPATCH_RUN_EVENT_LIMIT) {
      return;
    }
    const { bugKeys, ...rest } = data;
    const eventData = bugKeys.length > 0 ? { ...rest, bugKeys } : rest;
    const leg = await dispatchRunCardRepository.findByRunAndWorkItem(run.id, workItemId, tx);
    const seq = ((await dispatchRunEventRepository.maxSeq(run.id, tx)) ?? 0) + 1;
    await dispatchRunEventRepository.createMany(
      [
        {
          workspaceId: ctx.workspaceId,
          dispatchRunId: run.id,
          dispatchRunCardId: leg?.id ?? null,
          seq,
          kind: 'review_verdict',
          reportedBy: 'cli',
          data: eventData,
        },
      ],
      tx,
    );
  });
}

/**
 * The hosted verdict's REVIEW VERDICT RECORD (Story MOTIR-10327 · MOTIR-10333;
 * `approval-gates.md` §12.12–§12.13) — written after the decide commits, beside the run's
 * own event, so every agent verdict, hosted or from a person's own agent, has one record
 * the bot, the activity and the read model consume. A run's verdict is `decided`, or LATE
 * (a moved version, a withdrawn review) or SECOND (a review already decided). An
 * answering record already at the version (a gate-off verdict before the switch went on)
 * makes a `decided` one `second` instead, so the index's one-answer rule holds.
 */
async function recordVerdictRow(
  run: ReviewRunRef,
  item: { id: string; projectId: string },
  data: {
    verdict: ReviewVerdict;
    subjectVersion: string;
    outcome: 'decided' | 'late' | 'second';
    gateId: string | null;
    summaryMd: string | null;
    findingsMd: string | null;
  },
  ctx: ServiceContext,
): Promise<void> {
  const write = (outcome: 'decided' | 'late' | 'second') =>
    withWorkspaceContext({ userId: ctx.userId, workspaceId: ctx.workspaceId }, async (tx) => {
      const record = await reviewVerdictRecordService.record(
        {
          workspaceId: ctx.workspaceId,
          projectId: item.projectId,
          workItemId: item.id,
          gateId: data.gateId,
          subjectVersion: data.subjectVersion,
          verdict: data.verdict,
          outcome,
          summaryMd: data.summaryMd,
          findingsMd: data.findingsMd,
          checklist: [],
          submittedById: ctx.userId,
          harness: HOSTED_REVIEW_HARNESS,
          model: run.model ?? 'unknown',
        },
        tx,
      );
      // A decided verdict is posted on the pull requests once this commits (MOTIR-10335);
      // a late or second one is history and is never posted.
      if (outcome === 'decided') {
        reviewBotPostService.requestPostAfterCommit(ctx.workspaceId, record.id);
      }
    });
  try {
    await write(data.outcome);
  } catch (err) {
    /* v8 ignore next 2 -- needs a gate-off record at the very version a review was then
       raised over and decided by this run. */
    if (data.outcome === 'decided' && err instanceof ReviewVerdictAnswerExistsError) {
      await write('second');
      return;
    }
    throw err;
  }
}

/** The run target's subtree with each card's body (MOTIR-10336) — one recursive read and
 *  one batched body read, inside the run's workspace context, so a card of another
 *  workspace can never appear. */
async function readCriteriaTree(rootId: string, tx: Prisma.TransactionClient) {
  const rows = await workItemRepository.findSubtree(rootId, tx);
  const bodies = await workItemRepository.findByIds(
    rows.map((r) => r.id),
    tx,
  );
  const byId = new Map(bodies.map((b) => [b.id, b]));
  return rows.flatMap((row) => {
    const full = byId.get(row.id);
    return full ? [{ ...row, descriptionMd: full.descriptionMd, archivedAt: full.archivedAt }] : [];
  });
}

/**
 * The CRITERIA CHECKLIST groups (MOTIR-10336): the run target first, then its descendants
 * BREADTH-FIRST — each level by its parent's order, then by position — so the order is the
 * tree's and stable. Every card's criteria are split by `splitPlanBody`, exactly as the
 * run target's. A card is `skipped` when archived or cancelled, `done` when its status is
 * in the project's done category.
 */
async function criteriaTreeOf(
  rows: Awaited<ReturnType<typeof readCriteriaTree>>,
  projectId: string,
  workspaceId: string,
): Promise<ReviewCriteriaGroupForPrompt[]> {
  const root = rows.find((r) => r.depth === 1);
  /* v8 ignore next -- the subtree read always returns its root. */
  if (!root) return [];
  const statuses = await workflowsService.listStatusesByProject(projectId, workspaceId);
  const doneKeys = new Set(statuses.filter((st) => st.category === 'done').map((st) => st.key));
  const children = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.parentId || row.depth === 1) continue;
    const list = children.get(row.parentId) ?? [];
    list.push(row);
    children.set(row.parentId, list);
  }
  for (const list of children.values()) {
    list.sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
  }
  const ordered: typeof rows = [];
  const queue = [root];
  while (queue.length > 0) {
    const next = queue.shift()!;
    ordered.push(next);
    queue.push(...(children.get(next.id) ?? []));
  }
  return ordered.map((row) => ({
    key: row.identifier,
    title: row.title,
    state:
      row.depth > 1 && (row.archivedAt !== null || row.status === 'cancelled')
        ? 'skipped'
        : row.depth > 1 && doneKeys.has(row.status)
          ? 'done'
          : 'open',
    criteria: splitPlanBody(row.descriptionMd).acceptanceCriteria,
    deliverables: deliverablesOf(row.descriptionMd),
  }));
}

/**
 * What the runs recorded about each card the review covers (MOTIR-13638), in the checklist's order:
 * the deviations from the plan, then the decisions, of every record a card holds. A skipped card is
 * not reviewed, so its record is left out; a card with none is absent.
 */
function runRecordsOf(
  groups: readonly ReviewCriteriaGroupForPrompt[],
  rows: Awaited<ReturnType<typeof readCriteriaTree>>,
  records: readonly RunDiscrepancyRecordWithEntries[],
): ReviewRunRecordForPrompt[] {
  const idOf = new Map(rows.map((row) => [row.identifier, row.id]));
  return groups
    .filter((group) => group.state !== 'skipped')
    .map((group) => ({
      key: group.key,
      entries: records
        .filter((record) => record.workItemId === idOf.get(group.key))
        .flatMap((record) => record.entries)
        .map((entry) => ({
          kind: entry.kind === 'point' ? ('deviation' as const) : ('decision' as const),
          planText: entry.planText,
          outcomeText: entry.outcomeText,
          why: entry.why,
          alternatives: entry.alternatives,
        })),
    }))
    .filter((record) => record.entries.length > 0);
}

async function hasVerdict(run: ReviewRunRef, ctx: ServiceContext): Promise<boolean> {
  const prior = await withWorkspaceContext(
    { userId: ctx.userId, workspaceId: ctx.workspaceId },
    (tx: Prisma.TransactionClient) =>
      dispatchRunEventRepository.findLatestOfKind(run.id, 'review_verdict', tx),
  );
  return prior !== null;
}

/** A decide-door refusal that makes a verdict LATE, or null for any other error. */
function staleCauseOf(err: unknown): ReviewStaleCause | null {
  if (err instanceof ApprovalGateSupersededError) return 'superseded';
  if (err instanceof ApprovalGateAlreadyDecidedError) return 'already_decided';
  if (err instanceof ApprovalGateStaleSubjectError) return 'stale_version';
  return null;
}

/** What the gate-off first pass found — a refusal, a gate to decide, or the stored record. */
type GateOffPass =
  | { refused: 'stale_version' | 'already_decided'; gateId: string | null }
  | { decide: true }
  | { recorded: { id: string; createdAt: Date } };

/**
 * A REVIEW WITH NO GATE's verdict (Story MOTIR-11941 · MOTIR-11952; `approval-gates.md`
 * §12.18, §12.12–§12.14) — the user-token door's branch order (`reviewVerdictService.submit`),
 * fed by the run and measured at the item's CURRENT own version, in ONE transaction:
 *
 *   1. LATE — the verdict's version is not the current one;
 *   2. SECOND — an answering record, or a decided review gate, already at that version;
 *   3. an AWAITING `agent_review` gate at that version (Review was turned on while the run
 *      ran) — the caller decides it exactly as a gate-on run does;
 *   4. otherwise RECORDED — the verdict is the review record, posted by the bot after
 *      commit; a send-back withdraws an awaiting approve-and-merge gate under
 *      `agent_changes_requested` and recomputes To fix, in the same transaction.
 *
 * The helpers are the door's own (exported, never copied), so the two doors cannot drift.
 * A concurrent answer at the version loses on the partial unique index and is stored SECOND.
 */
async function gateOffPass(
  run: ReviewRunRef,
  item: { id: string; identifier: string; projectId: string; parentId: string | null },
  input: { subjectVersion: string; verdict: ReviewVerdict },
  text: { summaryMd: string | null; findingsMd: string | null },
  ctx: ServiceContext,
): Promise<GateOffPass> {
  const scope = { userId: ctx.userId, workspaceId: ctx.workspaceId };
  try {
    return await withWorkspaceContext(scope, async (tx): Promise<GateOffPass> => {
      const deliveries = await reviewSubjectDeliveries(
        item,
        await workItemDeliveryRepository.listByWorkItemWithChecks(item.id, tx),
        ctx.workspaceId,
        tx,
      );
      const current = deliverySetVersion(deliveries.map((d) => deliveryMemberVersion(d)));
      const review = await approvalGateRepository.findLatestByWorkItem(item.id, 'agent_review', tx);
      const reviewAtVersion = review?.subjectVersion === input.subjectVersion ? review : null;
      if (current === null || input.subjectVersion !== current) {
        return { refused: 'stale_version', gateId: reviewAtVersion?.id ?? null };
      }
      const answered = await reviewVerdictRecordRepository.findAnswerAt(item.id, current, tx);
      if (answered || decidedAt(review, current)) {
        return { refused: 'already_decided', gateId: reviewAtVersion?.id ?? null };
      }
      if (review && review.state === 'awaiting' && review.subjectVersion === current) {
        return { decide: true };
      }
      const recorded = await reviewVerdictRecordService.record(
        {
          workspaceId: ctx.workspaceId,
          projectId: item.projectId,
          workItemId: item.id,
          gateId: null,
          subjectVersion: current,
          verdict: input.verdict,
          outcome: 'recorded',
          summaryMd: text.summaryMd,
          findingsMd: text.findingsMd,
          checklist: [],
          submittedById: ctx.userId,
          harness: HOSTED_REVIEW_HARNESS,
          model: run.model ?? 'unknown',
        },
        tx,
      );
      reviewBotPostService.requestPostAfterCommit(ctx.workspaceId, recorded.id);
      if (input.verdict === 'changes_requested') await applySendBack(item.id, tx);
      await recomputeWorkItemFixReason(item.id, tx);
      return { recorded: { id: recorded.id, createdAt: recorded.createdAt } };
    });
  } catch (err) {
    /* v8 ignore next 4 -- race-only: another door's answer at this version committed between
       the `findAnswerAt` read above and this insert, and the partial unique index refused it. */
    if (err instanceof ReviewVerdictAnswerExistsError) {
      return { refused: 'already_decided', gateId: null };
    }
    throw err;
  }
}

export const agentReviewRunService = {
  /**
   * THE REVIEW PROMPT (§8.2) — the card's two bodies, its acceptance criteria, its
   * published How to test, and every pull request of the delivery set at the REVIEWED
   * head: the one the card's `agent_review` gate names (the awaiting one, else the latest),
   * never a head read now. A READ: nothing is written.
   */
  async getReviewPrompt(
    projectId: string,
    identifier: string,
    ctx: ServiceContext,
  ): Promise<ReviewPromptDto> {
    const run = await requireReviewRun(ctx);
    const project = await readProject(projectId, ctx);
    if (!project || project.workspaceId !== ctx.workspaceId) {
      throw new ProjectNotFoundError(projectId);
    }
    // The card binding — the run's own cards only (`runTokenScopeService`).
    const item = await workItemsService.getWorkItemByIdentifier(projectId, identifier, ctx);

    // ⚠️ A REVIEW WITH NO GATE IS REVIEWED AT THE RUN'S VERSION (§12.18), read off its
    // `run_opened`, never a gate's — the item may have no `agent_review` gate at all. A run
    // opened for a gate keeps reading the gate's version, and still refuses without one.
    const { reviewed, deliveries, tree } = await withWorkspaceContext(
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      async (tx) => {
        if (run.gateOffVersion !== null) {
          return {
            reviewed: { gateId: null, subjectVersion: run.gateOffVersion },
            deliveries: await workItemDeliveryRepository.listByWorkItemWithChecks(item.id, tx),
            tree: await readCriteriaTree(item.id, tx),
          };
        }
        const found = await approvalGateRepository.findLatestByWorkItem(
          item.id,
          'agent_review',
          tx,
        );
        return {
          reviewed: found?.subjectVersion
            ? { gateId: found.id, subjectVersion: found.subjectVersion }
            : null,
          deliveries: found
            ? await workItemDeliveryRepository.listByWorkItemWithChecks(found.subjectId, tx)
            : [],
          tree: await readCriteriaTree(item.id, tx),
        };
      },
    );
    if (!reviewed) throw new ReviewGateNotFoundError(item.identifier);

    const howToTest = await testInstructionsService.getCurrentByIdentifier(
      projectId,
      identifier,
      ctx,
    );

    // Each member AS THE GATE NAMES IT — repository, number and the reviewed head — with
    // the branch names Motir holds for that pull request beside it.
    const pullRequests: ReviewPullRequestForPrompt[] = membersOf(reviewed.subjectVersion).map(
      (member) => {
        const row = deliveries.find(
          (d) =>
            `${d.repo.owner}/${d.repo.name}` === member.repo &&
            d.pullRequest.number === member.number,
        );
        return {
          repository: member.repo,
          number: member.number,
          headSha: member.headSha,
          baseBranch: row?.pullRequest.baseRef ?? null,
          headBranch: row?.pullRequest.headRef ?? null,
          title: row?.pullRequest.title ?? null,
          url: pullRequestUrl(member.repo, member.number),
        };
      },
    );

    // Each distinct repository's coding convention (MOTIR-6904, §8.5) — read over the
    // service credential, concurrently; an absent one is reviewed against the card alone
    // and never refuses the prompt.
    const conventions = await reviewConventionsService.resolveReviewConventions(
      { workspaceId: ctx.workspaceId, projectId },
      pullRequests.map((pr) => pr.repository),
    );

    // The not-done bugs already filed against the card (MOTIR-10513, §8.7), so a defect
    // the verdict cannot carry is not logged twice.
    const openBugs = await reviewBugFilingService.listOpenBugs(item, ctx.workspaceId);

    const criteriaTree = await criteriaTreeOf(tree, projectId, ctx.workspaceId);
    const recorded = await withWorkspaceContext(
      { userId: ctx.userId, workspaceId: ctx.workspaceId },
      (tx) =>
        runDiscrepancyRecordRepository.listByWorkItems(
          tree.map((row) => row.id),
          tx,
        ),
    );

    const { prompt } = assembleReviewPrompt({
      key: item.identifier,
      title: item.title,
      projectName: project.name,
      descriptionMd: item.descriptionMd,
      explanationMd: item.explanationMd,
      howToTestMd: howToTest.record?.bodyMd ?? null,
      subjectVersion: reviewed.subjectVersion,
      pullRequests,
      conventions,
      criteriaTree,
      runRecords: runRecordsOf(criteriaTree, tree, recorded),
      openBugs,
    });

    return {
      key: item.identifier,
      gateId: reviewed.gateId,
      subjectVersion: reviewed.subjectVersion,
      pullRequests: pullRequests.map(
        (pr): ReviewPullRequestDto => ({
          repository: pr.repository,
          number: pr.number,
          headSha: pr.headSha,
          baseBranch: pr.baseBranch,
          headBranch: pr.headBranch,
          url: pr.url,
        }),
      ),
      prompt,
    };
  },

  /**
   * THE VERDICT (§8.4; `approval-gates.md` §12.3–§12.5) — decides the card's
   * `agent_review` gate as `review_agent` through `approvalGatesService.decideAgentReview`:
   * `pass` → `approved` (the door raises the approve-and-merge gate for the SAME version),
   * `changes_requested` → the findings are the gate's note, verbatim, and nothing moves.
   *
   * - ONE verdict per run: a run that has already submitted one — accepted or late — is
   *   refused (`ReviewVerdictAlreadySubmittedError`, 409) and nothing is recorded.
   * - A LATE verdict — a version that is not the gate's, a set that moved, a gate already
   *   superseded or decided — is RECORDED on the run (a `review_verdict` event naming the
   *   verdict, the version and why it was late) and decides nothing (`ReviewStaleError`,
   *   409 `REVIEW_STALE`).
   * - An accepted verdict is recorded on the run too, AFTER the decide commits (the door
   *   owns its own transaction). If that append failed, the gate is still decided; a retry
   *   then finds the gate decided and is recorded late — the gate row is the truth.
   *
   * The summary (≤ 500 characters) has no column on the gate (the record, §8.4, names
   * findings only): it rides the run's event, and becomes the gate's note on a `pass` that
   * carries no findings, so a pass is never recorded with nothing said.
   */
  async submitVerdict(
    projectId: string,
    identifier: string,
    input: {
      subjectVersion: string;
      verdict: ReviewVerdict;
      summaryMd?: string | null;
      findingsMd?: string | null;
      bugs?: readonly ReviewBugInput[];
    },
    ctx: ServiceContext,
  ): Promise<AgentReviewVerdictResultDto> {
    const run = await requireReviewRun(ctx);
    // An own-agent review (MOTIR-11953) submits to the user-token verdict door, which records
    // its harness and model; here it would be recorded as Motir's hosted review.
    if (run.origin === 'instance') throw new ReviewRunTokenRequiredError();
    const item = await workItemsService.getWorkItemByIdentifier(projectId, identifier, ctx);
    if (await hasVerdict(run, ctx)) throw new ReviewVerdictAlreadySubmittedError(run.id);

    // ⚠️ THE BUGS ARE FILED BEFORE THE DECIDE (MOTIR-10513, §8.7), so the gate's note, the
    // run's event and the verdict record all name them. A bug is a defect the verdict does
    // not cover — code the change did not touch, another card's — so a verdict that then
    // turns out LATE does not retire it, and the next review finds it already filed.
    const loggedBugs: ReviewLoggedBugDto[] = await reviewBugFilingService.fileReviewBugs(
      item,
      input.bugs ?? [],
      input.subjectVersion,
      ctx,
    );
    const bugKeys = loggedBugs.map((b) => b.key);

    const summaryMd = input.summaryMd?.trim() ? input.summaryMd.trim() : null;
    const rawFindingsMd = input.findingsMd?.trim() ? input.findingsMd : null;
    const findingsMd = withLoggedBugs(rawFindingsMd, loggedBugs);
    const noteMd = withLoggedBugs(rawFindingsMd ?? summaryMd, loggedBugs);
    const record = (outcome: VerdictOutcome, gateId: string | null) =>
      recordVerdict(
        run,
        item.id,
        {
          verdict: input.verdict,
          subjectVersion: input.subjectVersion,
          outcome,
          gateId,
          summaryMd,
          bugKeys,
        },
        ctx,
      );

    // ⚠️ A REVIEW WITH NO GATE (§12.18) answers as the user-token door does. Only an
    // awaiting gate at the run's version — Review turned on while it ran — falls through to
    // the gate-on decide below; every gate-on run takes none of this.
    if (run.gateOffVersion !== null) {
      const pass = await gateOffPass(run, item, input, { summaryMd, findingsMd }, ctx);
      if ('refused' in pass) {
        await record(pass.refused, pass.gateId);
        await recordVerdictRow(
          run,
          item,
          {
            verdict: input.verdict,
            subjectVersion: input.subjectVersion,
            outcome: pass.refused === 'already_decided' ? 'second' : 'late',
            gateId: pass.gateId,
            summaryMd,
            findingsMd,
          },
          ctx,
        );
        throw new ReviewStaleError(pass.refused, input.subjectVersion, bugKeys);
      }
      if ('recorded' in pass) {
        await record('recorded', null);
        return {
          key: item.identifier,
          gateId: null,
          outcome: 'recorded',
          verdict: input.verdict,
          state: input.verdict === 'pass' ? 'approved' : 'changes_requested',
          subjectVersion: input.subjectVersion,
          decidedAt: pass.recorded.createdAt.toISOString(),
          bugs: loggedBugs,
        };
      }
    }

    let decided;
    try {
      decided = await approvalGatesService.decideAgentReview(
        {
          workItemId: item.id,
          subjectVersion: input.subjectVersion,
          verdict: input.verdict,
          noteMd,
        },
        ctx,
      );
    } catch (err) {
      const cause = staleCauseOf(err);
      if (cause) {
        const gate = await withWorkspaceContext(
          { userId: ctx.userId, workspaceId: ctx.workspaceId },
          (tx) => approvalGateRepository.findLatestByWorkItem(item.id, 'agent_review', tx),
        );
        await record(cause, gate?.id ?? null);
        await recordVerdictRow(
          run,
          item,
          {
            verdict: input.verdict,
            subjectVersion: input.subjectVersion,
            outcome: cause === 'already_decided' ? 'second' : 'late',
            gateId: gate?.id ?? null,
            summaryMd,
            findingsMd,
          },
          ctx,
        );
        throw new ReviewStaleError(cause, input.subjectVersion, bugKeys);
      }
      if (err instanceof ApprovalGateNotFoundError) {
        throw new ReviewGateNotFoundError(item.identifier);
      }
      throw err;
    }

    await record('decided', decided.gate.id);
    await recordVerdictRow(
      run,
      item,
      {
        verdict: input.verdict,
        subjectVersion: input.subjectVersion,
        outcome: 'decided',
        gateId: decided.gate.id,
        summaryMd,
        findingsMd,
      },
      ctx,
    );
    return {
      key: item.identifier,
      gateId: decided.gate.id,
      outcome: 'decided',
      verdict: input.verdict,
      state: input.verdict === 'pass' ? 'approved' : 'changes_requested',
      subjectVersion: decided.gate.subjectVersion ?? input.subjectVersion,
      decidedAt: decided.gate.decidedAt ?? new Date().toISOString(),
      bugs: loggedBugs,
    };
  },
};
