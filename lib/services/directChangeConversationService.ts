// The Change conversation's service (Story MOTIR-9816 · MOTIR-13579) — the app's one
// thread, a person's turn sent to Motir, and Motir's reply landed on the thread.
//
// A directly built app keeps being changed in a conversation on its build page. This
// service reads or opens the app's one thread, appends a person's turn, submits ONE
// `app_change_turn` job for it, and — once that job settles — appends Motir's turn: a
// clarifying question, a change summary, or a change-scope refusal that is also
// recorded as a refused request. NOTHING is written to the app's repository here: the
// confirm action is what starts a change.
//
// ⚠️ TENANCY AND NETWORK. Every read and write of the thread and its turns runs inside
// one workspace-bound transaction (`withWorkspaceContext`), and no network call — the
// job submit, the job read, the credit read, the repository-file read — ever sits
// inside one.

import type { DirectChangeThread, DirectChangeTurn, Prisma } from '@/generated/prisma/client';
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
  DirectChangeConversationError,
  DirectChangeCreditRefusedError,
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
  DirectChangeThreadReadDto,
} from '@/lib/dto/directChangeThread';
import type {
  GenerationManifestDto,
  GenerationManifestEntryDto,
} from '@/lib/dto/generationManifest';
import {
  toDirectChangeThreadDto,
  toDirectChangeTurnDto,
} from '@/lib/mappers/directChangeThreadMappers';
import { PRISMA_UNIQUE_VIOLATION } from '@/lib/prisma/uniqueViolation';
import type { ProjectContext } from '@/lib/projects';
import { directChangeThreadRepository } from '@/lib/repositories/directChangeThreadRepository';
import { directChangeTurnRepository } from '@/lib/repositories/directChangeTurnRepository';
import { billingService } from '@/lib/services/billingService';
import { buildProgressService } from '@/lib/services/buildProgressService';
import { resolveCodeContextState } from '@/lib/services/codeContextService';
import { directChangeService } from '@/lib/services/directChangeService';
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

/** The repository row the app's thread is keyed on; null before the launch made one. */
async function appRepositoryId(ctx: ProjectContext): Promise<string | null> {
  const record = await buildProgressService.readProjectBuild(ctx.projectId, scopeOf(ctx));
  return record?.repositoryId ?? null;
}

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

/** The change being written for the app now: its newest change, while its job is queued or running. */
async function readRunningChange(ctx: ProjectContext): Promise<DirectChangeRunningDto | null> {
  const current = await directChangeService.readCurrentChange(ctx.projectId, scopeOf(ctx));
  const jobId = current?.change.generationJobId ?? null;
  if (!current || jobId === null) return null;
  const progress = await buildProgressService.readJobProgress(jobId, ctx.projectId, scopeOf(ctx));
  // A stalled job is still `running`: the stall is a reading, never a stored status.
  if (!progress || (progress.status !== 'queued' && progress.status !== 'running')) return null;
  return {
    changeId: current.change.id,
    jobId,
    jobStatus: progress.status,
    changeText: current.change.changeText,
  };
}

/** The thread read both the GET and a settle answer. A failed read throws; it never reads as empty. */
async function readThreadView(ctx: ProjectContext): Promise<DirectChangeThreadReadDto> {
  const rows = await readThreadRows(ctx, await appRepositoryId(ctx));
  return {
    thread: toDirectChangeThreadDto(rows.thread, rows.turns),
    runningChange: await readRunningChange(ctx),
    canSend: await projectAccessService.canActorDeployApp(ctx.workspaceId, actorOf(ctx)),
  };
}

/** The first build must have succeeded and left its manifest; else there is no app to change. */
async function requireBuiltApp(ctx: ProjectContext): Promise<BuiltApp> {
  const pending = () => new DirectChangeConversationError('direct_change_first_build_pending');
  const record = await buildProgressService.readProjectBuild(ctx.projectId, scopeOf(ctx));
  if (!record?.generationJobId || !record.repositoryId) throw pending();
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
  app: BuiltApp,
  changeText: string,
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
  await directChangeService.recordRefusedChange({
    ...changeRequest(ctx, app, changeText),
    refusalCode: code,
  });
  throw new DirectChangeCreditRefusedError(code);
}

function changeRequest(ctx: ProjectContext, app: BuiltApp, changeText: string) {
  return {
    workspaceId: ctx.workspaceId,
    projectId: ctx.projectId,
    projectRepositoryId: app.repositoryId,
    requestedByUserId: ctx.userId,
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
  app: BuiltApp,
  changeText: string,
  appendedTurnId: string | null,
): Promise<never> {
  await withWorkspaceContext(actorOf(ctx), async (tx) => {
    if (appendedTurnId !== null) {
      await directChangeTurnRepository.withdrawUnsubmitted(appendedTurnId, tx);
    }
    await directChangeService.recordRefusedChange(
      { ...changeRequest(ctx, app, changeText), refusalCode: 'no_credit' },
      tx,
    );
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
 * change-scope refusal the refused request beside it. Answers false when the reply was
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
            workspaceId: ctx.workspaceId,
            projectId: ctx.projectId,
            projectRepositoryId: app.repositoryId,
            requestedByUserId: ctx.userId,
            changeText: person.text,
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
   * build-directly, an empty turn, a first build that has not succeeded, a change
   * already running, an exhausted budget or empty credit, and an unreadable extension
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

    const running = await readRunningChange(ctx);
    if (running) throw new DirectChangeConversationError('direct_change_already_running', running);
    await assertCreditStanding(ctx, app, changeText);
    const boundary = await readBoundary(ctx);

    const { turn, turns } = rerun ?? (await appendPersonTurn(ctx, app.repositoryId, changeText));
    let jobId: string;
    try {
      jobId = await submitTurnJob(ctx, turn, buildAppChangeContext(app.manifest, boundary, turns));
    } catch (err) {
      if (!(err instanceof MotirAiOutOfCreditsError)) throw err;
      return refuseOutOfCredits(ctx, app, changeText, rerun ? null : turn.id);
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

    const repositoryId = await appRepositoryId(ctx);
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
};
