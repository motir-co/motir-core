// The Change conversation's service (Story MOTIR-9816 · MOTIR-13579) — the app's one
// thread, a person's turn sent to Motir, and Motir's reply landed on the thread.
//
// A directly built app keeps being changed in a conversation on its build page. This
// service reads or opens the app's one thread, appends a person's turn, submits ONE
// `app_change_turn` job for it, and — once that job settles — appends Motir's turn: a
// clarifying question, a change summary, or a change-scope refusal that is also
// recorded as a refused request. A confirmed change summary, or the retry of a change
// whose job failed, writes ONE change record and starts ONE change job (MOTIR-13582).
// NOTHING is written to the app's repository here: the change job's container does that.
//
// ⚠️ TENANCY AND NETWORK. Every read and write of the thread and its turns runs inside
// one workspace-bound transaction (`withWorkspaceContext`), and no network call — the
// job submit, the job read, the credit read, the repository-file read — ever sits
// inside one.

import type {
  DirectChangeThread,
  DirectChangeTurn,
  GenerationJobStatus,
  Prisma,
} from '@/generated/prisma/client';
import {
  APP_CHANGE_TURN_MAX,
  parseAppChangeTurn,
  type AppChangeManifestEntry,
  type AppChangeTurnContext,
  type AppChangeTurnResult,
} from '@/lib/ai/appChangeTurn';
import { MotirAiOutOfCreditsError } from '@/lib/ai/errors';
import { getJob, submitJob } from '@/lib/ai/motirAiClient';
import { resolveTenantLanguages } from '@/lib/ai/tenantLanguages';
import { resolveTenantOrg } from '@/lib/ai/tenantOrg';
import { turnSubmitKey } from '@/lib/ai/turnSubmitKey';
import {
  DirectChangeConfirmRefusedError,
  DirectChangeConversationError,
  DirectChangeCreditRefusedError,
  type DirectChangeConfirmRefusalCode,
  type DirectChangeCreditRefusalCode,
} from '@/lib/buildDirectly/errors';
import {
  EXTENSION_POINTS_FILE,
  parseExtensionPointsContract,
  type ExtensionPointsContract,
} from '@/lib/buildDirectly/extensionPointsContract';
import type {
  DirectChangeRunningDto,
  DirectChangeSendDto,
  DirectChangeSettleDto,
  DirectChangeSettleOutcome,
  DirectChangeStartedDto,
  DirectChangeThreadReadDto,
} from '@/lib/dto/directChangeThread';
import type {
  GenerationManifestDto,
  GenerationManifestEntryDto,
} from '@/lib/dto/generationManifest';
import { isAppTakenDown } from '@/lib/hosting/expiredApp';
import { GenerationJobRefusedError } from '@/lib/generationJob/errors';
import {
  toDirectChangeThreadDto,
  toDirectChangeTurnDto,
} from '@/lib/mappers/directChangeThreadMappers';
import { PRISMA_UNIQUE_VIOLATION } from '@/lib/prisma/uniqueViolation';
import type { ProjectContext } from '@/lib/projects';
import { directChangeThreadRepository } from '@/lib/repositories/directChangeThreadRepository';
import { directChangeTurnRepository } from '@/lib/repositories/directChangeTurnRepository';
import { appGatewayTokenService } from '@/lib/services/appGatewayTokenService';
import { billingService } from '@/lib/services/billingService';
import { buildProgressService } from '@/lib/services/buildProgressService';
import { resolveCodeContextState } from '@/lib/services/codeContextService';
import { directChangeService, type ChangeRequestInput } from '@/lib/services/directChangeService';
import { generationJobService } from '@/lib/services/generationJobService';
import { generationManifestService } from '@/lib/services/generationManifestService';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { repoFileReadService } from '@/lib/services/repoFileReadService';
import { withWorkspaceContext } from '@/lib/workspaces/context';

type Tx = Prisma.TransactionClient;

/** The built app a conversation is about: its repository row and its stored manifest. */
interface BuiltApp {
  repositoryId: string;
  manifest: GenerationManifestDto;
}

interface ThreadRows {
  thread: DirectChangeThread | null;
  turns: DirectChangeTurn[];
}

const actorOf = (ctx: ProjectContext) => ({ userId: ctx.userId, workspaceId: ctx.workspaceId });
const scopeOf = (ctx: ProjectContext) => ({ workspaceId: ctx.workspaceId });

function assertBuildDirectly(ctx: ProjectContext): void {
  if (ctx.project.kind !== 'build_directly') {
    throw new DirectChangeConversationError('direct_change_not_build_directly');
  }
}

/** The project's build record; null before the launch wrote one. */
const readBuildRecord = (ctx: ProjectContext) =>
  buildProgressService.readProjectBuild(ctx.projectId, scopeOf(ctx));

/** The app's thread and its turns, in one bound read. No repository row ⇒ no thread. */
async function readThreadRows(
  ctx: ProjectContext,
  repositoryId: string | null,
): Promise<ThreadRows> {
  if (repositoryId === null) return { thread: null, turns: [] };
  return withWorkspaceContext(actorOf(ctx), async (tx) => {
    const thread = await directChangeThreadRepository.findByProjectRepository(repositoryId, tx);
    const turns = thread ? await directChangeTurnRepository.listByThread(thread.id, tx) : [];
    return { thread, turns };
  });
}

/** A paused change waits on its check-in and still holds the app. */
const IN_FLIGHT: readonly GenerationJobStatus[] = ['queued', 'running', 'paused'];

/** The change in flight for the app: its newest change, while its job is queued, running or paused. */
async function readRunningChange(ctx: ProjectContext): Promise<DirectChangeRunningDto | null> {
  const current = await directChangeService.readCurrentChange(ctx.projectId, scopeOf(ctx));
  const jobId = current?.change.generationJobId ?? null;
  if (!current || jobId === null) return null;
  const progress = await buildProgressService.readJobProgress(jobId, ctx.projectId, scopeOf(ctx));
  // A stalled job is still `running`: the stall is a reading, never a stored status.
  if (!progress || !IN_FLIGHT.includes(progress.status)) return null;
  return {
    changeId: current.change.id,
    jobId,
    jobStatus: progress.status,
    changeText: current.change.changeText,
  };
}

/**
 * The summary's change has already been written: the app's current change was recorded
 * after the summary, holds the summary's own text, and its job succeeded. A confirm and a
 * retry both record the text they write unchanged, so the text is what ties a change to
 * its summary: the retry of an OLDER change is recorded after the summary too, and must
 * not end it. A confirm appends no turn, so without this the same summary would stay the
 * thread's latest turn and could be written a second time. A change that failed, was
 * cancelled or stopped for no credit leaves it confirmable: confirming again is how the
 * person asks for it again.
 */
async function summaryAlreadyWritten(
  ctx: ProjectContext,
  summary: Pick<DirectChangeTurn, 'text' | 'createdAt'>,
): Promise<boolean> {
  const current = await directChangeService.readCurrentChange(ctx.projectId, scopeOf(ctx));
  return (
    current !== null &&
    current.jobStatus === 'succeeded' &&
    current.change.createdAt > summary.createdAt &&
    current.change.changeText === summary.text
  );
}

/** The latest turn's id when it is a change summary this caller may confirm now, else null. */
async function confirmableSummaryTurnId(
  ctx: ProjectContext,
  turns: ThreadRows['turns'],
  view: { runningChange: DirectChangeRunningDto | null; canSend: boolean },
): Promise<string | null> {
  const latest = turns.at(-1);
  if (!latest || latest.role !== 'assistant' || latest.kind !== 'change_summary') return null;
  if (!view.canSend || view.runningChange) return null;
  return (await summaryAlreadyWritten(ctx, latest)) ? null : latest.id;
}

/** The thread read both the GET and a settle answer. A failed read throws; it never reads as empty. */
async function readThreadView(ctx: ProjectContext): Promise<DirectChangeThreadReadDto> {
  const record = await readBuildRecord(ctx);
  const rows = await readThreadRows(ctx, record?.repositoryId ?? null);
  const appExpired = record !== null && isAppTakenDown(record);
  const canDeploy = await projectAccessService.canActorDeployApp(ctx.workspaceId, actorOf(ctx));
  const view = {
    runningChange: await readRunningChange(ctx),
    canSend: canDeploy && !appExpired,
    appExpired,
  };
  return {
    thread: toDirectChangeThreadDto(rows.thread, rows.turns),
    ...view,
    confirmableSummaryTurnId: await confirmableSummaryTurnId(ctx, rows.turns, view),
  };
}

/** How a door says there is no app to change yet, and that there is none any more. */
interface NoAppRefusals {
  pending: () => Error;
  expired: () => Error;
}

const SEND_REFUSALS: NoAppRefusals = {
  pending: () => new DirectChangeConversationError('direct_change_first_build_pending'),
  expired: () => new DirectChangeConversationError('direct_change_app_expired'),
};

/**
 * The first build must have succeeded and left its manifest, and the app must not have been
 * taken down since: its first build still reads succeeded, and its key, hosting and
 * repository are gone.
 */
async function requireBuiltApp(
  ctx: ProjectContext,
  { pending, expired }: NoAppRefusals = SEND_REFUSALS,
): Promise<BuiltApp> {
  const record = await readBuildRecord(ctx);
  if (!record?.generationJobId || !record.repositoryId) throw pending();
  if (isAppTakenDown(record)) throw expired();
  const job = await buildProgressService.readJobProgress(
    record.generationJobId,
    ctx.projectId,
    scopeOf(ctx),
  );
  if (job?.status !== 'succeeded') throw pending();
  // Read ONCE, and reused as the turn context's manifest.
  const manifest = await generationManifestService.findByRepository(
    ctx.workspaceId,
    record.repositoryId,
  );
  if (!manifest) throw pending();
  return { repositoryId: record.repositoryId, manifest };
}

/** Refuse — and record the refused request — when the organization has no credit to spend. */
async function assertCreditStanding(
  ctx: ProjectContext,
  request: ChangeRequestInput,
): Promise<void> {
  // A throw from this read is a failure of the send, not a refusal.
  const access = await billingService.getAiAccessForContext({
    actorUserId: ctx.userId,
    workspaceId: ctx.workspaceId,
  });
  if (!access.applicable || access.balance > 0) return;
  const code: DirectChangeCreditRefusalCode = access.hasPaidAiPlan
    ? 'budget_exhausted'
    : 'no_credit';
  await directChangeService.recordRefusedChange({ ...request, refusalCode: code });
  throw new DirectChangeCreditRefusedError(code);
}

/** Who asked for what, on which app. The asker is the caller unless a turn names its sender. */
function changeRequest(
  ctx: ProjectContext,
  app: Pick<BuiltApp, 'repositoryId'>,
  changeText: string,
  requestedByUserId: string | null = ctx.userId,
): ChangeRequestInput {
  return {
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    projectRepositoryId: app.repositoryId,
    requestedByUserId,
    changeText,
  };
}

/** The copy's own extension contract, read at the app repository's default branch. */
async function readBoundary(ctx: ProjectContext): Promise<ExtensionPointsContract> {
  const unreadable = () => new DirectChangeConversationError('direct_change_boundary_unreadable');
  const state = await resolveCodeContextState(ctx.projectId, actorOf(ctx));
  const repo = state.repos.length === 1 ? state.repos[0] : undefined;
  if (!repo) throw unreadable();
  const file = await repoFileReadService.readFile(
    actorOf(ctx),
    repo.repoRef,
    EXTENSION_POINTS_FILE,
  );
  if (file.outcome !== 'found') throw unreadable();
  const contract = parseExtensionPointsContract(file.text);
  if (!contract) throw unreadable();
  return contract;
}

/** Find the app's one thread, opening it when the app has none yet. */
async function openThread(
  workspaceId: string,
  repositoryId: string,
  tx: Tx,
): Promise<DirectChangeThread> {
  const standing = await directChangeThreadRepository.findByProjectRepository(repositoryId, tx);
  if (standing) return standing;
  // A lost race writes no row and raises nothing; the winner's thread is read back.
  await directChangeThreadRepository.insertIfAbsent(
    { workspaceId, projectRepositoryId: repositoryId },
    tx,
  );
  const opened = await directChangeThreadRepository.findByProjectRepository(repositoryId, tx);
  if (!opened) throw new Error('The change thread could not be opened.');
  return opened;
}

/** The next sequence number on a thread the caller has locked. */
async function nextSeq(threadId: string, tx: Tx): Promise<number> {
  await directChangeThreadRepository.lockById(threadId, tx);
  const last = await directChangeTurnRepository.findLastByThread(threadId, tx);
  return (last?.seq ?? 0) + 1;
}

/** Append the person's turn to the app's one thread; answers it with the thread so far. */
async function appendPersonTurn(
  ctx: ProjectContext,
  repositoryId: string,
  text: string,
): Promise<{ turn: DirectChangeTurn; turns: DirectChangeTurn[] }> {
  return withWorkspaceContext(actorOf(ctx), async (tx) => {
    const thread = await openThread(ctx.workspaceId, repositoryId, tx);
    const turn = await directChangeTurnRepository.insert(
      {
        workspaceId: ctx.workspaceId,
        threadId: thread.id,
        seq: await nextSeq(thread.id, tx),
        role: 'user',
        kind: 'message',
        text,
        authorUserId: ctx.userId,
      },
      tx,
    );
    return { turn, turns: await directChangeTurnRepository.listByThread(thread.id, tx) };
  });
}

/** A person turn on the app's thread, by id, with the thread up to and including it. */
async function findPersonTurn(
  ctx: ProjectContext,
  repositoryId: string,
  turnId: string,
): Promise<{ turn: DirectChangeTurn; turns: DirectChangeTurn[] }> {
  const { thread, turns } = await readThreadRows(ctx, repositoryId);
  const turn = turns.find((t) => t.id === turnId);
  if (!thread || !turn || turn.role !== 'user') {
    throw new DirectChangeConversationError('direct_change_turn_not_found');
  }
  return { turn, turns: turns.filter((t) => t.seq <= turn.seq) };
}

const toWireEntry = (entry: GenerationManifestEntryDto): AppChangeManifestEntry => ({
  id: entry.id,
  name: entry.name,
  path: entry.filePath,
});

/** `context.appChange` for one turn, from the app's stored manifest, contract and thread. */
export function buildAppChangeContext(
  manifest: GenerationManifestDto,
  extensionPoints: ExtensionPointsContract,
  turns: readonly Pick<DirectChangeTurn, 'role' | 'text' | 'seq'>[],
): AppChangeTurnContext {
  return {
    hostingUseCase: manifest.hostingUseCase,
    manifest: {
      entities: manifest.entities.map(toWireEntry),
      screens: manifest.screens.map(toWireEntry),
    },
    extensionPoints: { allowed: extensionPoints.allowed, offLimits: extensionPoints.offLimits },
    turns: [...turns]
      .sort((a, b) => a.seq - b.seq)
      .map((t) => ({
        role: t.role === 'user' ? ('person' as const) : ('motir' as const),
        text: t.text,
      })),
  };
}

/** Submit ONE `app_change_turn` job for the turn, keyed on the turn and its previous job. */
async function submitTurnJob(
  ctx: ProjectContext,
  turn: DirectChangeTurn,
  appChange: AppChangeTurnContext,
): Promise<string> {
  const { organizationId, isMeta, internalBilling } = await resolveTenantOrg(actorOf(ctx));
  // The job writes reply text, so it carries the two languages.
  const languages = await resolveTenantLanguages(actorOf(ctx));
  const { jobId } = await submitJob(
    'app_change_turn',
    {
      organizationId,
      isMeta,
      internalBilling,
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      projectKey: ctx.project.identifier,
      ...languages,
    },
    { appChange },
    { userId: ctx.userId },
    { idempotencyKey: turnSubmitKey(turn.id, 'app_change_turn', turn.jobId ?? null) },
  );
  return jobId;
}

/**
 * The model lane held no credit at the submit. The turn appended for this send is
 * withdrawn and the refused request recorded in one transaction, so nothing stays on
 * the thread for a message that was not sent.
 */
async function refuseOutOfCredits(
  ctx: ProjectContext,
  request: ChangeRequestInput,
  appendedTurnId: string | null,
): Promise<never> {
  await withWorkspaceContext(actorOf(ctx), async (tx) => {
    if (appendedTurnId !== null) {
      await directChangeTurnRepository.withdrawUnsubmitted(appendedTurnId, tx);
    }
    await directChangeService.recordRefusedChange({ ...request, refusalCode: 'no_credit' }, tx);
  });
  throw new DirectChangeCreditRefusedError('no_credit');
}

/** What a Motir turn stores for each of the three results. */
function replyColumns(result: AppChangeTurnResult): {
  kind: DirectChangeTurn['kind'];
  text: string;
  detail?: Prisma.InputJsonValue;
} {
  if (result.kind === 'clarifying_question') {
    return {
      kind: 'clarifying_question',
      text: result.questions.map((q) => q.text).join('\n'),
      detail: result.questions.map((q) => ({ text: q.text, suggestedAnswers: q.suggestedAnswers })),
    };
  }
  if (result.kind === 'change_summary') return { kind: 'change_summary', text: result.summary };
  return { kind: 'change_scope_refusal', text: result.refusal, detail: result.outOfScope };
}

/**
 * Land Motir's reply for `jobId` in ONE bound transaction: the turn, and for a
 * change-scope refusal the refused request beside it, under the person who SENT the turn:
 * the caller is whoever's page settled it. Answers false when the reply was
 * already there, whether a settle landed it first or a concurrent one collides.
 */
async function landReply(
  ctx: ProjectContext,
  app: { repositoryId: string },
  person: DirectChangeTurn,
  jobId: string,
  result: AppChangeTurnResult,
): Promise<boolean> {
  try {
    return await withWorkspaceContext(actorOf(ctx), async (tx) => {
      const seq = await nextSeq(person.threadId, tx);
      const standing = await directChangeTurnRepository.findByJob(
        person.threadId,
        jobId,
        'assistant',
        tx,
      );
      if (standing) return false;
      await directChangeTurnRepository.insert(
        {
          workspaceId: ctx.workspaceId,
          threadId: person.threadId,
          seq,
          role: 'assistant',
          jobId,
          ...replyColumns(result),
        },
        tx,
      );
      if (result.kind === 'change_scope_refusal') {
        await directChangeService.recordRefusedChange(
          {
            ...changeRequest(ctx, app, person.text, person.authorUserId),
            refusalCode: 'change_scope_refusal',
          },
          tx,
        );
      }
      return true;
    });
  } catch (err) {
    // The unique (thread, job, role): another settle wrote this reply first.
    if ((err as { code?: unknown } | null)?.code === PRISMA_UNIQUE_VIOLATION) return false;
    throw err;
  }
}

/** The person turn that submitted `jobId` on the app's thread, and whether its reply landed. */
async function findSubmission(
  ctx: ProjectContext,
  repositoryId: string | null,
  jobId: string,
): Promise<{ person: DirectChangeTurn | null; landed: boolean }> {
  if (repositoryId === null) return { person: null, landed: false };
  return withWorkspaceContext(actorOf(ctx), async (tx) => {
    const thread = await directChangeThreadRepository.findByProjectRepository(repositoryId, tx);
    if (!thread) return { person: null, landed: false };
    const person = await directChangeTurnRepository.findByJob(thread.id, jobId, 'user', tx);
    const reply = await directChangeTurnRepository.findByJob(thread.id, jobId, 'assistant', tx);
    return { person, landed: reply !== null };
  });
}

function readTurnText(input: { text?: string }): string {
  const text = (input.text ?? '').trim();
  if (text === '') throw new DirectChangeConversationError('direct_change_empty_turn');
  if (text.length > APP_CHANGE_TURN_MAX) {
    throw new DirectChangeConversationError('direct_change_turn_too_long');
  }
  return text;
}

const confirmRefused = (
  code: DirectChangeConfirmRefusalCode,
  running: DirectChangeRunningDto | null = null,
) => new DirectChangeConfirmRefusedError(code, running);

/**
 * The gates a confirm and a retry share, in order, each before anything is written: the
 * caller may browse the project and holds `app:deploy` (asked before the thread is
 * read), the project was built directly, its app has not expired, its first build
 * succeeded, and no change is being written for the app.
 */
async function requireChangeableApp(ctx: ProjectContext): Promise<BuiltApp> {
  await projectAccessService.assertCanBrowse(ctx.projectId, actorOf(ctx));
  await projectAccessService.assertCanDeployApp(ctx.workspaceId, actorOf(ctx));
  if (ctx.project.kind !== 'build_directly') throw confirmRefused('change_not_build_directly');
  const app = await requireBuiltApp(ctx, {
    pending: () => confirmRefused('change_first_build_not_succeeded'),
    expired: () => confirmRefused('change_app_expired'),
  });
  // A check, not a lock: the start's own transaction is what refuses a second change.
  const running = await readRunningChange(ctx);
  if (running) throw confirmRefused('change_already_running', running);
  return app;
}

/**
 * The credit gate of a confirm, read as the first build's launch reads it. A standing
 * that cannot be read refuses; a change is never started on an unread standing. An
 * empty balance records the refused request, so the Change history lists it.
 */
async function assertConfirmCredit(
  ctx: ProjectContext,
  app: BuiltApp,
  changeText: string,
): Promise<void> {
  let access: Awaited<ReturnType<typeof billingService.getAiAccessForContext>>;
  try {
    access = await billingService.getAiAccessForContext({
      actorUserId: ctx.userId,
      workspaceId: ctx.workspaceId,
    });
  } catch (cause) {
    throw new DirectChangeConfirmRefusedError('credit_standing_unreadable', null, { cause });
  }
  if (!access.applicable || access.balance > 0) return;
  const code = access.hasPaidAiPlan ? 'budget_exhausted' : 'no_credit';
  await directChangeService.recordRefusedChange({
    ...changeRequest(ctx, app, changeText),
    refusalCode: code,
  });
  throw confirmRefused(code);
}

/**
 * The credit and key gates, then ONE change record and ONE change job. The app's own
 * stored gateway key is read and handed to the start unchanged: none is minted here,
 * and its value is neither stored on the record nor returned.
 *
 * A start that loses the one-running guard leaves its record refused and answers the
 * winner's change; a start that throws before any job exists leaves its record failed.
 * Either way no confirmed record is left with no job.
 */
async function startConfirmedChange(
  ctx: ProjectContext,
  app: BuiltApp,
  changeText: string,
): Promise<DirectChangeStartedDto> {
  await assertConfirmCredit(ctx, app, changeText);
  const gatewayToken = await appGatewayTokenService.readForChange(ctx.projectId, scopeOf(ctx));
  if (!gatewayToken) throw confirmRefused('gateway_key_unavailable');

  const { changeRecordId } = await directChangeService.recordConfirmedChange(
    changeRequest(ctx, app, changeText),
  );
  try {
    const { generationJobId } = await generationJobService.startChangeGeneration({
      workspaceId: ctx.workspaceId,
      projectId: ctx.projectId,
      projectRepositoryId: app.repositoryId,
      changeRecordId,
      gatewayToken,
    });
    return { changeId: changeRecordId, jobId: generationJobId };
  } catch (err) {
    if (err instanceof GenerationJobRefusedError && err.code === 'change_already_running') {
      await directChangeService.markChangeRefused(
        changeRecordId,
        'change_already_running',
        scopeOf(ctx),
      );
      throw confirmRefused('change_already_running', await readRunningChange(ctx));
    }
    await directChangeService.markChangeFailed(changeRecordId, scopeOf(ctx));
    throw err;
  }
}

export const directChangeConversationService = {
  /**
   * The app's thread, the change being written for it and whether the caller may send.
   * Open to anyone who can browse the project. An app with no thread yet answers an
   * empty turn list; a read that fails throws.
   */
  async readThread(ctx: ProjectContext): Promise<DirectChangeThreadReadDto> {
    await projectAccessService.assertCanBrowse(ctx.projectId, actorOf(ctx));
    assertBuildDirectly(ctx);
    return readThreadView(ctx);
  },

  /**
   * Send a person's turn: append it to the app's one thread and submit ONE
   * `app_change_turn` job for it. With `turnId`, re-run that appended turn instead and
   * append nothing: a turn whose job is still in flight (or has answered) answers that
   * job, and one whose job failed or was cancelled gets a new job.
   *
   * Refuses, in this order: a caller without `app:deploy`, a project that is not
   * build-directly, an empty turn, an app that has expired, a first build that has not
   * succeeded, a change already running, an exhausted budget or empty credit, and an unreadable extension
   * contract. A refusal appends nothing.
   */
  async sendTurn(
    ctx: ProjectContext,
    input: { text?: string; turnId?: string },
  ): Promise<DirectChangeSendDto> {
    await projectAccessService.assertCanDeployApp(ctx.workspaceId, actorOf(ctx));
    assertBuildDirectly(ctx);
    const text = input.turnId ? null : readTurnText(input);
    const app = await requireBuiltApp(ctx);

    const rerun = input.turnId ? await findPersonTurn(ctx, app.repositoryId, input.turnId) : null;
    if (rerun?.turn.jobId) {
      const job = await getJob(rerun.turn.jobId, ctx.projectId);
      if (job.status !== 'failed' && job.status !== 'canceled') {
        return { jobId: rerun.turn.jobId, turn: toDirectChangeTurnDto(rerun.turn) };
      }
    }
    const changeText = rerun?.turn.text ?? text ?? '';
    // Another person may ask again for a turn; the words stay the sender's.
    const request = changeRequest(
      ctx,
      app,
      changeText,
      rerun ? rerun.turn.authorUserId : ctx.userId,
    );

    const running = await readRunningChange(ctx);
    if (running) throw new DirectChangeConversationError('direct_change_already_running', running);
    await assertCreditStanding(ctx, request);
    const boundary = await readBoundary(ctx);

    const { turn, turns } = rerun ?? (await appendPersonTurn(ctx, app.repositoryId, changeText));
    let jobId: string;
    try {
      jobId = await submitTurnJob(ctx, turn, buildAppChangeContext(app.manifest, boundary, turns));
    } catch (err) {
      if (!(err instanceof MotirAiOutOfCreditsError)) throw err;
      return refuseOutOfCredits(ctx, request, rerun ? null : turn.id);
    }
    await withWorkspaceContext(actorOf(ctx), (tx) =>
      directChangeTurnRepository.setJobId(turn.id, jobId, tx),
    );
    return { jobId, turn: toDirectChangeTurnDto({ ...turn, jobId }) };
  },

  /**
   * Land Motir's reply for a job a person turn submitted. Replay-safe by the job id: a
   * job the thread never submitted and a reply that already landed answer the thread
   * as it stands; a job still queued or running answers `pending`; a failed or
   * cancelled job, or one whose result is none of the three replies, answers `failed`.
   * Two settles of one job write one reply.
   */
  async settleTurn(ctx: ProjectContext, jobId: string): Promise<DirectChangeSettleDto> {
    await projectAccessService.assertCanDeployApp(ctx.workspaceId, actorOf(ctx));
    assertBuildDirectly(ctx);
    const answer = async (outcome: DirectChangeSettleOutcome): Promise<DirectChangeSettleDto> => ({
      outcome,
      ...(await readThreadView(ctx)),
    });

    const repositoryId = (await readBuildRecord(ctx))?.repositoryId ?? null;
    const { person, landed } = await findSubmission(ctx, repositoryId, jobId);
    if (!person || repositoryId === null) return answer('unknown_job');
    if (landed) return answer('already_landed');

    const job = await getJob(jobId, ctx.projectId);
    if (job.status === 'queued' || job.status === 'running') return answer('pending');
    const result =
      job.status === 'succeeded' ? parseAppChangeTurn(job.result?.appChangeTurn) : null;
    if (!result) return answer('failed');

    const wrote = await landReply(ctx, { repositoryId }, person, jobId, result);
    return answer(wrote ? 'landed' : 'already_landed');
  },

  /**
   * Confirm a Change summary: write ONE change record and start ONE change job for it.
   * The summary must be the thread's latest turn and the turn the caller names, so a
   * page left open on a summary the thread has moved past cannot confirm it.
   *
   * Refuses, in this order and each before anything is written: a caller who cannot
   * browse the project or lacks `app:deploy`, a project that is not build-directly, an
   * app that has expired, a first build that has not succeeded, a change already running, a summary that is not
   * current, no credit (recorded as a refused request), and an app with no stored key.
   * It creates no plan and no work item, and writes nothing to the app's repository.
   */
  async confirmChangeSummary(
    ctx: ProjectContext,
    summaryTurnId: string,
  ): Promise<DirectChangeStartedDto> {
    const app = await requireChangeableApp(ctx);
    const { turns } = await readThreadRows(ctx, app.repositoryId);
    const latest = turns.at(-1);
    if (
      !latest ||
      latest.id !== summaryTurnId ||
      latest.role !== 'assistant' ||
      latest.kind !== 'change_summary'
    ) {
      throw confirmRefused('change_summary_not_current');
    }
    if (await summaryAlreadyWritten(ctx, latest)) {
      throw confirmRefused('change_summary_not_current');
    }
    return startConfirmedChange(ctx, app, latest.text);
  },

  /**
   * Ask again for a change whose job failed: a NEW change record with the failed
   * change's own text and ONE new change job, run from its beginning. The failed record
   * keeps its outcome. The confirm's gates apply, with one in place of the summary
   * gate: the named job must be the app's current change's job and must have ended
   * failed. A change stopped for no credit is not retried here.
   */
  async retryFailedChange(
    ctx: ProjectContext,
    changeJobId: string,
  ): Promise<DirectChangeStartedDto> {
    const app = await requireChangeableApp(ctx);
    const current = await directChangeService.readCurrentChange(ctx.projectId, scopeOf(ctx));
    if (
      !current ||
      current.change.generationJobId !== changeJobId ||
      current.jobStatus !== 'failed'
    ) {
      throw confirmRefused('change_not_retryable');
    }
    return startConfirmedChange(ctx, app, current.change.changeText);
  },
};
