// MOTIR-13760 — the system flag bound for one step inside a transaction that is already open.
import { afterAll, expect, it } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { withSystemContext, withSystemReach, withWorkspaceContext } from '@/lib/workspaces/context';

afterAll(() => db.$disconnect());

const bound = async (tx: Prisma.TransactionClient) => {
  const [row] = await tx.$queryRaw<{ flag: string | null; workspace: string | null }[]>`
    SELECT current_setting('app.system_admin', true) AS flag,
           current_setting('app.workspace_id', true) AS workspace
  `;
  return { flag: row!.flag || null, workspace: row!.workspace || null };
};
const inWorkspace = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
  withWorkspaceContext({ userId: 'ada', workspaceId: 'w1' }, fn);

it('binds the flag for the step alone and keeps the workspace bound throughout', async () => {
  await inWorkspace(async (tx) => {
    expect(await withSystemReach(tx, () => bound(tx))).toEqual({ flag: 'true', workspace: 'w1' });
    expect(await bound(tx)).toEqual({ flag: null, workspace: 'w1' });
  });
});

it('leaves a transaction that already had the flag with it', async () => {
  await withSystemContext(async (tx) => {
    await withSystemReach(tx, async () => undefined);
    expect((await bound(tx)).flag).toBe('true');
  });
});

it('drops the flag after a refusal, and lets a database failure through as it is', async () => {
  await inWorkspace(async (tx) => {
    const refused = withSystemReach(tx, async () => {
      throw new Error('refused');
    });
    await expect(refused).rejects.toThrow('refused');
    expect((await bound(tx)).flag).toBeNull();
  });
  const failed = inWorkspace((tx) =>
    withSystemReach(tx, () => tx.$executeRawUnsafe('SELECT 1 / 0')),
  );
  await expect(failed).rejects.toThrow(/division by zero/);
});
