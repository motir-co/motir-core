import { Client } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { adminDb } from './adminDb';
import { lockWaiters } from './lockWaiters';
import { adminConnectionString, currentWorkerAdminUrl } from './parallelDb';

// MOTIR-13608: a poll for a lock waiter must not count one that belongs to another
// database on the same server — another Vitest worker's, on a busy CI runner.

const KEY = 13_608;

afterAll(async () => {
  await adminDb.$disconnect();
});

/** Run `during` while one session of the database at `url` waits on another's advisory lock. */
async function withAdvisoryWaiter(url: string, during: () => Promise<void>): Promise<void> {
  const holder = new Client({ connectionString: url });
  const waiter = new Client({ connectionString: url });
  await Promise.all([holder.connect(), waiter.connect()]);
  try {
    await holder.query('SELECT pg_advisory_lock($1)', [KEY]);
    const { rows } = await waiter.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const waited = waiter.query('SELECT pg_advisory_lock($1)', [KEY]);
    try {
      await expect
        .poll(async () => {
          const r = await holder.query<{ waiting: boolean }>(
            `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = $1 AND NOT granted) AS waiting`,
            [rows[0]!.pid],
          );
          return r.rows[0]!.waiting;
        })
        .toBe(true);
      await during();
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1)', [KEY]);
      await waited;
    }
  } finally {
    await Promise.all([holder.end(), waiter.end()]);
  }
}

describe('lockWaiters', () => {
  it("counts a waiter in this worker's database, as an advisory one", async () => {
    await withAdvisoryWaiter(currentWorkerAdminUrl(), async () => {
      await expect.poll(() => lockWaiters('advisory')).toBe(1);
      expect(await lockWaiters()).toBe(1);
    });
    expect(await lockWaiters()).toBe(0);
  });

  it('does not count a waiter in another database on the same server', async () => {
    await withAdvisoryWaiter(adminConnectionString(), async () => {
      expect(await lockWaiters('advisory')).toBe(0);
      expect(await lockWaiters()).toBe(0);
    });
  });
});
