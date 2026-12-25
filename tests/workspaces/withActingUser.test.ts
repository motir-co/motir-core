// MOTIR-13491 — a person bound for one question inside a transaction that is already open.
import { afterAll, expect, it } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import { withActingUser, withUserContext } from '@/lib/workspaces/context';

afterAll(() => db.$disconnect());

const bound = async (tx: Prisma.TransactionClient) => {
  const [row] = await tx.$queryRaw<{ id: string | null }[]>`
    SELECT current_setting('app.user_id', true) AS id
  `;
  return row!.id || null;
};

it('binds the person for the question alone, then puts back who was bound', async () => {
  await db.$transaction(async (tx) => {
    expect(await withActingUser(tx, 'ada', () => bound(tx))).toBe('ada');
    expect(await bound(tx)).toBeNull();
  });
  await withUserContext('grace', async (tx) => {
    expect(await withActingUser(tx, 'ada', () => bound(tx))).toBe('ada');
    expect(await bound(tx)).toBe('grace');
    expect(await withActingUser(tx, 'grace', () => bound(tx))).toBe('grace');
  });
});

it('puts them back after a refusal, and lets a database failure through as it is', async () => {
  await withUserContext('grace', async (tx) => {
    const refused = withActingUser(tx, 'ada', async () => {
      throw new Error('refused');
    });
    await expect(refused).rejects.toThrow('refused');
    expect(await bound(tx)).toBe('grace');
  });
  const failed = db.$transaction((tx) =>
    withActingUser(tx, 'ada', () => tx.$executeRawUnsafe('SELECT 1 / 0')),
  );
  await expect(failed).rejects.toThrow(/division by zero/);
});
