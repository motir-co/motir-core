// MOTIR-13150 — the stage events of a generation job against real Postgres:
// ordered appends, the exclusive since-sequence read, job scoping, transaction
// rollback, the typed sequence refusal and workspace row-level security.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import {
  GenerationStageInvalidError,
  GenerationStageSequenceTakenError,
} from '@/lib/hosting/errors';
import { CHANGE_STAGES, CHANGE_STAGE_TEXT, stageEventText } from '@/lib/hosting/changeStageEvents';
import { GENERATION_STAGES, type GenerationStage } from '@/lib/hosting/generationStageEvents';
import {
  GENERATION_STAGE_EVENTS_DEFAULT_PAGE,
  createGenerationStageEventRecorder,
  listGenerationStageEvents,
} from '@/lib/services/generationStageEventService';
import { withWorkspaceServiceContext } from '@/lib/workspaces/context';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { RLS_DENIAL, isRlsDenial } from '../helpers/sqlstate';
import { armedTables, rlsEnabledTables } from '../rls/policyArms';

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** Run as the runtime role, bound to one workspace — the test connection is a
 *  superuser and bypasses row-level security. */
function asWorkspace<T>(
  workspaceId: string,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.workspace_id', ${workspaceId}, true)`;
    await tx.$executeRawUnsafe('SET LOCAL ROLE motir_app');
    return fn(tx);
  });
}

const read = (
  workspaceId: string,
  jobId: string,
  options?: Parameters<typeof listGenerationStageEvents>[1],
) =>
  withWorkspaceServiceContext(workspaceId, (tx) => listGenerationStageEvents(jobId, options, tx));

describe('createGenerationStageEventRecorder', () => {
  it('numbers a job’s events from 1, one more each time, filling the canonical text', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    const recorder = createGenerationStageEventRecorder(workspaceId, 'job-1');
    const stored = [];
    for (const stage of GENERATION_STAGES) stored.push(await recorder.append(stage));

    expect(stored.map((event) => event.sequenceNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(stored.map((event) => event.stage)).toEqual([...GENERATION_STAGES]);
    for (const event of stored) {
      expect(event.text).toBe(stageEventText(event.stage));
      expect(new Date(event.createdAt).toISOString()).toBe(event.createdAt);
    }
  });

  it('records a retried stage as a second event rather than refusing it', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    const recorder = createGenerationStageEventRecorder(workspaceId, 'job-retry');
    await recorder.append('writing_schema');
    await recorder.append('writing_schema');
    const events = await read(workspaceId, 'job-retry');
    expect(events.map((e) => [e.sequenceNumber, e.stage])).toEqual([
      [1, 'writing_schema'],
      [2, 'writing_schema'],
    ]);
  });

  it('records a change stage with its own sentence, as the job’s next event (MOTIR-13575)', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    const recorder = createGenerationStageEventRecorder(workspaceId, 'job-change');
    await recorder.append('reading_idea');
    const stored = [];
    for (const stage of CHANGE_STAGES) stored.push(await recorder.append(stage));

    expect(stored.map((event) => [event.sequenceNumber, event.stage, event.text])).toEqual(
      CHANGE_STAGES.map((stage, i) => [i + 2, stage, CHANGE_STAGE_TEXT[stage]]),
    );
    // What was stored, and what the lister reads back, are the same change stages.
    const rows = await adminDb.generationStageEvent.findMany({
      where: { generationJobId: 'job-change' },
      orderBy: { sequenceNumber: 'asc' },
    });
    expect(rows.slice(1).map((row) => [row.stage, row.text])).toEqual(
      CHANGE_STAGES.map((stage) => [stage, CHANGE_STAGE_TEXT[stage]]),
    );
    const events = await read(workspaceId, 'job-change');
    expect(events.slice(1)).toEqual(stored);

    await expect(recorder.append('change_nothing' as GenerationStage)).rejects.toBeInstanceOf(
      GenerationStageInvalidError,
    );
    expect(await adminDb.generationStageEvent.count()).toBe(4);
  });

  it('refuses a stage of neither vocabulary before anything is written', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    const recorder = createGenerationStageEventRecorder(workspaceId, 'job-bad');
    await expect(recorder.append('nope' as GenerationStage)).rejects.toBeInstanceOf(
      GenerationStageInvalidError,
    );
    expect(await adminDb.generationStageEvent.count()).toBe(0);
  });

  it('keeps each job’s numbering and reads to itself, within one workspace', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    const one = createGenerationStageEventRecorder(workspaceId, 'job-a');
    const two = createGenerationStageEventRecorder(workspaceId, 'job-b');
    await one.append('reading_idea');
    await two.append('reading_idea');
    await one.append('designing_domain');

    expect((await read(workspaceId, 'job-a')).map((e) => e.sequenceNumber)).toEqual([1, 2]);
    expect((await read(workspaceId, 'job-b')).map((e) => e.sequenceNumber)).toEqual([1]);
    expect(await read(workspaceId, 'job-none')).toEqual([]);
  });
});

describe('listGenerationStageEvents', () => {
  it('reads in ascending sequence order, the since sequence exclusive and 0 from the first', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    const recorder = createGenerationStageEventRecorder(workspaceId, 'job-since');
    for (const stage of GENERATION_STAGES) await recorder.append(stage);

    const all = await read(workspaceId, 'job-since');
    expect(all.map((e) => e.sequenceNumber)).toEqual([1, 2, 3, 4, 5]);
    expect(await read(workspaceId, 'job-since', { sinceSequence: 0 })).toEqual(all);
    expect(
      (await read(workspaceId, 'job-since', { sinceSequence: 3 })).map((e) => e.sequenceNumber),
    ).toEqual([4, 5]);
    expect(await read(workspaceId, 'job-since', { sinceSequence: 5 })).toEqual([]);
    expect(
      (await read(workspaceId, 'job-since', { pageSize: 2 })).map((e) => e.sequenceNumber),
    ).toEqual([1, 2]);
    expect(GENERATION_STAGE_EVENTS_DEFAULT_PAGE).toBe(200);
  });

  it('orders by sequence number, not by write time', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    // Written out of order, with write times that disagree with the sequence.
    await adminDb.generationStageEvent.createMany({
      data: [
        {
          workspaceId,
          generationJobId: 'job-order',
          sequenceNumber: 2,
          stage: 'writing_schema',
          text: 'b',
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
        {
          workspaceId,
          generationJobId: 'job-order',
          sequenceNumber: 1,
          stage: 'reading_idea',
          text: 'a',
          createdAt: new Date('2026-01-02T00:00:00Z'),
        },
      ],
    });
    expect((await read(workspaceId, 'job-order')).map((e) => e.sequenceNumber)).toEqual([1, 2]);
  });
});

describe('transactions', () => {
  it('writes inside a caller’s transaction: a rollback leaves no row, a commit leaves it', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    const recorder = createGenerationStageEventRecorder(workspaceId, 'job-tx');

    await expect(
      withWorkspaceServiceContext(workspaceId, async (tx) => {
        await recorder.append('reading_idea', tx);
        throw new Error('roll back');
      }),
    ).rejects.toThrow('roll back');
    expect(await adminDb.generationStageEvent.count()).toBe(0);

    await withWorkspaceServiceContext(workspaceId, async (tx) => {
      await recorder.append('reading_idea', tx);
      await recorder.append('designing_domain', tx);
    });
    expect(await adminDb.generationStageEvent.count()).toBe(2);
  });

  it('leaves the row committed when it opens its own workspace-bound transaction', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    await createGenerationStageEventRecorder(workspaceId, 'job-own').append('finishing');
    const rows = await adminDb.generationStageEvent.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ workspaceId, generationJobId: 'job-own', sequenceNumber: 1 });
  });
});

describe('the unique (job, sequence) index', () => {
  it('turns a lost race into a typed error and writes no second row', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    const recorder = createGenerationStageEventRecorder(workspaceId, 'job-race');
    // Another appender takes number 1 after this one has read "none yet".
    const racing = withWorkspaceServiceContext(workspaceId, async (tx) => {
      await tx.generationStageEvent.create({
        data: {
          workspaceId,
          generationJobId: 'job-race',
          sequenceNumber: 1,
          stage: 'reading_idea',
          text: 'x',
        },
      });
      return tx;
    });
    await racing;
    const spy = await withWorkspaceServiceContext(workspaceId, async (tx) => {
      // Hide the existing row from the allocator, the way a concurrent read would.
      const real = tx.generationStageEvent.aggregate.bind(tx.generationStageEvent);
      (tx.generationStageEvent as { aggregate: unknown }).aggregate = async () => ({
        _max: { sequenceNumber: null },
      });
      try {
        await recorder.append('designing_domain', tx);
        return null;
      } catch (error) {
        return error;
      } finally {
        (tx.generationStageEvent as { aggregate: unknown }).aggregate = real;
      }
    });
    expect(spy).toBeInstanceOf(GenerationStageSequenceTakenError);
    expect(spy).toMatchObject({
      code: 'GENERATION_STAGE_SEQUENCE_TAKEN',
      generationJobId: 'job-race',
      sequenceNumber: 1,
    });
    expect(await adminDb.generationStageEvent.count()).toBe(1);
  });

  it('rethrows any other database failure unchanged', async () => {
    const { workspaceId } = await makeWorkItemFixture();
    const recorder = createGenerationStageEventRecorder('no-such-workspace', 'job-fk');
    await expect(
      withWorkspaceServiceContext(workspaceId, (tx) => recorder.append('reading_idea', tx)),
    ).rejects.not.toBeInstanceOf(GenerationStageSequenceTakenError);
  });
});

describe('generation_stage_event row-level security', () => {
  it('is enabled and forced with the house workspace policy', async () => {
    expect((await rlsEnabledTables()).has('generation_stage_event')).toBe(true);
    expect((await armedTables('app.workspace_id')).has('generation_stage_event')).toBe(true);
    const forced = await adminDb.$queryRaw<{ relname: string }[]>`
      SELECT relname FROM pg_class WHERE relname = 'generation_stage_event' AND relforcerowsecurity
    `;
    expect(forced).toHaveLength(1);
    const policies = await adminDb.$queryRaw<{ policyname: string; cmd: string }[]>`
      SELECT policyname, cmd FROM pg_policies WHERE tablename = 'generation_stage_event'
    `;
    expect(policies).toEqual([
      { policyname: 'generation_stage_event_active_workspace', cmd: 'ALL' },
    ]);
  });

  it('hides workspace A’s events from workspace B and refuses B’s write into A', async () => {
    const a = await makeWorkItemFixture({ name: 'AAA', identifier: 'AAA' });
    const b = await makeWorkItemFixture({ name: 'BBB', identifier: 'BBB' });
    await createGenerationStageEventRecorder(a.workspaceId, 'job-rls').append('reading_idea');

    const own = await asWorkspace(a.workspaceId, (tx) => tx.generationStageEvent.findMany());
    expect(own).toHaveLength(1);
    expect(await asWorkspace(b.workspaceId, (tx) => tx.generationStageEvent.findMany())).toEqual(
      [],
    );

    const insert = asWorkspace(b.workspaceId, (tx) =>
      tx.generationStageEvent.create({
        data: {
          workspaceId: a.workspaceId,
          generationJobId: 'job-rls',
          sequenceNumber: 2,
          stage: 'finishing',
          text: 'x',
        },
      }),
    );
    await expect(insert, RLS_DENIAL).rejects.toSatisfy(isRlsDenial);
    expect(await adminDb.generationStageEvent.count()).toBe(1);
  });
});
