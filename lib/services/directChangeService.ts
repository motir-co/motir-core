import type {
  DirectChange,
  DirectChangeOutcome,
  DirectChangeRefusalCode,
  DirectDeploy,
  HostingUseCase,
  Prisma,
} from '@/generated/prisma/client';
import { DirectChangeError } from '@/lib/buildDirectly/errors';
import type {
  ChangeHistoryEntryDTO,
  ChangeHistoryPageDTO,
  CurrentChangeDTO,
  DirectChangeDTO,
} from '@/lib/dto/directChange';
import {
  toBuildHistoryEntryDTO,
  toChangeHistoryEntryDTO,
  toCurrentChangeDTO,
  toDirectChangeDTO,
} from '@/lib/mappers/directChangeMappers';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import {
  directChangeRepository,
  type DirectChangeCursor,
} from '@/lib/repositories/directChangeRepository';
import { directDeployRepository } from '@/lib/repositories/directDeployRepository';
import { generationJobRepository } from '@/lib/repositories/generationJobRepository';
import { userRepository } from '@/lib/repositories/userRepository';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// THE CHANGE RECORD (Story MOTIR-9816 · MOTIR-13578): one row per change a person asked
// for on a directly built app — confirmed or refused — and the two reads over it, the
// app's current change and the Change history.
//
// ⚠️ EVERY WRITE IS A GUARDED WRITE, NEVER A READ-THEN-WRITE. A record is written at
// confirm with no job; the job's id is attached while the record still names none; the
// outcome is written while the record still has none; the credits figure while it still
// holds none. A repeat or a race therefore moves one row once, and the loser reads the
// winner's record back.
//
// ⚠️ TRUSTED VALUES, NOT CALLER VALUES. The hosting use case comes from the project's
// launch record, read in the same transaction. The credits figure is WRITTEN, never
// computed: this service reads no gateway, no token count and no price. Null means no
// figure is recorded; zero means nothing was spent.
//
// It applies no permission gate of its own: the send and confirm paths assert the deploy
// permission before they reach it, and hand it actor ids from a trusted read. No
// workspace id leaves it, and nothing here holds or returns a credential.

type Tx = Prisma.TransactionClient;

export interface ChangeScope {
  workspaceId: string;
}

/** A change request: who asked for what, on which app. */
export interface ChangeRequestInput {
  workspaceId: string;
  projectId: string;
  projectRepositoryId: string;
  /** Null when the account that asked is gone. */
  requestedByUserId: string | null;
  changeText: string;
}

/** The refusals a request can meet before any record exists. */
export type ChangeRequestRefusalCode = Extract<
  DirectChangeRefusalCode,
  'no_credit' | 'budget_exhausted' | 'change_scope_refusal'
>;

/** How a change job ended, as its settle hands it over. */
export interface ChangeSettlement {
  outcome: Exclude<DirectChangeOutcome, 'refused'>;
  /** Null when the job committed nothing. */
  commitSha: string | null;
  /** Only when a run-bounded debit read has answered. */
  creditsSpent?: number | null;
}

/** Change entries on one history page when the caller names no size. */
export const CHANGE_HISTORY_DEFAULT_PAGE = 20;
export const CHANGE_HISTORY_MAX_PAGE = 100;

/** Run in the caller's workspace-bound transaction, or in one opened here: Prisma refuses to nest. */
function inWorkspace<T>(
  workspaceId: string,
  tx: Tx | undefined,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return tx ? fn(tx) : withWorkspaceServiceContext(workspaceId, fn);
}

function assertChangeText(changeText: string): void {
  if (changeText.trim() === '') throw new DirectChangeError('invalid_change');
}

function assertCreditsFigure(creditsSpent: number): void {
  if (!Number.isInteger(creditsSpent) || creditsSpent < 0) {
    throw new DirectChangeError('invalid_change');
  }
}

/** The use case the launch derived for the project — never the caller's word for it. */
async function launchUseCase(projectId: string, tx: Tx): Promise<HostingUseCase> {
  const record = await buildRecordRepository.findByProjectId(projectId, tx);
  if (!record?.hostingUseCase) throw new DirectChangeError('change_no_build_record');
  return record.hostingUseCase;
}

function encodeCursor(row: DirectChange): string {
  return Buffer.from(JSON.stringify({ t: row.createdAt.toISOString(), i: row.id })).toString(
    'base64url',
  );
}

/** A malformed cursor reads as the first page — it is a URL a person can edit. */
function decodeCursor(cursor: string | null | undefined): DirectChangeCursor | null {
  if (!cursor) return null;
  try {
    const raw = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      t?: unknown;
      i?: unknown;
    };
    if (typeof raw.t !== 'string' || typeof raw.i !== 'string') return null;
    const createdAt = new Date(raw.t);
    return Number.isNaN(createdAt.getTime()) ? null : { createdAt, id: raw.i };
  } catch {
    return null;
  }
}

function clampPageSize(pageSize: number | undefined): number {
  if (pageSize === undefined || !Number.isInteger(pageSize) || pageSize < 1) {
    return CHANGE_HISTORY_DEFAULT_PAGE;
  }
  return Math.min(pageSize, CHANGE_HISTORY_MAX_PAGE);
}

/**
 * The outcome a history line shows. A stored `live` says the job succeeded with a commit;
 * whether the change is actually online is its deploy's to say, and the stored outcome is
 * never rewritten — so a deploy retried and online reads live again.
 */
function shownOutcome(
  row: DirectChange,
  deploys: ReadonlyMap<string, DirectDeploy>,
): DirectChangeOutcome | null {
  if (row.outcome !== 'live') return row.outcome;
  const deploy = row.commitSha
    ? deploys.get(`${row.projectRepositoryId}:${row.commitSha}`)
    : undefined;
  if (deploy?.state === 'online') return 'live';
  if (deploy?.state === 'failed') return 'failed';
  return null;
}

/** Display names only — never an email. `user` carries no RLS. */
async function displayNamesOf(userIds: ReadonlyArray<string | null>): Promise<Map<string, string>> {
  const ids = [...new Set(userIds.filter((id): id is string => id !== null))];
  const users = await userRepository.findByIds(ids);
  return new Map(users.map((user) => [user.id, user.name]));
}

export const directChangeService = {
  /**
   * Write the record of a confirmed request, ahead of its job: no change job, no outcome
   * and no credits figure. `attachChangeJob` names the job once it starts.
   */
  async recordConfirmedChange(
    input: ChangeRequestInput,
    tx?: Tx,
  ): Promise<{ changeRecordId: string; change: DirectChangeDTO }> {
    assertChangeText(input.changeText);
    return inWorkspace(input.workspaceId, tx, async (client) => {
      const hostingUseCase = await launchUseCase(input.projectId, client);
      const row = await directChangeRepository.insertConfirmed(
        { ...requestColumns(input), hostingUseCase },
        client,
      );
      return { changeRecordId: row.id, change: toDirectChangeDTO(row) };
    });
  },

  /**
   * Name the started change job on its record, while the record names none. One job holds
   * one record: a repeat, or a second caller naming the same job, changes nothing and gets
   * the record that holds the job. Answers the record as it stands.
   */
  async attachChangeJob(
    changeRecordId: string,
    generationJobId: string,
    scope: ChangeScope,
    tx?: Tx,
  ): Promise<DirectChangeDTO> {
    return inWorkspace(scope.workspaceId, tx, async (client) => {
      await directChangeRepository.lockChangeJob(generationJobId, client);
      const holder = await directChangeRepository.findByGenerationJobId(generationJobId, client);
      if (holder) return toDirectChangeDTO(holder);
      await directChangeRepository.attachJobIfNone(changeRecordId, generationJobId, client);
      const row = await directChangeRepository.findById(changeRecordId, client);
      if (!row) throw new DirectChangeError('change_not_found');
      return toDirectChangeDTO(row);
    });
  },

  /**
   * Write the record of a request refused before any job: the refused outcome, its code,
   * no change job and a credits figure of zero. Pass `tx` to write it with the refusal's
   * turn in one transaction.
   */
  async recordRefusedChange(
    input: ChangeRequestInput & { refusalCode: ChangeRequestRefusalCode },
    tx?: Tx,
  ): Promise<DirectChangeDTO> {
    assertChangeText(input.changeText);
    return inWorkspace(input.workspaceId, tx, async (client) => {
      const hostingUseCase = await launchUseCase(input.projectId, client);
      const row = await directChangeRepository.insertRefused(
        { ...requestColumns(input), hostingUseCase, refusalCode: input.refusalCode },
        client,
      );
      return toDirectChangeDTO(row);
    });
  },

  /**
   * Refuse a record already written — a confirm whose job start lost the one-running
   * guard — so no confirmed record is left with no job. It moves only a record that has
   * neither a job nor an outcome, and answers the record as it stands.
   */
  async markChangeRefused(
    changeRecordId: string,
    refusalCode: DirectChangeRefusalCode,
    scope: ChangeScope,
    tx?: Tx,
  ): Promise<DirectChangeDTO> {
    return inWorkspace(scope.workspaceId, tx, async (client) => {
      await directChangeRepository.refuseIfUnsettled(changeRecordId, refusalCode, client);
      const row = await directChangeRepository.findById(changeRecordId, client);
      if (!row) throw new DirectChangeError('change_not_found');
      return toDirectChangeDTO(row);
    });
  },

  /**
   * Fail a record already written whose job could not be started at all — the start
   * threw before any job existed — so no confirmed record is left with no job. It moves
   * only a record that has neither a job nor an outcome, and answers the record as it
   * stands.
   */
  async markChangeFailed(
    changeRecordId: string,
    scope: ChangeScope,
    tx?: Tx,
  ): Promise<DirectChangeDTO> {
    return inWorkspace(scope.workspaceId, tx, async (client) => {
      await directChangeRepository.failIfUnsettled(changeRecordId, client);
      const row = await directChangeRepository.findById(changeRecordId, client);
      if (!row) throw new DirectChangeError('change_not_found');
      return toDirectChangeDTO(row);
    });
  },

  /**
   * Settle the record a change job names: its outcome and commit, written once. A repeat
   * or the loser of a race writes nothing and gets the record as the winner left it. A
   * credits figure is written only when one is handed and the record holds none. Null,
   * and nothing written, for a job no change record names — a first build's settle.
   */
  async recordChangeOutcome(
    generationJobId: string,
    settlement: ChangeSettlement,
    scope: ChangeScope,
    tx?: Tx,
  ): Promise<DirectChangeDTO | null> {
    const credits = settlement.creditsSpent ?? null;
    if (credits !== null) assertCreditsFigure(credits);
    return inWorkspace(scope.workspaceId, tx, async (client) => {
      const named = await directChangeRepository.findByGenerationJobId(generationJobId, client);
      if (!named) return null;
      const moved = await directChangeRepository.settleIfUnsettled(
        named.id,
        { outcome: settlement.outcome, commitSha: settlement.commitSha },
        client,
      );
      if (moved === 1 && credits !== null) {
        await directChangeRepository.setCreditsIfNone(named.id, credits, client);
      }
      const row = await directChangeRepository.findById(named.id, client);
      return row ? toDirectChangeDTO(row) : null;
    });
  },

  /** Record what a change spent, once: the first figure written stands. */
  async recordChangeCredits(
    changeRecordId: string,
    creditsSpent: number,
    scope: ChangeScope,
    tx?: Tx,
  ): Promise<DirectChangeDTO> {
    assertCreditsFigure(creditsSpent);
    return inWorkspace(scope.workspaceId, tx, async (client) => {
      await directChangeRepository.setCreditsIfNone(changeRecordId, creditsSpent, client);
      const row = await directChangeRepository.findById(changeRecordId, client);
      if (!row) throw new DirectChangeError('change_not_found');
      return toDirectChangeDTO(row);
    });
  },

  /** The record that names a change job, with the asking person's id; null when none does. */
  async readChangeByGenerationJobId(
    generationJobId: string,
    scope: ChangeScope,
    tx?: Tx,
  ): Promise<DirectChangeDTO | null> {
    return inWorkspace(scope.workspaceId, tx, async (client) => {
      const row = await directChangeRepository.findByGenerationJobId(generationJobId, client);
      return row ? toDirectChangeDTO(row) : null;
    });
  },

  /** The change a job ran — its job id, outcome, commit and credits figure — for the run status read. */
  async readChangeForJob(
    generationJobId: string,
    scope: ChangeScope,
    tx?: Tx,
  ): Promise<DirectChangeDTO | null> {
    return directChangeService.readChangeByGenerationJobId(generationJobId, scope, tx);
  },

  /**
   * The app's current change: the project's newest record that names a change job, its
   * job's stored status and its commit's deploy. A refused request names no job, so one
   * recorded while a change runs never hides the running change. Null when no record of
   * the project names a job.
   */
  async readCurrentChange(
    projectId: string,
    scope: ChangeScope,
    tx?: Tx,
  ): Promise<CurrentChangeDTO | null> {
    return inWorkspace(scope.workspaceId, tx, async (client) => {
      const row = await directChangeRepository.findLatestWithJobByProject(projectId, client);
      if (!row?.generationJobId) return null;
      const job = await generationJobRepository.findById(row.generationJobId, client);
      const deploy = row.commitSha
        ? await directDeployRepository.findByCommit(row.projectRepositoryId, row.commitSha, client)
        : null;
      return toCurrentChangeDTO(row, job?.status ?? null, deploy);
    });
  },

  /**
   * One page of the Change history, newest first: the project's change requests by keyset,
   * and the first build as the last entry of the last page — a change cannot be asked for
   * before the first build succeeded, so the build is always the oldest. The build entry is
   * read from the launch's record and is never a second row of the same event.
   */
  async listChangeHistory(
    projectId: string,
    scope: ChangeScope,
    options: { cursor?: string | null; pageSize?: number } = {},
  ): Promise<ChangeHistoryPageDTO> {
    const take = clampPageSize(options.pageSize);
    const after = decodeCursor(options.cursor);
    const page = await withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
      const rows = await directChangeRepository.listPageByProject(projectId, after, take, tx);
      const hasMore = rows.length > take;
      const changes = rows.slice(0, take);
      const commits = changes.flatMap((row) =>
        row.outcome === 'live' && row.commitSha ? [row.commitSha] : [],
      );
      const deploys =
        commits.length > 0
          ? await directDeployRepository.findByCommits(projectId, commits, tx)
          : [];
      const build = hasMore ? null : await buildRecordRepository.findByProjectId(projectId, tx);
      return { changes, hasMore, deploys, build };
    });

    const deployByCommit = new Map(
      page.deploys.map((deploy) => [`${deploy.projectRepositoryId}:${deploy.commitSha}`, deploy]),
    );
    const names = await displayNamesOf([
      ...page.changes.map((row) => row.requestedByUserId),
      page.build?.userId ?? null,
    ]);
    const nameOf = (userId: string | null) => (userId ? (names.get(userId) ?? null) : null);

    const entries: ChangeHistoryEntryDTO[] = page.changes.map((row) =>
      toChangeHistoryEntryDTO(
        row,
        shownOutcome(row, deployByCommit),
        nameOf(row.requestedByUserId),
      ),
    );
    if (page.build) entries.push(toBuildHistoryEntryDTO(page.build, nameOf(page.build.userId)));

    const last = page.changes.at(-1);
    return {
      entries,
      hasMore: page.hasMore,
      nextCursor: page.hasMore && last ? encodeCursor(last) : null,
    };
  },
};

function requestColumns(input: ChangeRequestInput) {
  return {
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    projectRepositoryId: input.projectRepositoryId,
    requestedByUserId: input.requestedByUserId,
    changeText: input.changeText,
  };
}
