import type { Prisma } from '@/generated/prisma/client';

/**
 * Run `fn` under a savepoint of the caller's transaction (MOTIR-13488). A statement that
 * fails inside a Postgres transaction aborts ALL of it, so a caller cannot catch the error
 * and carry on; rolled back to a savepoint, only `fn`'s writes are lost and the
 * transaction stays usable. The error is rethrown for the caller to decide on.
 *
 * `name` is a literal the caller writes, never input: an identifier takes no parameter.
 */
export async function withSavepoint<T>(
  tx: Prisma.TransactionClient,
  name: Lowercase<string>,
  fn: () => Promise<T>,
): Promise<T> {
  if (!/^[a-z_]+$/.test(name)) throw new Error('A savepoint is named in lower-case letters.');
  await tx.$executeRawUnsafe(`SAVEPOINT ${name}`);
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${name}`);
    throw error;
  }
  await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${name}`);
  return result;
}
