import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { withSystemContext } from '@/lib/workspaces/context';
import { enqueueEventInTransaction, prepareEventEnqueue } from '@/lib/jobs/engine/dispatcher';
import { manifestJobs } from '@/lib/jobs/engine/manifest';
import {
  dispatchSystemEventInTransaction,
  prepareSystemEventInTransaction,
} from '@/lib/jobs/sendEvent';
import { jobQueueRepository } from '@/lib/repositories/jobQueueRepository';
import { adminDb } from '../helpers/adminDb';
import { truncateJobRuns } from '../helpers/db';
import '@/lib/jobs/registry';

// THE IN-TRANSACTION (OUTBOX) EMIT DOOR (Bug MOTIR-12375), against real Postgres.
//
// The webhook inbox saves a delivery and enqueues the run that processes it in ONE
// transaction, so a burst costs one pooled connection per delivery instead of four.
// What this door owes its caller, pinned here:
//
//   1. the subscribers are resolved BEFORE the caller's transaction, and an event
//      with a debounced subscriber is refused there, before anything is written;
//   2. the event and its runs commit or roll back WITH the caller's own writes;
//   3. a failing write rolls back to its savepoint and is rethrown, leaving the
//      caller's transaction usable and its earlier writes committed;
//   4. a run that already exists is reported, never raised.

const DELIVERY = 'system.github-webhook-delivery' as const;

function deliveryData(deliveryId: string, generation = 0) {
  return {
    deliveryId,
    generation,
    idempotencyKey: `${deliveryId}:${generation}`,
    workspaceId: null,
  };
}

/** Record every raw statement a transaction runs, and still run it. */
function recordRawStatements(tx: Prisma.TransactionClient, onSql: (sql: string) => void): void {
  const exec = tx.$executeRawUnsafe.bind(tx);
  vi.spyOn(tx, '$executeRawUnsafe').mockImplementation((sql: string, ...values: unknown[]) => {
    onSql(sql);
    return exec(sql, ...values);
  });
}

beforeEach(async () => {
  await truncateJobRuns();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await truncateJobRuns();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('prepareEventEnqueue', () => {
  it('resolves the subscribers of an event', async () => {
    const prepared = await prepareEventEnqueue(DELIVERY);
    expect(prepared.name).toBe(DELIVERY);
    expect(prepared.subscribers.map((s) => s.id)).toEqual([DELIVERY]);
  });

  it('refuses an event with a debounced subscriber, naming it', async () => {
    const debounced = manifestJobs().find((job) => job.debounce !== undefined && job.trigger);
    expect(debounced).toBeDefined();
    await expect(prepareEventEnqueue(debounced!.trigger!)).rejects.toThrow(
      new RegExp(`debounced subscribers \\(.*${debounced!.id}`),
    );
  });
});

describe('enqueueEventInTransaction', () => {
  it('writes the event, its run and a NOTIFY with the caller’s transaction', async () => {
    const prepared = await prepareEventEnqueue(DELIVERY);
    const notifies: string[] = [];
    const result = await withSystemContext(async (tx) => {
      recordRawStatements(tx, (sql) => {
        if (sql.startsWith('NOTIFY')) notifies.push(sql);
      });
      return enqueueEventInTransaction(tx, prepared, deliveryData('d-1'), {
        idempotencyKey: 'd-1:0',
      });
    });

    expect(result).toMatchObject({ enqueued: [DELIVERY], alreadyEnqueued: [], failed: [] });
    expect(result.eventId).not.toBeNull();
    expect(notifies).toEqual(['NOTIFY motir_job_queue']);
    const run = await adminDb.jobQueueRun.findFirstOrThrow({ where: { jobId: DELIVERY } });
    expect(run).toMatchObject({
      eventId: result.eventId,
      idempotencyKey: 'd-1:0',
      workspaceId: null,
    });
  });

  it('rolls back with the caller: nothing is enqueued when the caller’s transaction fails', async () => {
    const prepared = await prepareEventEnqueue(DELIVERY);
    await expect(
      withSystemContext(async (tx) => {
        await enqueueEventInTransaction(tx, prepared, deliveryData('d-2'));
        throw new Error('caller failed after the enqueue');
      }),
    ).rejects.toThrow('caller failed after the enqueue');
    expect(await adminDb.jobEvent.count()).toBe(0);
    expect(await adminDb.jobQueueRun.count()).toBe(0);
  });

  it('reports a run that already exists, raises nothing, and does not NOTIFY', async () => {
    const prepared = await prepareEventEnqueue(DELIVERY);
    await withSystemContext((tx) => enqueueEventInTransaction(tx, prepared, deliveryData('d-3')));
    const statements: string[] = [];

    const again = await withSystemContext(async (tx) => {
      recordRawStatements(tx, (sql) => statements.push(sql));
      return enqueueEventInTransaction(tx, prepared, deliveryData('d-3'));
    });

    expect(again).toMatchObject({ enqueued: [], alreadyEnqueued: [DELIVERY], failed: [] });
    expect(statements.some((sql) => sql.startsWith('NOTIFY'))).toBe(false);
    expect(await adminDb.jobQueueRun.count()).toBe(1);
  });

  it('rolls back to its savepoint and rethrows, and the caller’s earlier write still commits', async () => {
    const prepared = await prepareEventEnqueue(DELIVERY);
    vi.spyOn(jobQueueRepository, 'createIfAbsent').mockImplementation(async (_data, tx) => {
      await tx.$executeRawUnsafe('SELECT * FROM motir_12375_no_such_table');
      return null;
    });

    const outcome = await withSystemContext(async (tx) => {
      // The caller's own write, before the enqueue.
      await tx.githubWebhookDelivery.create({
        data: { deliveryId: 'd-4', event: 'check_run', payload: {} },
      });
      const err = await enqueueEventInTransaction(tx, prepared, deliveryData('d-4')).catch(
        (e: unknown) => e,
      );
      // The transaction is still usable after the failure.
      const seen = await tx.githubWebhookDelivery.count({ where: { deliveryId: 'd-4' } });
      return { err, seen };
    });

    expect(outcome.err).toBeInstanceOf(Error);
    expect(String((outcome.err as Error).message)).toMatch(/motir_12375_no_such_table/);
    expect(outcome.seen).toBe(1);
    expect(await adminDb.githubWebhookDelivery.count({ where: { deliveryId: 'd-4' } })).toBe(1);
    expect(await adminDb.jobEvent.count()).toBe(0);
    await adminDb.githubWebhookDelivery.deleteMany({ where: { deliveryId: 'd-4' } });
  });

  it('writes an event with no payload as an empty, untenanted one', async () => {
    const prepared = await prepareEventEnqueue(DELIVERY);
    const result = await withSystemContext((tx) =>
      enqueueEventInTransaction(tx, prepared, undefined),
    );
    const event = await adminDb.jobEvent.findUniqueOrThrow({ where: { id: result.eventId! } });
    expect(event).toMatchObject({ data: {}, workspaceId: null, idempotencyKey: null });
  });

  it('writes nothing for an event no job subscribes to', async () => {
    const prepared = await prepareEventEnqueue('motir-12375/no-subscriber');
    const result = await withSystemContext((tx) =>
      enqueueEventInTransaction(tx, prepared, { workspaceId: null }),
    );
    expect(result).toEqual({
      eventId: null,
      enqueued: [],
      alreadyEnqueued: [],
      coalesced: [],
      failed: [],
    });
    expect(await adminDb.jobEvent.count()).toBe(0);
  });
});

describe('the sendEvent door — dispatchSystemEventInTransaction', () => {
  it('keys the event on the payload’s idempotency key and enqueues its run', async () => {
    const prepared = await prepareSystemEventInTransaction(DELIVERY);
    await withSystemContext((tx) =>
      dispatchSystemEventInTransaction(tx, prepared, deliveryData('d-5', 2)),
    );
    const event = await adminDb.jobEvent.findFirstOrThrow({ where: { name: DELIVERY } });
    expect(event.idempotencyKey).toBe('d-5:2');
    expect(await adminDb.jobQueueRun.count({ where: { idempotencyKey: 'd-5:2' } })).toBe(1);
  });
});
