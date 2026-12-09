import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { db } from '@/lib/db';
import {
  bindWorkspaceContext,
  withBootstrapSlugContext,
  withProjectNarrowingSuspended,
  withSystemContext,
  withUserContext,
  withWorkspaceContext,
  withWorkspaceServiceContext,
} from '@/lib/workspaces/context';
import {
  bindOrganizationContext,
  withOrgContext,
  withOrgServiceWriteContext,
} from '@/lib/organizations/context';
import { withPlatformRead, withPlatformWrite } from '@/lib/platform/context';
import type { PlatformPrincipal } from '@/lib/platform/auth';
import { createTestWorkspace } from '../fixtures/workspaceFixtures';
import { adminDb } from '../helpers/adminDb';
import { classifyPinning, PINNING_EXAMPLES } from './proxyPinning';

// MOTIR-12708 — the statements each context helper REALLY sends, read off the
// wire, against RDS Proxy's pinning list (`./proxyPinning.ts`); and what
// `app_bind_local` keeps of `set_config(…, true)`: the name, the value, the
// transaction-local lifetime, and the bound parameter.
//
// The structural twin, `proxy-pinning-guard.test.ts`, reads the SQL written in
// the tree. This one reads what the helpers put on the connection, which is the
// only place a statement Prisma or a helper adds on its own would show.

interface Sent {
  text: string;
  /** a protocol-level NAMED prepared statement — the wire form of PREPARE */
  name?: string;
}

let sent: Sent[] = [];
let spy: ReturnType<typeof vi.spyOn> | undefined;

/** Record every statement any pg client sends (the pool's included) while `run` runs. */
async function capture(run: () => Promise<unknown>): Promise<Sent[]> {
  sent = [];
  const original = pg.Client.prototype.query;
  spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const [first] = args;
    if (typeof first === 'string') sent.push({ text: first });
    else if (first && typeof first === 'object' && 'text' in first) {
      const config = first as { text: string; name?: string };
      sent.push({ text: config.text, ...(config.name ? { name: config.name } : {}) });
    }
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof original);
  try {
    await run();
  } finally {
    spy.mockRestore();
    spy = undefined;
  }
  return sent;
}

function expectNothingPins(statements: Sent[]): void {
  // The capture really saw the transaction — a spy that recorded nothing would
  // pass every assertion below.
  expect(statements.map((s) => s.text)).toContain('BEGIN');
  expect(statements.some((s) => s.text.includes('app_bind_local('))).toBe(true);
  expect(statements.filter((s) => s.name)).toEqual([]);
  expect(statements.flatMap((s) => classifyPinning(s.text))).toEqual([]);
}

let workspaceId: string;
let organizationId: string;
let userId: string;
let workspaceSlug: string;
let principal: PlatformPrincipal;

beforeAll(async () => {
  const { workspace, owner } = await createTestWorkspace({ name: 'Pinning probe' });
  workspaceId = workspace.id;
  workspaceSlug = workspace.slug;
  organizationId = workspace.organizationId!;
  userId = owner.id;
  await adminDb.user.update({ where: { id: userId }, data: { platformRole: 'support' } });
  principal = { userId, email: owner.email, role: 'support' };
});

afterEach(() => spy?.mockRestore());

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('each context helper sends nothing that pins a session', () => {
  const helpers: Array<[string, () => Promise<unknown>]> = [
    ['workspace', () => withWorkspaceContext({ userId, workspaceId }, (tx) => tx.workItem.count())],
    [
      'workspace, project-narrowed',
      () =>
        withWorkspaceContext({ userId, workspaceId, projectId: 'p' }, (tx) => tx.workItem.count()),
    ],
    [
      'workspace service',
      () => withWorkspaceServiceContext(workspaceId, (tx) => tx.workItem.count()),
    ],
    ['user', () => withUserContext(userId, (tx) => tx.workspace.count())],
    ['system', () => withSystemContext((tx) => tx.$queryRaw`SELECT 1`)],
    ['bootstrap slug', () => withBootstrapSlugContext(workspaceSlug, (tx) => tx.workspace.count())],
    [
      'organisation',
      () => withOrgContext({ userId, organizationId }, (tx) => tx.organization.count()),
    ],
    [
      'organisation service',
      () => withOrgServiceWriteContext(organizationId, (tx) => tx.organization.count()),
    ],
    [
      'platform staff (read)',
      () =>
        withPlatformRead(principal, { action: 'console.open', targetKind: 'platform' }, (tx) =>
          tx.platformAuditLog.count(),
        ),
    ],
    [
      'platform staff (write)',
      () =>
        withPlatformWrite(principal, async (tx, record) => {
          await record({ action: 'console.open', targetKind: 'platform' });
          return tx.platformAuditLog.count();
        }),
    ],
    [
      'the in-transaction binders',
      () =>
        withSystemContext(async (tx) => {
          await bindWorkspaceContext(tx, workspaceId);
          await bindOrganizationContext(tx, organizationId);
          await withProjectNarrowingSuspended(tx, 'p', () => tx.$queryRaw`SELECT 1`);
        }),
    ],
  ];

  it.each(helpers)('%s', async (_name, run) => {
    expectNothingPins(await capture(run));
  });

  it('the capture sees a pinning statement when one is sent — the check can fail', async () => {
    const statements = await capture(() =>
      withSystemContext(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.pinning_probe', ${'x'}, true)`;
      }),
    );
    expect(statements.flatMap((s) => classifyPinning(s.text)).map((h) => h.kind)).toEqual([
      'set_config',
    ]);
  });

  it('every kind on the list is flagged by the classifier the capture uses', () => {
    for (const { kind, sql } of PINNING_EXAMPLES) {
      expect(classifyPinning(sql).map((h) => h.kind)).toContain(kind);
    }
  });
});

describe('what app_bind_local keeps of set_config(…, true)', () => {
  // ONE connection, as the application role the policies apply to
  // (`DATABASE_URL` is `motir_app` under the suite), so "the next transaction
  // on the same connection" is literally that.
  let client: pg.Client;
  const read = async (name: string) =>
    (await client.query<{ v: string | null }>('SELECT current_setting($1, true) AS v', [name]))
      .rows[0]!.v;

  beforeEach(async () => {
    client = new pg.Client({ connectionString: process.env['DATABASE_URL'] });
    await client.connect();
  });

  afterEach(async () => {
    await client.end();
  });

  it('runs as the application role, which is not a superuser', async () => {
    const { rows } = await client.query<{ super: boolean }>(
      'SELECT rolsuper AS super FROM pg_roles WHERE rolname = current_user',
    );
    expect(rows[0]!.super).toBe(false);
  });

  it('binds the name to the value for every later statement in the transaction', async () => {
    await client.query('BEGIN');
    const { rows } = await client.query<{ v: string }>(
      "SELECT app_bind_local('app.workspace_id', $1) AS v",
      ['ws-1'],
    );
    expect(rows[0]!.v).toBe('ws-1');
    expect(await read('app.workspace_id')).toBe('ws-1');
    await client.query('SELECT 1');
    expect(await read('app.workspace_id')).toBe('ws-1');
    await client.query('COMMIT');
  });

  it('is gone once the transaction COMMITS — the next one on the connection does not see it', async () => {
    await client.query('BEGIN');
    await client.query("SELECT app_bind_local('app.workspace_id', $1)", ['ws-commit']);
    await client.query('COMMIT');
    expect(await read('app.workspace_id')).not.toBe('ws-commit');
    await client.query('BEGIN');
    expect(await read('app.workspace_id')).not.toBe('ws-commit');
    await client.query('COMMIT');
  });

  it('is gone once the transaction ROLLS BACK', async () => {
    await client.query('BEGIN');
    await client.query("SELECT app_bind_local('app.workspace_id', $1)", ['ws-rollback']);
    await client.query('ROLLBACK');
    expect(await read('app.workspace_id')).not.toBe('ws-rollback');
  });

  it('binds lock_timeout, a server setting, the same way', async () => {
    const before = await read('lock_timeout');
    await client.query('BEGIN');
    await client.query("SELECT app_bind_local('lock_timeout', $1)", ['1234ms']);
    expect(await read('lock_timeout')).toBe('1234ms');
    await client.query('COMMIT');
    expect(await read('lock_timeout')).toBe(before);
  });

  it.each([
    ["a quote: o'brien"],
    ['a backslash: C:\\temp\\x'],
    ["SQL text: x'); CREATE TABLE pinning_canary (id int); --"],
    ['a dollar quote: $$ SELECT 1 $$'],
  ])('stores %s exactly, and runs nothing', async (value) => {
    await client.query('BEGIN');
    await client.query("SELECT app_bind_local('app.workspace_id', $1)", [value]);
    expect(await read('app.workspace_id')).toBe(value);
    await client.query('COMMIT');
    const { rows } = await client.query<{ t: string | null }>(
      "SELECT to_regclass('pinning_canary')::text AS t",
    );
    expect(rows[0]!.t).toBeNull();
  });

  it('through the helpers: each setting is in force in the body and gone after it', async () => {
    const seen = await withWorkspaceContext(
      { userId, workspaceId, projectId: 'proj' },
      (tx) =>
        tx.$queryRaw<Array<{ u: string; w: string; p: string }>>`
        SELECT current_setting('app.user_id', true) AS u,
               current_setting('app.workspace_id', true) AS w,
               current_setting('app.project_id', true) AS p`,
    );
    expect(seen[0]).toEqual({ u: userId, w: workspaceId, p: 'proj' });
    // The next transaction on the pool binds only `app.user_id`: the workspace
    // and project bound above are not carried into it.
    const after = await withUserContext(
      userId,
      (tx) => tx.$queryRaw<Array<{ w: string | null; p: string | null }>>`
        SELECT current_setting('app.workspace_id', true) AS w,
               current_setting('app.project_id', true) AS p`,
    );
    expect(after[0]!.w || null).toBeNull();
    expect(after[0]!.p || null).toBeNull();
  });
});

describe('lifting the project setting inside a transaction', () => {
  const project = (tx: { $queryRaw: typeof db.$queryRaw }) =>
    tx.$queryRaw<Array<{ p: string }>>`SELECT current_setting('app.project_id', true) AS p`.then(
      (r) => r[0]!.p,
    );

  it('lifts it for the work in between and restores it after', async () => {
    const seen = await withWorkspaceContext(
      { userId, workspaceId, projectId: 'proj' },
      async (tx) => {
        const inside = await withProjectNarrowingSuspended(tx, 'proj', () => project(tx));
        return { inside, after: await project(tx) };
      },
    );
    expect(seen).toEqual({ inside: '', after: 'proj' });
  });

  it('restores it when the work in between throws an application error', async () => {
    const after = await withWorkspaceContext(
      { userId, workspaceId, projectId: 'proj' },
      async (tx) => {
        await expect(
          withProjectNarrowingSuspended(tx, 'proj', async () => {
            throw new Error('the work failed');
          }),
        ).rejects.toThrow('the work failed');
        return project(tx);
      },
    );
    expect(after).toBe('proj');
  });

  it('surfaces the ORIGINAL error when the work aborts the transaction', async () => {
    await expect(
      withWorkspaceContext({ userId, workspaceId, projectId: 'proj' }, (tx) =>
        withProjectNarrowingSuspended(tx, 'proj', () => tx.$queryRaw`SELECT 1 / 0`),
      ),
    ).rejects.toThrow(/division by zero/);
  });
});
