import type { BuildRecord, HostingUseCase, Prisma } from '@/generated/prisma/client';
import { InvalidBuildRecordError } from '@/lib/buildDirectly/errors';
import type { BuildRecordDTO } from '@/lib/dto/buildRecord';
import { toBuildRecordDTO } from '@/lib/mappers/buildRecordMappers';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';

// Business logic for the build record (Story MOTIR-8363 · MOTIR-13206). The one door onto
// `build_record`: each method owns ONE workspace-bound transaction, opened here from the
// workspace id the launch holds — never by a caller — so no unwrapped client can reach the
// table. A launch holds a choice by CLAIM before it creates anything, and only the holder
// writes: a progress write or a settle matches the claim it was handed, so a launch whose
// claim was taken over changes nothing. No gateway key value ever passes through here —
// the key is a numeric id (`gatewayKeyRef`).

/**
 * A claim older than this belongs to a launch whose process died: a launch only prepares
 * the build and starts its job, so fifteen minutes is far past any live one. Without the
 * rule a choice stuck in `launching` could never be launched again.
 */
export const BUILD_LAUNCH_CLAIM_STALE_MS = 15 * 60 * 1000;

/** The workspace a call runs bound to (taken from a trusted record, never user input). */
export interface BuildRecordScope {
  workspaceId: string;
}

/** What a launch holds: the choice id and the claim timestamp the service handed out. */
export interface BuildClaim {
  choiceId: string;
  claimedAt: Date;
}

/** What a launch writes onto its row as each thing comes to exist. */
export interface BuildProgressFields {
  projectId?: string | null;
  repositoryId?: string | null;
  hostingUseCase?: HostingUseCase | null;
  gatewayKeyRef?: number | null;
  generationJobId?: string | null;
}

export type BuildSettlement =
  | { outcome: 'launched'; failureCode?: undefined; failureMessage?: undefined }
  | { outcome: 'failed'; failureCode: string; failureMessage: string }
  | { outcome: 'launching'; failureCode?: unknown; failureMessage?: unknown };

/** How many due records one read returns when the caller names no limit. */
export const DUE_FOR_EXPIRY_LIMIT = 100;

function isBlank(value: unknown): boolean {
  return typeof value !== 'string' || value.trim() === '';
}

function notFound(): InvalidBuildRecordError {
  return new InvalidBuildRecordError(
    'build_record_not_found',
    'No build record exists for this choice in the workspace.',
  );
}

function recordNotFound(): InvalidBuildRecordError {
  return new InvalidBuildRecordError(
    'build_record_not_found',
    'No such build record exists in the workspace.',
  );
}

/** The claim a launch holds, read from the record `claim` handed back. */
export function buildClaimOf(record: Pick<BuildRecordDTO, 'choiceId' | 'claimedAt'>): BuildClaim {
  return { choiceId: record.choiceId, claimedAt: record.claimedAt };
}

/** Run one guarded write on a record by id; a record the workspace cannot see is not found. */
async function writeById(
  recordId: string,
  scope: BuildRecordScope,
  write: (tx: Prisma.TransactionClient) => Promise<number>,
): Promise<{ record: BuildRecordDTO; moved: boolean }> {
  return withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
    const count = await write(tx);
    const row = await buildRecordRepository.findById(recordId, tx);
    if (!row) throw recordNotFound();
    return { record: toBuildRecordDTO(row), moved: count === 1 };
  });
}

/** A row another launch still holds, or one that is final — nothing to take over. */
function isHeldByAnother(row: BuildRecord, now: Date): boolean {
  if (row.outcome === 'launched') return true;
  if (row.outcome === 'launching') {
    return now.getTime() - row.claimedAt.getTime() < BUILD_LAUNCH_CLAIM_STALE_MS;
  }
  return false;
}

export const buildRecordService = {
  /**
   * Take the choice before a launch creates anything. Inserts the row as `launching`, or
   * takes over a `failed` row or a `launching` row whose claim is stale (keeping what was
   * recorded on it, clearing the failure pair). Of any number of racing claims exactly one
   * gets `claimed: true`; the rest read the row as it stands. A `launched` row and a fresh
   * `launching` row are returned unchanged with `claimed: false`.
   */
  async claim(
    input: { choiceId: string; userId: string; hostingUseCase?: HostingUseCase | null },
    scope: BuildRecordScope,
  ): Promise<{ record: BuildRecordDTO; claimed: boolean }> {
    const choiceId = typeof input.choiceId === 'string' ? input.choiceId.trim() : '';
    if (!choiceId) {
      throw new InvalidBuildRecordError(
        'invalid_build_record',
        'A build record needs a choice id.',
      );
    }

    return withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
      const now = new Date();
      const inserted = await buildRecordRepository.create(
        {
          workspaceId: scope.workspaceId,
          choiceId,
          userId: input.userId,
          hostingUseCase: input.hostingUseCase ?? null,
          claimedAt: now,
        },
        tx,
      );

      let row = await buildRecordRepository.findByChoiceId(choiceId, tx);
      // The conflicting row is invisible: the choice id belongs to another workspace.
      if (!row) {
        throw new InvalidBuildRecordError(
          'invalid_build_record',
          'The choice cannot be claimed from this workspace.',
        );
      }
      if (inserted === 1) return { record: toBuildRecordDTO(row), claimed: true };
      if (isHeldByAnother(row, now)) return { record: toBuildRecordDTO(row), claimed: false };

      const moved = await buildRecordRepository.updateHeld(
        choiceId,
        { outcome: row.outcome, claimedAt: row.claimedAt },
        { outcome: 'launching', claimedAt: now, failureCode: null, failureMessage: null },
        tx,
      );
      row = (await buildRecordRepository.findByChoiceId(choiceId, tx)) ?? row;
      return { record: toBuildRecordDTO(row), claimed: moved === 1 };
    });
  },

  /**
   * Write what the launch has created onto its row, while it still holds the claim. A
   * holder that lost its claim (or whose row is settled) changes nothing and gets the row
   * as it stands with `moved: false`; a choice with no record throws the typed not-found.
   * `whenMoved` runs in the same transaction, only when the update moved, so what it
   * writes commits and rolls back together with the progress fields.
   */
  async recordProgress(
    claim: BuildClaim,
    fields: BuildProgressFields,
    scope: BuildRecordScope,
    whenMoved?: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<{ record: BuildRecordDTO; moved: boolean }> {
    return withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
      const data: BuildProgressFields = {};
      if (fields.projectId !== undefined) data.projectId = fields.projectId;
      if (fields.repositoryId !== undefined) data.repositoryId = fields.repositoryId;
      if (fields.hostingUseCase !== undefined) data.hostingUseCase = fields.hostingUseCase;
      if (fields.gatewayKeyRef !== undefined) data.gatewayKeyRef = fields.gatewayKeyRef;
      if (fields.generationJobId !== undefined) data.generationJobId = fields.generationJobId;

      const count = await buildRecordRepository.updateHeld(
        claim.choiceId,
        { outcome: 'launching', claimedAt: claim.claimedAt },
        data,
        tx,
      );
      // The caller's own writes ride this transaction, and only when the claim still held.
      if (count === 1 && whenMoved) await whenMoved(tx);
      const row = await buildRecordRepository.findByChoiceId(claim.choiceId, tx);
      if (!row) throw notFound();
      return { record: toBuildRecordDTO(row), moved: count === 1 };
    });
  },

  /**
   * End the launch: move the held row from `launching` to `launched` (no failure fields)
   * or `failed` (both a non-blank code and message). Only the holder moves it; anyone
   * else gets the row as it stands with `moved: false`. `launching` is not a final
   * outcome, and a launched outcome may not carry a failure — refused before any write.
   */
  async settleOutcome(
    claim: BuildClaim,
    next: BuildSettlement,
    scope: BuildRecordScope,
  ): Promise<{ record: BuildRecordDTO; moved: boolean }> {
    let failureCode: string | null = null;
    let failureMessage: string | null = null;
    if (next.outcome === 'failed') {
      if (isBlank(next.failureCode) || isBlank(next.failureMessage)) {
        throw new InvalidBuildRecordError(
          'invalid_build_record',
          'A failed build needs a failure code and a failure message.',
        );
      }
      failureCode = next.failureCode.trim();
      failureMessage = next.failureMessage.trim();
    } else if (next.outcome === 'launched') {
      if (next.failureCode != null || next.failureMessage != null) {
        throw new InvalidBuildRecordError(
          'invalid_build_record',
          'A launched build carries no failure code or message.',
        );
      }
    } else {
      throw new InvalidBuildRecordError(
        'invalid_build_record',
        'A build ends as launched or failed, never as launching.',
      );
    }

    return withWorkspaceServiceContext(scope.workspaceId, async (tx) => {
      const count = await buildRecordRepository.updateHeld(
        claim.choiceId,
        { outcome: 'launching', claimedAt: claim.claimedAt },
        { outcome: next.outcome, failureCode, failureMessage },
        tx,
      );
      const row = await buildRecordRepository.findByChoiceId(claim.choiceId, tx);
      if (!row) throw notFound();
      return { record: toBuildRecordDTO(row), moved: count === 1 };
    });
  },

  /** Read a launch back by its choice id; null when the bound workspace cannot see it. */
  async getByChoiceId(choiceId: string, scope: BuildRecordScope): Promise<BuildRecordDTO | null> {
    const row = await withWorkspaceServiceContext(scope.workspaceId, (tx) =>
      buildRecordRepository.findByChoiceId(choiceId, tx),
    );
    return row ? toBuildRecordDTO(row) : null;
  },

  /**
   * Store when the app is due to be taken down, or lift it with null. It decides no
   * lifetime. A record already marked expired is left as it stands (`moved: false`), and so
   * is one with no expiry when the call lifts it.
   */
  async recordExpiry(
    recordId: string,
    expiresAt: Date | null,
    scope: BuildRecordScope,
  ): Promise<{ record: BuildRecordDTO; moved: boolean }> {
    return writeById(recordId, scope, (tx) =>
      buildRecordRepository.setExpiresAt(recordId, expiresAt, tx),
    );
  },

  /** Record that the builder's standing could not be read when the limits were applied. */
  async recordStandingUnreadable(
    recordId: string,
    scope: BuildRecordScope,
  ): Promise<BuildRecordDTO> {
    const { record } = await writeById(recordId, scope, (tx) =>
      buildRecordRepository.setStandingUnreadable(recordId, tx),
    );
    return record;
  },

  /**
   * Record that a due record's release began at `at`, which fixes its expiry for good. A
   * release begun already, a record not due and one lifted meanwhile answer `moved: false`.
   *
   * `heldElsewhere` runs first, in the same transaction: when it answers true the mark is
   * not written (`held: true`). It is how the sweep takes its lock and reads whether a
   * takeover holds the application, so the read and the mark commit together (MOTIR-13526).
   */
  async beginRelease(
    recordId: string,
    at: Date,
    scope: BuildRecordScope,
    heldElsewhere?: (tx: Prisma.TransactionClient) => Promise<boolean>,
  ): Promise<{ record: BuildRecordDTO; moved: boolean; held: boolean }> {
    let held = false;
    const written = await writeById(recordId, scope, async (tx) => {
      held = heldElsewhere ? await heldElsewhere(tx) : false;
      return held ? 0 : buildRecordRepository.markReleaseStarted(recordId, at, tx);
    });
    return { ...written, held };
  },

  /**
   * Mark a due record expired at `at`. Its outcome and its expiry stay as they were. A
   * repeat, a record not yet due and a record with no expiry each answer `moved: false`.
   */
  async markExpired(
    recordId: string,
    at: Date,
    scope: BuildRecordScope,
  ): Promise<{ record: BuildRecordDTO; moved: boolean }> {
    return writeById(recordId, scope, (tx) => buildRecordRepository.markExpired(recordId, at, tx));
  },

  /**
   * The ONE bound workspace's records due at `now`, oldest due first. The table's only
   * policy arms `app.workspace_id`, so a caller that needs every workspace enumerates them.
   */
  async listDueForExpiry(
    now: Date,
    scope: BuildRecordScope,
    limit: number = DUE_FOR_EXPIRY_LIMIT,
  ): Promise<BuildRecordDTO[]> {
    const rows = await withWorkspaceServiceContext(scope.workspaceId, (tx) =>
      buildRecordRepository.listDueForExpiry(scope.workspaceId, now, limit, tx),
    );
    return rows.map(toBuildRecordDTO);
  },

  /**
   * How many live apps an account holds against the cap in the workspace: its records that
   * carry an expiry and are not marked expired, a failed launch's included, since that is
   * released at its expiry too. It counts and refuses nothing.
   */
  async countLiveInScope(userId: string, scope: BuildRecordScope): Promise<number> {
    return withWorkspaceServiceContext(scope.workspaceId, (tx) =>
      buildRecordRepository.countLiveInScope(userId, scope.workspaceId, tx),
    );
  },
};
