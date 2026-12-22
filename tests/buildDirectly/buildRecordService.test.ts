import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { InvalidBuildRecordError } from '@/lib/buildDirectly/errors';
import { buildRecordRepository } from '@/lib/repositories/buildRecordRepository';
import {
  BUILD_LAUNCH_CLAIM_STALE_MS,
  buildClaimOf,
  buildRecordService,
} from '@/lib/services/buildRecordService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

async function twoWorkspaces() {
  const a = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  const b = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
  return { a, b };
}

/** Run as the runtime role, bound to one workspace — the test connection is a superuser. */
function asWorkspace<T>(
  workspaceId: string,
  fn: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.workspace_id', ${workspaceId}, true)`;
    await tx.$executeRawUnsafe('SET LOCAL ROLE motir_app');
    return fn(tx);
  });
}

type Fixture = Awaited<ReturnType<typeof twoWorkspaces>>['a'];

function claimInput(a: Fixture, choiceId = 'choice-1') {
  return { choiceId, userId: a.ownerId, hostingUseCase: 'mvp' as const };
}

/** Rewrite a row's claim time through the owner connection, to age or reset it. */
async function setClaimedAt(choiceId: string, claimedAt: Date) {
  await adminDb.buildRecord.update({ where: { choiceId }, data: { claimedAt } });
}

describe('claim', () => {
  it('writes one launching row for a choice with no record and reads it back', async () => {
    const { a } = await twoWorkspaces();
    const { record, claimed } = await buildRecordService.claim(claimInput(a), {
      workspaceId: a.workspaceId,
    });
    expect(claimed).toBe(true);
    expect(record).toEqual({
      id: expect.any(String),
      choiceId: 'choice-1',
      userId: a.ownerId,
      projectId: null,
      repositoryId: null,
      hostingUseCase: 'mvp',
      gatewayKeyRef: null,
      generationJobId: null,
      outcome: 'launching',
      claimedAt: expect.any(Date),
      failureCode: null,
      failureMessage: null,
      createdAt: expect.any(Date),
    });
    expect(record).not.toHaveProperty('workspaceId');
    expect(await adminDb.buildRecord.count()).toBe(1);

    const read = await buildRecordService.getByChoiceId('choice-1', { workspaceId: a.workspaceId });
    expect(read).toEqual(record);
  });

  it('stores no hosting use case when none is given', async () => {
    const { a } = await twoWorkspaces();
    const { record } = await buildRecordService.claim(
      { choiceId: 'choice-1', userId: a.ownerId },
      { workspaceId: a.workspaceId },
    );
    expect(record.hostingUseCase).toBeNull();
  });

  it('lets exactly one of two concurrent claims of a new choice hold it', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const results = await Promise.all([
      buildRecordService.claim(claimInput(a), scope),
      buildRecordService.claim(claimInput(a), scope),
    ]);
    expect(results.filter((r) => r.claimed)).toHaveLength(1);
    expect(await adminDb.buildRecord.count()).toBe(1);
  });

  it('lets exactly one of two concurrent claims of a failed record hold it', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const first = await buildRecordService.claim(claimInput(a), scope);
    await buildRecordService.settleOutcome(
      buildClaimOf(first.record),
      { outcome: 'failed', failureCode: 'mint', failureMessage: 'The key mint failed.' },
      scope,
    );
    await new Promise((r) => setTimeout(r, 5));

    const results = await Promise.all([
      buildRecordService.claim(claimInput(a), scope),
      buildRecordService.claim(claimInput(a), scope),
    ]);
    expect(results.filter((r) => r.claimed)).toHaveLength(1);
    expect(await adminDb.buildRecord.count()).toBe(1);
    const row = await adminDb.buildRecord.findUniqueOrThrow({ where: { choiceId: 'choice-1' } });
    expect(row.outcome).toBe('launching');
  });

  it('returns a fresh launching row unchanged and unclaimed', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const first = await buildRecordService.claim(claimInput(a), scope);
    const second = await buildRecordService.claim(claimInput(a), scope);
    expect(second.claimed).toBe(false);
    expect(second.record).toEqual(first.record);
  });

  it('takes over a launching row whose claim is stale, keeping what was recorded', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const first = await buildRecordService.claim(claimInput(a), scope);
    await buildRecordService.recordProgress(
      buildClaimOf(first.record),
      { projectId: a.projectId, gatewayKeyRef: 42 },
      scope,
    );
    await setClaimedAt('choice-1', new Date(Date.now() - BUILD_LAUNCH_CLAIM_STALE_MS - 1000));

    const second = await buildRecordService.claim(claimInput(a), scope);
    expect(second.claimed).toBe(true);
    expect(second.record.outcome).toBe('launching');
    expect(second.record.projectId).toBe(a.projectId);
    expect(second.record.gatewayKeyRef).toBe(42);
    expect(second.record.claimedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(await adminDb.buildRecord.count()).toBe(1);
  });

  it('takes over a failed row, clearing the failure pair and keeping the recorded ids', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const first = await buildRecordService.claim(claimInput(a), scope);
    await buildRecordService.recordProgress(
      buildClaimOf(first.record),
      { projectId: a.projectId },
      scope,
    );
    await buildRecordService.settleOutcome(
      buildClaimOf(first.record),
      { outcome: 'failed', failureCode: 'job', failureMessage: 'The job did not start.' },
      scope,
    );
    await new Promise((r) => setTimeout(r, 5));

    const retry = await buildRecordService.claim(claimInput(a), scope);
    expect(retry.claimed).toBe(true);
    expect(retry.record).toMatchObject({
      outcome: 'launching',
      projectId: a.projectId,
      failureCode: null,
      failureMessage: null,
    });
  });

  it('never claims a launched row', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const first = await buildRecordService.claim(claimInput(a), scope);
    await buildRecordService.settleOutcome(
      buildClaimOf(first.record),
      { outcome: 'launched' },
      scope,
    );
    await setClaimedAt('choice-1', new Date(Date.now() - 10 * BUILD_LAUNCH_CLAIM_STALE_MS));

    const again = await buildRecordService.claim(claimInput(a), scope);
    expect(again.claimed).toBe(false);
    expect(again.record.outcome).toBe('launched');
  });

  it('refuses a blank choice id and writes nothing', async () => {
    const { a } = await twoWorkspaces();
    await expect(
      buildRecordService.claim(claimInput(a, '   '), { workspaceId: a.workspaceId }),
    ).rejects.toMatchObject({ name: 'InvalidBuildRecordError', code: 'invalid_build_record' });
    expect(await adminDb.buildRecord.count()).toBe(0);
  });

  it('refuses a choice id another workspace already holds', async () => {
    const { a, b } = await twoWorkspaces();
    await buildRecordService.claim(claimInput(a), { workspaceId: a.workspaceId });
    await expect(
      buildRecordService.claim(claimInput(b), { workspaceId: b.workspaceId }),
    ).rejects.toBeInstanceOf(InvalidBuildRecordError);
    expect(await adminDb.buildRecord.count()).toBe(1);
  });
});

describe('recordProgress', () => {
  it('writes the project, repository row, key reference and job while the claim is held', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const { record } = await buildRecordService.claim(claimInput(a), scope);
    const repo = await adminDb.projectRepo.create({
      data: {
        workspaceId: a.workspaceId,
        projectId: a.projectId,
        role: 'other',
        name: 'app',
        seedSource: 'blank',
        state: 'connected',
        position: 'a0',
      },
    });
    const job = await adminDb.generationJob.create({
      data: {
        workspaceId: a.workspaceId,
        projectId: a.projectId,
        projectRepositoryId: repo.id,
        hostingUseCase: 'mvp',
        reportTokenHash: 'hash',
      },
    });

    const result = await buildRecordService.recordProgress(
      buildClaimOf(record),
      {
        projectId: a.projectId,
        repositoryId: repo.id,
        gatewayKeyRef: 7,
        generationJobId: job.id,
        hostingUseCase: 'internal_tool',
      },
      scope,
    );
    expect(result.moved).toBe(true);
    expect(result.record).toMatchObject({
      projectId: a.projectId,
      repositoryId: repo.id,
      gatewayKeyRef: 7,
      generationJobId: job.id,
      hostingUseCase: 'internal_tool',
      outcome: 'launching',
    });
  });

  it('changes nothing for a holder that lost its claim', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const first = await buildRecordService.claim(claimInput(a), scope);
    await setClaimedAt('choice-1', new Date(Date.now() - BUILD_LAUNCH_CLAIM_STALE_MS - 1000));
    const taker = await buildRecordService.claim(claimInput(a), scope);
    expect(taker.claimed).toBe(true);

    const stale = await buildRecordService.recordProgress(
      buildClaimOf(first.record),
      { gatewayKeyRef: 99 },
      scope,
    );
    expect(stale.moved).toBe(false);
    expect(stale.record.gatewayKeyRef).toBeNull();
  });

  it('changes nothing once the record is settled', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const { record } = await buildRecordService.claim(claimInput(a), scope);
    await buildRecordService.settleOutcome(buildClaimOf(record), { outcome: 'launched' }, scope);
    const late = await buildRecordService.recordProgress(
      buildClaimOf(record),
      { gatewayKeyRef: 5 },
      scope,
    );
    expect(late.moved).toBe(false);
    expect(late.record.gatewayKeyRef).toBeNull();
  });

  it('is a no-op write for an empty field set', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const { record } = await buildRecordService.claim(claimInput(a), scope);
    const result = await buildRecordService.recordProgress(buildClaimOf(record), {}, scope);
    expect(result.record.outcome).toBe('launching');
  });

  it('throws the typed not-found for a choice with no record', async () => {
    const { a } = await twoWorkspaces();
    await expect(
      buildRecordService.recordProgress(
        { choiceId: 'missing', claimedAt: new Date() },
        { gatewayKeyRef: 1 },
        { workspaceId: a.workspaceId },
      ),
    ).rejects.toMatchObject({ name: 'InvalidBuildRecordError', code: 'build_record_not_found' });
  });
});

describe('settleOutcome', () => {
  it('settles to launched with no failure fields and moves the row once', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const { record } = await buildRecordService.claim(claimInput(a), scope);
    const settled = await buildRecordService.settleOutcome(
      buildClaimOf(record),
      { outcome: 'launched' },
      scope,
    );
    expect(settled.moved).toBe(true);
    expect(settled.record).toMatchObject({
      outcome: 'launched',
      failureCode: null,
      failureMessage: null,
    });

    const again = await buildRecordService.settleOutcome(
      buildClaimOf(record),
      { outcome: 'failed', failureCode: 'x', failureMessage: 'y' },
      scope,
    );
    expect(again.moved).toBe(false);
    expect(again.record.outcome).toBe('launched');
  });

  it('settles to failed with both the code and the message, trimmed', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const { record } = await buildRecordService.claim(claimInput(a), scope);
    const settled = await buildRecordService.settleOutcome(
      buildClaimOf(record),
      { outcome: 'failed', failureCode: ' no_credit ', failureMessage: ' Out of credit. ' },
      scope,
    );
    expect(settled.moved).toBe(true);
    expect(settled.record).toMatchObject({
      outcome: 'failed',
      failureCode: 'no_credit',
      failureMessage: 'Out of credit.',
    });
  });

  it('changes nothing for a holder whose claim was taken over', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const first = await buildRecordService.claim(claimInput(a), scope);
    await setClaimedAt('choice-1', new Date(Date.now() - BUILD_LAUNCH_CLAIM_STALE_MS - 1000));
    await buildRecordService.claim(claimInput(a), scope);

    const lost = await buildRecordService.settleOutcome(
      buildClaimOf(first.record),
      { outcome: 'launched' },
      scope,
    );
    expect(lost.moved).toBe(false);
    expect(lost.record.outcome).toBe('launching');
  });

  it('refuses an unstated outcome before writing anything', async () => {
    const { a } = await twoWorkspaces();
    const scope = { workspaceId: a.workspaceId };
    const { record } = await buildRecordService.claim(claimInput(a), scope);
    const claim = buildClaimOf(record);
    const refusals = [
      { outcome: 'failed', failureCode: 'only-code', failureMessage: '  ' },
      { outcome: 'failed', failureCode: '', failureMessage: 'only message' },
      { outcome: 'launched', failureCode: 'x' },
      { outcome: 'launched', failureMessage: 'y' },
      { outcome: 'launching' },
    ] as const;
    for (const next of refusals) {
      await expect(
        buildRecordService.settleOutcome(claim, next as never, scope),
      ).rejects.toMatchObject({ code: 'invalid_build_record' });
    }
    const row = await adminDb.buildRecord.findUniqueOrThrow({ where: { choiceId: 'choice-1' } });
    expect(row.outcome).toBe('launching');
    expect(row.failureCode).toBeNull();
  });

  it('throws the typed not-found for a choice with no record', async () => {
    const { a } = await twoWorkspaces();
    await expect(
      buildRecordService.settleOutcome(
        { choiceId: 'missing', claimedAt: new Date() },
        { outcome: 'launched' },
        { workspaceId: a.workspaceId },
      ),
    ).rejects.toMatchObject({ code: 'build_record_not_found' });
  });
});

describe('getByChoiceId and tenancy', () => {
  it('returns null for a choice id another workspace holds', async () => {
    const { a, b } = await twoWorkspaces();
    await buildRecordService.claim(claimInput(a), { workspaceId: a.workspaceId });
    expect(
      await buildRecordService.getByChoiceId('choice-1', { workspaceId: b.workspaceId }),
    ).toBeNull();
    expect(
      await buildRecordService.getByChoiceId('nothing', { workspaceId: a.workspaceId }),
    ).toBeNull();
  });

  it('hides the row from the runtime role bound to another workspace', async () => {
    const { a, b } = await twoWorkspaces();
    await buildRecordService.claim(claimInput(a), { workspaceId: a.workspaceId });
    const seenByB = await asWorkspace(b.workspaceId, (tx) =>
      buildRecordRepository.findByChoiceId('choice-1', tx),
    );
    expect(seenByB).toBeNull();
    const seenByA = await asWorkspace(a.workspaceId, (tx) =>
      buildRecordRepository.findByChoiceId('choice-1', tx),
    );
    expect(seenByA?.choiceId).toBe('choice-1');
  });

  it('refuses a write for another workspace at the policy', async () => {
    const { a, b } = await twoWorkspaces();
    await expect(
      asWorkspace(a.workspaceId, (tx) =>
        buildRecordRepository.create(
          {
            workspaceId: b.workspaceId,
            choiceId: 'forged',
            userId: a.ownerId,
            hostingUseCase: null,
            claimedAt: new Date(),
          },
          tx,
        ),
      ),
    ).rejects.toBeDefined();
  });

  it('reads through the repository with the read client when no transaction is given', async () => {
    const { a } = await twoWorkspaces();
    await buildRecordService.claim(claimInput(a), { workspaceId: a.workspaceId });
    // No bound workspace: the read client sees zero rows rather than raising.
    expect(await buildRecordRepository.findByChoiceId('choice-1')).toBeNull();
  });
});
