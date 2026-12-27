// MOTIR-13587 — row-level security on the three tables of a change to a directly built app:
// the change record, the app's thread and its turns. Each is enabled and forced with one
// named workspace policy; the runtime role bound to its own workspace reads its rows, and
// bound to another it reads none, writes none and may not insert for the first.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { RLS_DENIAL, isRlsDenial } from '../helpers/sqlstate';
import { makeBuiltApp } from '../buildDirectly/directDeployFixtures';
import { armedTables, rlsEnabledTables } from './policyArms';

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

/** An app with one change and a thread of one turn, written through the owner client. */
async function changedApp(identifier: string) {
  const app = await makeBuiltApp(identifier);
  const { workspaceId, projectId } = app;
  const projectRepositoryId = app.repository.id;
  const change = await adminDb.directChange.create({
    data: {
      workspaceId,
      projectId,
      projectRepositoryId,
      requestedByUserId: app.ownerId,
      changeText: 'Add a due date.',
      hostingUseCase: 'internal_tool',
    },
  });
  const thread = await adminDb.directChangeThread.create({
    data: { workspaceId, projectRepositoryId },
  });
  const turn = await adminDb.directChangeTurn.create({
    data: {
      workspaceId,
      threadId: thread.id,
      seq: 1,
      role: 'user',
      kind: 'message',
      text: 'Add a due date.',
    },
  });
  return { ...app, projectRepositoryId, change, thread, turn };
}
type ChangedApp = Awaited<ReturnType<typeof changedApp>>;

/** The ids of one app's rows a transaction can see, table by table. */
async function visible(tx: Prisma.TransactionClient, app: ChangedApp) {
  const [change, thread, turn] = [
    await tx.directChange.findUnique({ where: { id: app.change.id } }),
    await tx.directChangeThread.findUnique({ where: { id: app.thread.id } }),
    await tx.directChangeTurn.findUnique({ where: { id: app.turn.id } }),
  ];
  return [change?.id ?? null, thread?.id ?? null, turn?.id ?? null];
}
const idsOf = (app: ChangedApp) => [app.change.id, app.thread.id, app.turn.id];
const stored = (app: ChangedApp) =>
  Promise.all([
    adminDb.directChange.findUnique({ where: { id: app.change.id } }),
    adminDb.directChangeThread.findUnique({ where: { id: app.thread.id } }),
    adminDb.directChangeTurn.findUnique({ where: { id: app.turn.id } }),
  ]);

describe.each(['direct_change', 'direct_change_thread', 'direct_change_turn'])('%s', (table) => {
  it('is enabled and forced, with a workspace arm and its one named policy', async () => {
    expect((await rlsEnabledTables()).has(table)).toBe(true);
    expect((await armedTables('app.workspace_id')).has(table)).toBe(true);
    const forced = await adminDb.$queryRaw<{ relname: string }[]>`
      SELECT relname FROM pg_class WHERE relname = ${table} AND relforcerowsecurity`;
    expect(forced).toHaveLength(1);
    const policies = await adminDb.$queryRaw<{ policyname: string }[]>`
      SELECT policyname FROM pg_policies WHERE tablename = ${table}`;
    expect(policies.map((p) => p.policyname)).toEqual([`${table}_active_workspace`]);
  });
});

describe('another workspace’s change, thread and turns', () => {
  it('are read by their own workspace and by no other', async () => {
    const [a, b] = [await changedApp('AAA'), await changedApp('BBB')];
    expect(await visible(adminDb, a)).toEqual(idsOf(a));
    expect(await asWorkspace(a.workspaceId, (tx) => visible(tx, a))).toEqual(idsOf(a));
    expect(await asWorkspace(b.workspaceId, (tx) => visible(tx, a))).toEqual([null, null, null]);
    // The stranger's binding works: it reads its own.
    expect(await asWorkspace(b.workspaceId, (tx) => visible(tx, b))).toEqual(idsOf(b));
  });

  it('cannot be updated or deleted', async () => {
    const [a, b] = [await changedApp('AAA'), await changedApp('BBB')];
    const before = await stored(a);
    const touched = await asWorkspace(b.workspaceId, async (tx) => {
      const createdAt = new Date(0);
      return [
        await tx.directChange.updateMany({
          where: { id: a.change.id },
          data: { changeText: 'x', outcome: 'live' },
        }),
        await tx.directChangeThread.updateMany({ where: { id: a.thread.id }, data: { createdAt } }),
        await tx.directChangeTurn.updateMany({ where: { id: a.turn.id }, data: { text: 'x' } }),
        await tx.directChangeTurn.deleteMany({ where: { id: a.turn.id } }),
        await tx.directChangeThread.deleteMany({ where: { id: a.thread.id } }),
        await tx.directChange.deleteMany({ where: { id: a.change.id } }),
      ].map(({ count }) => count);
    });
    expect(touched).toEqual([0, 0, 0, 0, 0, 0]);
    expect(await stored(a)).toEqual(before);
  });

  it.each([
    [
      'change',
      (tx: Prisma.TransactionClient, a: ChangedApp) =>
        tx.directChange.create({
          data: {
            workspaceId: a.workspaceId,
            projectId: a.projectId,
            projectRepositoryId: a.projectRepositoryId,
            changeText: 'x',
            hostingUseCase: 'mvp',
          },
        }),
    ],
    [
      'thread',
      async (tx: Prisma.TransactionClient, a: ChangedApp) =>
        tx.directChangeThread.create({
          data: { workspaceId: a.workspaceId, projectRepositoryId: a.projectRepositoryId },
        }),
    ],
    [
      'turn',
      (tx: Prisma.TransactionClient, a: ChangedApp) =>
        tx.directChangeTurn.create({
          data: {
            workspaceId: a.workspaceId,
            threadId: a.thread.id,
            seq: 2,
            role: 'user',
            kind: 'message',
            text: 'x',
          },
        }),
    ],
  ] as const)('refuse an inserted %s', async (kind, insert) => {
    const [a, b] = [await changedApp('AAA'), await changedApp('BBB')];
    // The app's one thread would collide on its unique repository; clear the way, so the
    // refusal is the policy's.
    if (kind === 'thread') await adminDb.directChangeThread.delete({ where: { id: a.thread.id } });
    await expect(
      asWorkspace(b.workspaceId, (tx) => insert(tx, a) as Promise<unknown>),
      RLS_DENIAL,
    ).rejects.toSatisfy(isRlsDenial);
    // The same insert from its own workspace is accepted.
    await expect(
      asWorkspace(a.workspaceId, (tx) => insert(tx, a) as Promise<unknown>),
    ).resolves.toMatchObject({ workspaceId: a.workspaceId });
  });
});
