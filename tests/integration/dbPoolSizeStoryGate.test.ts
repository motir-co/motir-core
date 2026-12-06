import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { currentWorkerAdminUrl } from '../helpers/parallelDb';

// STORY GATE — MOTIR-12616, for story MOTIR-12566's core half.
//
// MOTIR-12612 reads `DATABASE_POOL_MAX` into the pool `lib/db.ts` builds; its own
// tests read the option back. This gate drives the REAL module, the real pg pool
// and the real Postgres of this lane, and counts connections on the SERVER: with
// the setting at 20 a burst of 60 concurrent queries opens exactly 20 backends and
// queues the rest; unset it opens pg's default of 10, as before; at 5 it opens 5.
//
// Two traps in the module, handled before every fresh import:
//   - outside production it reuses a client and pool stashed on `globalThis`, so a
//     second import would hand back the first pool whatever the setting says; the
//     stash is deleted and the modules reset;
//   - it registers its pool with the stall reporter's registry, which lives on
//     `globalThis` too; the registry is cleared so `poolOccupancySum()` reads only
//     the pool under test.
// The in-flight probe fails any test that leaves a backend active, so every query
// is awaited and the pool is ended with `db.$disconnect()` in `finally`.

const SETTING = 'DATABASE_POOL_MAX';
const CONCURRENT = 60;
const SLEEP_SECONDS = 0.4;
const SAMPLE_MS = 20;

type Slots = { prisma?: unknown; prismaPool?: unknown };
const slots = globalThis as Slots;
const stashed = { prisma: slots.prisma, prismaPool: slots.prismaPool };
const previousSetting = process.env[SETTING];

let admin: Client;
let adminPid: number;

beforeAll(async () => {
  admin = new Client({ connectionString: currentWorkerAdminUrl() });
  await admin.connect();
  const { rows } = await admin.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  adminPid = rows[0]!.pid;
});

afterAll(async () => {
  await admin.end();
  slots.prisma = stashed.prisma;
  slots.prismaPool = stashed.prismaPool;
  vi.resetModules();
});

afterEach(() => {
  if (previousSetting === undefined) delete process.env[SETTING];
  else process.env[SETTING] = previousSetting;
});

/** Backends on this worker's database, the admin client's own excluded. */
async function backends(): Promise<number> {
  const { rows } = await admin.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> $1 AND backend_type = 'client backend'`,
    [adminPid],
  );
  return Number(rows[0]!.n);
}

/** `lib/db.ts` and the stall reporter evaluated fresh, with `value` as the setting. */
async function freshModule(value: string | undefined) {
  if (value === undefined) delete process.env[SETTING];
  else process.env[SETTING] = value;
  delete slots.prisma;
  delete slots.prismaPool;
  vi.resetModules();
  const stall = await import('@/lib/monitoring/transactionStall');
  stall.clearTransactionStallPools();
  const dbModule = await import('@/lib/db');
  return { ...dbModule, poolOccupancySum: stall.poolOccupancySum };
}

interface LoadReading {
  /** Highest server backend count above the baseline, over every sample. */
  peak: number;
  /** Highest pool `totalCount` over every sample. */
  poolTotalMax: number;
  /** Highest pool `waitingCount` over every sample. */
  waitingMax: number;
  /** Every query's result, in order. */
  results: string[];
}

/** Fire the burst through `db` and sample the server and the pool until it ends. */
async function burst(fresh: Awaited<ReturnType<typeof freshModule>>): Promise<LoadReading> {
  const { db, dbPool } = fresh;
  const pool = dbPool()!;
  const baseline = await backends();
  let done = false;
  const reading = { peak: 0, poolTotalMax: 0, waitingMax: 0 };
  const sampler = (async () => {
    while (!done) {
      const count = (await backends()) - baseline;
      reading.peak = Math.max(reading.peak, count);
      reading.poolTotalMax = Math.max(reading.poolTotalMax, pool.totalCount);
      reading.waitingMax = Math.max(reading.waitingMax, pool.waitingCount);
      await new Promise((resolve) => setTimeout(resolve, SAMPLE_MS));
    }
  })();
  try {
    const rows = await Promise.all(
      Array.from({ length: CONCURRENT }, () =>
        db.$queryRawUnsafe<{ slept: string }[]>(`SELECT pg_sleep(${SLEEP_SECONDS})::text AS slept`),
      ),
    );
    return { ...reading, results: rows.map((r) => r[0]!.slept) };
  } finally {
    done = true;
    await sampler;
  }
}

describe('the pool lib/db.ts builds, measured on the server', () => {
  it('at 20: 60 concurrent queries open exactly 20 backends, queue the rest, and all complete', async () => {
    const fresh = await freshModule('20');
    try {
      expect(fresh.dbPool()!.options.max).toBe(20);
      const reading = await burst(fresh);
      expect(reading.results).toHaveLength(CONCURRENT);
      expect(reading.results.every((slept) => slept === '')).toBe(true);
      expect(reading.peak).toBe(20);
      expect(reading.poolTotalMax).toBeLessThanOrEqual(20);
      expect(reading.waitingMax).toBeGreaterThan(0);
    } finally {
      await fresh.db.$disconnect();
    }
  }, 60_000);

  it('at 20: the stall reporter reads a maximum of 20 from one pool', async () => {
    const fresh = await freshModule('20');
    try {
      const occupancy = fresh.poolOccupancySum();
      expect(occupancy?.max).toBe(20);
      expect(occupancy?.count).toBe(1);
    } finally {
      await fresh.db.$disconnect();
    }
  });

  it('unset: the same load opens pg’s default of 10, and the reporter reads 10', async () => {
    const fresh = await freshModule(undefined);
    try {
      expect(fresh.poolOccupancySum()?.max).toBe(10);
      const reading = await burst(fresh);
      expect(reading.results).toHaveLength(CONCURRENT);
      expect(reading.peak).toBe(10);
    } finally {
      await fresh.db.$disconnect();
    }
  }, 60_000);

  it('at 5: the peak is exactly 5, so the cap follows the setting', async () => {
    const fresh = await freshModule('5');
    try {
      const reading = await burst(fresh);
      expect(reading.results).toHaveLength(CONCURRENT);
      expect(reading.peak).toBe(5);
    } finally {
      await fresh.db.$disconnect();
    }
  }, 60_000);

  it('a value set for one import does not leak into the next through the global stash', async () => {
    const first = await freshModule('20');
    const firstPool = first.dbPool()!;
    try {
      expect(firstPool.options.max).toBe(20);
    } finally {
      await first.db.$disconnect();
    }
    const second = await freshModule(undefined);
    try {
      expect(second.dbPool()).not.toBe(firstPool);
      expect(second.dbPool()!.options.max).toBe(10);
    } finally {
      await second.db.$disconnect();
    }
  });
});
