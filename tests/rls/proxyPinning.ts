// What makes Amazon RDS Proxy PIN a PostgreSQL session, as a classifier over
// statement text (MOTIR-12708).
//
// RDS Proxy multiplexes many client connections over few database connections
// by handing a database connection back to the pool between transactions. It
// stops doing that — it PINS the client to one database connection until the
// client disconnects — when a statement changes session state the proxy cannot
// carry across. AWS publishes the list ("Avoiding pinning an RDS Proxy", the
// PostgreSQL section, plus the statement-size rule that applies to every
// engine). Each kind below is one entry on that list that can be written in
// SQL, with the exemptions AWS names:
//
//   * a SET command — EXCEPT `SET LOCAL` inside an explicit transaction, which
//     the proxy does not pin on. `RESET` (setting a parameter back) is the same
//     entry. The exemption does NOT reach `set_config(name, value, true)`,
//     which AWS names as pinning even with `is_local = true`;
//   * PREPARE, DISCARD, DEALLOCATE or EXECUTE;
//   * creating a temporary sequence, table or view;
//   * declaring a cursor;
//   * LISTEN;
//   * loading a library module (LOAD);
//   * the sequence functions `nextval` and `setval`;
//   * the session-level advisory lock functions — `pg_advisory_lock`,
//     `pg_try_advisory_lock` (and their `_shared` and unlock forms). The
//     TRANSACTION-level ones (`pg_advisory_xact_lock`,
//     `pg_try_advisory_xact_lock` and their `_shared` forms) do not pin;
//   * any statement whose text is longer than 16 KB.
//
// Calling a stored function does not pin: the proxy does not look inside it.
// That is why the transaction-local binding is `app_bind_local(name, value)` —
// `set_config(name, value, true)` behind a function (see
// `docs/decisions/bound-read-transaction-shape.md` § *Binding without pinning*).
//
// This module is PURE: no file system, no database, nothing from `lib/`. The
// runtime test classifies the statements the context helpers really send; the
// structural guard classifies the SQL written in the tree.

/** One kind on AWS's list. */
export type PinningKind =
  | 'set'
  | 'set_config'
  | 'prepared_statement'
  | 'discard'
  | 'temporary_object'
  | 'cursor'
  | 'listen'
  | 'load'
  | 'sequence_function'
  | 'session_advisory_lock'
  | 'oversize';

/** AWS's statement-size limit: a statement longer than this pins the session. */
export const PROXY_STATEMENT_LIMIT_BYTES = 16 * 1024;

export interface PinningHit {
  kind: PinningKind;
  /** The statement (comments and string contents removed) the hit was read off. */
  statement: string;
}

/**
 * The text with its comments removed and every quoted string, quoted identifier
 * and dollar-quoted body emptied, so a keyword inside a value (`'SET x'`) is not
 * read as a statement, and a `;` inside one does not split. The quotes stay, so
 * `set_config('app.x', …)` still reads as a call.
 */
export function stripSqlNoise(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += ' ';
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === c && sql[j + 1] === c) j += 2;
        else if (sql[j] === c) break;
        else j += 1;
      }
      out += c + c;
      i = j + 1;
      continue;
    }
    if (c === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const end = sql.indexOf(tag[0], i + tag[0].length);
        out += "''";
        i = end === -1 ? sql.length : end + tag[0].length;
        continue;
      }
    }
    out += c;
    i += 1;
  }
  return out;
}

const STATEMENT_RULES: ReadonlyArray<[PinningKind, RegExp]> = [
  // A SET (or RESET) at the start of a statement, unless it is SET LOCAL. Read
  // only at the START, so `UPDATE … SET "a" = 1` is not a SET command.
  ['set', /^(?:SET(?!\s+LOCAL\b)|RESET)\b/i],
  ['prepared_statement', /^(?:PREPARE|EXECUTE|DEALLOCATE)\b/i],
  ['discard', /^DISCARD\b/i],
  [
    'temporary_object',
    /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?TEMP(?:ORARY)?\s+(?:RECURSIVE\s+)?(?:TABLE|SEQUENCE|VIEW)\b|\bINTO\s+TEMP(?:ORARY)?\b/i,
  ],
  ['cursor', /^DECLARE\b[\s\S]*\bCURSOR\b/i],
  ['listen', /^LISTEN\b/i],
  ['load', /^LOAD\b/i],
];

const CALL_RULES: ReadonlyArray<[PinningKind, RegExp]> = [
  ['set_config', /\bset_config\s*\(/i],
  ['sequence_function', /\b(?:nextval|setval)\s*\(/i],
  ['session_advisory_lock', /\bpg_(?:try_)?advisory_(?:lock|unlock)(?:_shared|_all)?\s*\(/i],
];

/**
 * Every pinning hit in `sql`, which may hold several statements. Empty when
 * the text pins nothing.
 */
export function classifyPinning(sql: string): PinningHit[] {
  const hits: PinningHit[] = [];
  if (Buffer.byteLength(sql, 'utf8') > PROXY_STATEMENT_LIMIT_BYTES) {
    hits.push({ kind: 'oversize', statement: `${sql.slice(0, 80)}…` });
  }
  for (const raw of stripSqlNoise(sql).split(';')) {
    const statement = raw.trim();
    if (statement === '') continue;
    for (const [kind, rule] of STATEMENT_RULES) {
      if (rule.test(statement)) hits.push({ kind, statement });
    }
    for (const [kind, rule] of CALL_RULES) {
      if (rule.test(statement)) hits.push({ kind, statement });
    }
  }
  return hits;
}

/**
 * The call-shaped kinds only — the ones that cannot be English prose. The
 * structural guard reads these off EVERY string in the tree, so SQL kept in a
 * constant and passed by name is still seen.
 */
export function classifyPinningCalls(text: string): PinningHit[] {
  const statement = stripSqlNoise(text);
  return CALL_RULES.filter(([, rule]) => rule.test(statement)).map(([kind]) => ({
    kind,
    statement: statement.trim(),
  }));
}

/**
 * One example of each kind on AWS's list that can be written in SQL, and the
 * forms AWS exempts. Shared by the runtime test and the structural guard, so
 * both prove their check on the same list.
 */
export const PINNING_EXAMPLES: ReadonlyArray<{ kind: PinningKind; sql: string }> = [
  { kind: 'set', sql: "SET statement_timeout = '5s'" },
  { kind: 'set', sql: 'SET SESSION search_path = public' },
  { kind: 'set', sql: 'RESET statement_timeout' },
  { kind: 'set_config', sql: "SELECT set_config('app.workspace_id', $1, true)" },
  { kind: 'set_config', sql: "SELECT set_config('app.workspace_id', $1, false)" },
  { kind: 'prepared_statement', sql: 'PREPARE probe (text) AS SELECT $1' },
  { kind: 'prepared_statement', sql: "EXECUTE probe('x')" },
  { kind: 'prepared_statement', sql: 'DEALLOCATE probe' },
  { kind: 'discard', sql: 'DISCARD ALL' },
  { kind: 'temporary_object', sql: 'CREATE TEMP TABLE probe (id int)' },
  { kind: 'temporary_object', sql: 'CREATE TEMPORARY SEQUENCE probe_seq' },
  { kind: 'temporary_object', sql: 'CREATE OR REPLACE TEMP VIEW probe_v AS SELECT 1' },
  { kind: 'temporary_object', sql: 'SELECT 1 AS id INTO TEMP probe_copy' },
  { kind: 'cursor', sql: 'DECLARE probe_cursor CURSOR FOR SELECT 1' },
  { kind: 'listen', sql: 'LISTEN probe_channel' },
  { kind: 'load', sql: "LOAD 'auto_explain'" },
  { kind: 'sequence_function', sql: "SELECT nextval('probe_seq')" },
  { kind: 'sequence_function', sql: "SELECT setval('probe_seq', 42)" },
  { kind: 'session_advisory_lock', sql: 'SELECT pg_advisory_lock(42)' },
  { kind: 'session_advisory_lock', sql: 'SELECT pg_try_advisory_lock(42)' },
  { kind: 'session_advisory_lock', sql: 'SELECT pg_advisory_unlock(42)' },
];

/** What AWS exempts, and what this repository sends that is not on the list. */
export const NON_PINNING_EXAMPLES: readonly string[] = [
  "SELECT app_bind_local('app.workspace_id', $1)",
  'SET LOCAL hnsw.ef_search = 100',
  'SET LOCAL lock_timeout = 5000',
  'SELECT pg_advisory_xact_lock(42)',
  'SELECT pg_advisory_xact_lock_shared(42)',
  'SELECT pg_try_advisory_xact_lock(42)',
  'SELECT pg_try_advisory_xact_lock_shared(42)',
  'UPDATE "work_item" SET "title" = $1 WHERE "id" = $2',
  'INSERT INTO "work_item" ("id") VALUES ($1) ON CONFLICT ("id") DO UPDATE SET "id" = EXCLUDED."id"',
  "SELECT 'SET statement_timeout = 0; LISTEN x' AS quoted_text",
  "SELECT 1 -- set_config('app.x', '1', false)",
  'NOTIFY job_queue',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
];
