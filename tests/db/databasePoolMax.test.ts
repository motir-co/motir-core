import { afterEach, describe, expect, it, vi } from 'vitest';
import { readDatabasePoolMax } from '@/lib/dbPoolMax';

// MOTIR-12612 — the pool `lib/db.ts` builds takes its maximum from
// DATABASE_POOL_MAX: unset or empty keeps pg's default, a whole number from 1 to
// 100 is passed as `max`, and anything else stops the module at start.

describe('readDatabasePoolMax', () => {
  it.each([
    ['unset', {}],
    ['empty', { DATABASE_POOL_MAX: '' }],
    ['whitespace-only', { DATABASE_POOL_MAX: '  \t ' }],
  ])('%s reads as not configured', (_label, env) => {
    expect(readDatabasePoolMax(env)).toBeUndefined();
  });

  it.each([
    ['1', 1],
    ['20', 20],
    ['100', 100],
    [' 23 ', 23],
  ])('%j reads as %i', (value, expected) => {
    expect(readDatabasePoolMax({ DATABASE_POOL_MAX: value })).toBe(expected);
  });

  it.each(['0', '101', '-5', '2.5', 'abc', '1e1', '20 connections', '+20', '0x14'])(
    'refuses %j, naming the setting, the value and the range',
    (value) => {
      expect(() => readDatabasePoolMax({ DATABASE_POOL_MAX: value })).toThrow(
        new RegExp(
          `DATABASE_POOL_MAX.*1 to 100.*${JSON.stringify(value).replace(/[.+]/g, '\\$&')}`,
        ),
      );
    },
  );
});

describe('the pool lib/db.ts builds', () => {
  type Slots = { prisma?: unknown; prismaPool?: unknown };
  const slots = globalThis as Slots;
  const saved = { prisma: slots.prisma, prismaPool: slots.prismaPool };

  /** Import `@/lib/db` afresh, with no dev-singleton client to hand back. */
  async function freshDb(value: string | undefined) {
    delete slots.prisma;
    delete slots.prismaPool;
    vi.resetModules();
    if (value === undefined) vi.stubEnv('DATABASE_POOL_MAX', undefined as unknown as string);
    else vi.stubEnv('DATABASE_POOL_MAX', value);
    return import('@/lib/db');
  }

  afterEach(async () => {
    const fresh = slots.prisma as { $disconnect?: () => Promise<void> } | undefined;
    if (fresh && fresh !== saved.prisma) await fresh.$disconnect?.();
    slots.prisma = saved.prisma;
    slots.prismaPool = saved.prismaPool;
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('holds at most the configured 20', async () => {
    const { dbPool } = await freshDb('20');
    expect(dbPool()!.options.max).toBe(20);
  });

  it('keeps pg’s default of 10 when the setting is unset', async () => {
    const { dbPool } = await freshDb(undefined);
    expect(dbPool()!.options.max).toBe(10);
  });

  it('refuses to start on a value outside the range, before any connection', async () => {
    await expect(freshDb('0')).rejects.toThrow(
      /DATABASE_POOL_MAX must be a whole number from 1 to 100; got "0"/,
    );
    expect(slots.prisma).toBeUndefined();
  });

  it('reuses a client already planted on the global object without reading the setting', async () => {
    const planted = {};
    slots.prisma = planted;
    delete slots.prismaPool;
    vi.resetModules();
    vi.stubEnv('DATABASE_POOL_MAX', 'abc');
    const { db, dbPool } = await import('@/lib/db');
    expect(db).toBe(planted);
    expect(dbPool()).toBeNull();
  });
});
