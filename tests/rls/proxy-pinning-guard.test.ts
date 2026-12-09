import { describe, expect, it } from 'vitest';
import {
  classifyPinning,
  NON_PINNING_EXAMPLES,
  PINNING_EXAMPLES,
  PROXY_STATEMENT_LIMIT_BYTES,
  type PinningKind,
} from './proxyPinning';
import { pinningScanFiles, scanSourceForPinning, scanTreeForPinning } from './proxyPinningScan';

// MOTIR-12708 — no ordinary code sends a statement that pins an RDS Proxy
// session.
//
// The proxy hands a database connection back to its pool between transactions,
// which is the whole reason to put it in front of Postgres. A statement on AWS's
// pinning list (`./proxyPinning.ts` names each one) ties the client to its
// database connection until the client disconnects, so one pinning statement on
// a hot path quietly turns the pool back into one connection per client. Nothing
// fails when that happens; the connection count just climbs. This guard is
// where it fails instead.
//
// It reads the SQL written in the code the web app, the job worker and the
// terminal relay run (`./proxyPinningScan.ts`). Its runtime twin,
// `proxy-pinning-runtime.test.ts`, classifies the statements each context
// helper really sends.

/**
 * The only sites allowed to pin, each with its reason. A site here must still
 * exist: an entry nothing matches fails below, so the list cannot outlive the
 * code it excuses.
 */
const ALLOWED: ReadonlyArray<{ file: string; kind: PinningKind; why: string }> = [
  {
    file: 'lib/jobs/engine/notify.ts',
    kind: 'listen',
    why:
      'the job wake listener holds ONE dedicated connection open for LISTEN, ' +
      'opened on DATABASE_URL_UNPOOLED — the direct address, which no proxy sits in front of',
  },
  {
    file: 'lib/live/liveSignalHub.ts',
    kind: 'listen',
    why:
      'the live-update hub holds ONE dedicated connection open for LISTEN, ' +
      'opened on DATABASE_URL_UNPOOLED like the job listener',
  },
];

const isAllowed = (file: string, kind: PinningKind) =>
  ALLOWED.some((a) => a.file === file && a.kind === kind);

describe('the classifier, on AWS’s pinning list', () => {
  it.each(PINNING_EXAMPLES)('flags $kind: $sql', ({ kind, sql }) => {
    expect(classifyPinning(sql).map((h) => h.kind)).toContain(kind);
  });

  it.each(NON_PINNING_EXAMPLES)('accepts %s', (sql) => {
    expect(classifyPinning(sql)).toEqual([]);
  });

  it('covers every kind on the list that can be written in SQL', () => {
    const kinds = new Set(PINNING_EXAMPLES.map((e) => e.kind));
    expect([...kinds].sort()).toEqual(
      [
        'cursor',
        'discard',
        'listen',
        'load',
        'prepared_statement',
        'sequence_function',
        'session_advisory_lock',
        'set',
        'set_config',
        'temporary_object',
      ].sort(),
    );
  });

  it('flags a statement over the 16 KB text limit, and not one at it', () => {
    const at = `SELECT '${'x'.repeat(PROXY_STATEMENT_LIMIT_BYTES - 9)}'`;
    expect(Buffer.byteLength(at)).toBe(PROXY_STATEMENT_LIMIT_BYTES);
    expect(classifyPinning(at)).toEqual([]);
    expect(classifyPinning(`${at} `).map((h) => h.kind)).toEqual(['oversize']);
  });

  it('reads each statement of a multi-statement text on its own', () => {
    expect(classifyPinning('BEGIN; SET LOCAL a = 1; LISTEN x; COMMIT').map((h) => h.kind)).toEqual([
      'listen',
    ]);
  });

  it('ignores block comments and dollar-quoted bodies', () => {
    expect(classifyPinning('/* LISTEN x */ SELECT 1')).toEqual([]);
    expect(classifyPinning("SELECT $body$ SELECT set_config('a', 'b', false) $body$")).toEqual([]);
  });
});

describe('the scanner, on code that adds a pinning statement', () => {
  // Each example written the ways this tree writes SQL: as a Prisma tagged
  // template, as an `…Unsafe` string, on a pg client, and kept in a constant.
  const shapes: Array<[string, (sql: string) => string]> = [
    ['a $queryRaw template', (sql) => `await tx.$queryRaw\`${sql.replace(/\$1/g, '${id}')}\`;`],
    ['an $executeRawUnsafe string', (sql) => `await tx.$executeRawUnsafe(${JSON.stringify(sql)});`],
    ['a pg client query', (sql) => `await client.query(${JSON.stringify(sql)});`],
    [
      'a constant passed by name',
      (sql) => `const STMT = ${JSON.stringify(sql)};\nawait tx.$executeRawUnsafe(STMT);`,
    ],
  ];

  for (const [shape, write] of shapes) {
    it.each(PINNING_EXAMPLES)(`catches $kind in ${shape}: $sql`, ({ kind, sql }) => {
      const source = `export async function f(tx: any, client: any, id: string) {\n${write(sql)}\n}\n`;
      expect(
        scanSourceForPinning('lib/services/synthetic.ts', source).map((s) => s.kind),
      ).toContain(kind);
    });
  }

  it('reads a call-shaped kind in any string, wherever the SQL is assembled', () => {
    const source =
      "const parts = ['SELECT', \"nextval('x')\"];\nexport const q = parts.join(' ');\n";
    expect(scanSourceForPinning('lib/x.ts', source).map((s) => s.kind)).toEqual([
      'sequence_function',
    ]);
  });

  it('accepts what AWS exempts, and ignores comments and prose', () => {
    const source = [
      '// We do not call set_config(…) directly; see the doc.',
      'export async function f(tx: any, ws: string) {',
      "  await tx.$executeRaw`SELECT app_bind_local('app.workspace_id', ${ws})`;",
      '  await tx.$executeRawUnsafe(`SET LOCAL hnsw.ef_search = ${100}`);',
      '  await tx.$executeRaw`SELECT pg_advisory_xact_lock(42)`;',
      '  await tx.$executeRaw`UPDATE "t" SET "a" = ${ws}`;',
      "  return 'Set up your workspace';",
      '}',
    ].join('\n');
    expect(scanSourceForPinning('lib/x.ts', source)).toEqual([]);
  });

  it('reports the line of the site', () => {
    const source =
      "export const a = 1;\n\nexport const b = (tx: any) => tx.$executeRawUnsafe('DISCARD ALL');\n";
    expect(scanSourceForPinning('lib/x.ts', source)).toEqual([
      { file: 'lib/x.ts', line: 3, kind: 'discard', statement: 'DISCARD ALL' },
    ]);
  });
});

describe('the tree', () => {
  it('reads the web, worker and relay code', () => {
    const files = pinningScanFiles();
    expect(files).toContain('lib/workspaces/context.ts');
    expect(files).toContain('scripts/worker.ts');
    expect(files).toContain('scripts/relay.ts');
    expect(files.some((f) => f.startsWith('app/'))).toBe(true);
    expect(files.some((f) => /\.test\.tsx?$/.test(f))).toBe(false);
  });

  it('sends no pinning statement outside the two listening connections', () => {
    const offenders = scanTreeForPinning()
      .filter((s) => !isAllowed(s.file, s.kind))
      .map((s) => `${s.file}:${s.line} ${s.kind} — ${s.statement}`);
    expect(offenders).toEqual([]);
  });

  it('still has every allowed site — an exception that excuses nothing is removed', () => {
    const sites = scanTreeForPinning();
    for (const a of ALLOWED) {
      expect(
        sites.some((s) => s.file === a.file && s.kind === a.kind),
        `${a.file} no longer sends ${a.kind}`,
      ).toBe(true);
    }
  });

  it('binds every transaction-local setting through app_bind_local', () => {
    // The 25 binds MOTIR-12708 moved: none calls set_config directly any more.
    expect(scanTreeForPinning().filter((s) => s.kind === 'set_config')).toEqual([]);
  });
});
