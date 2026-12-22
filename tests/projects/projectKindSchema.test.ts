import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { makeWorkItemFixture } from '../fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { REPO_ROOT } from '../helpers/importGraph';

// The project KIND substrate (Story MOTIR-13098 · MOTIR-13165) against a REAL
// Postgres: `project.kind`, a `project_kind` enum defaulting to `regular`. "Every
// existing project is regular" is a property of the column's DEFAULT and of the
// migration doing NO backfill, so both are asserted against the catalog and the
// migration file itself, not inferred from an insert.

const MIGRATION_DIR = path.join(REPO_ROOT, 'prisma', 'migrations');

function migrationSql(): string {
  const dir = readdirSync(MIGRATION_DIR).find((d) => d.endsWith('_project_kind'));
  if (!dir) throw new Error('no *_project_kind migration');
  return readFileSync(path.join(MIGRATION_DIR, dir, 'migration.sql'), 'utf8');
}

/** The migration with its `--` comments removed, so a word in prose cannot satisfy or fail a check. */
function statements(): string {
  return migrationSql()
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n');
}

beforeEach(async () => {
  await truncateAuthTables(adminDb);
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('Project.kind', () => {
  it('is a required project_kind column that defaults to regular, read from the catalog', async () => {
    const rows = await adminDb.$queryRaw<
      { column_default: string | null; is_nullable: 'YES' | 'NO'; udt_name: string }[]
    >`SELECT column_default, is_nullable, udt_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'project' AND column_name = 'kind'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ is_nullable: 'NO', udt_name: 'project_kind' });
    expect(rows[0]!.column_default).toMatch(/'regular'/);
  });

  it('the enum holds exactly regular and build_directly, in that order', async () => {
    const rows = await adminDb.$queryRaw<
      { enumlabel: string }[]
    >`SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'project_kind' ORDER BY e.enumsortorder`;
    expect(rows.map((r) => r.enumlabel)).toEqual(['regular', 'build_directly']);
  });

  it('is added by one CREATE TYPE and one ADD COLUMN with the regular default, no UPDATE, DROP or rename', () => {
    const sql = statements();
    expect(sql.match(/CREATE TYPE "project_kind"/g) ?? []).toHaveLength(1);
    const adds = sql.match(/ADD COLUMN\s+"kind"[^;]*;/g) ?? [];
    expect(adds).toHaveLength(1);
    expect(adds[0]).toMatch(/"project_kind" NOT NULL DEFAULT 'regular'/);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/\bRENAME\b/i);
  });

  it('reads regular for a project written without a value', async () => {
    const fx = await makeWorkItemFixture();
    const project = await adminDb.project.findUniqueOrThrow({ where: { id: fx.projectId } });
    expect(project.kind).toBe('regular');
  });

  it('stores build_directly when written', async () => {
    const fx = await makeWorkItemFixture();
    await adminDb.project.update({ where: { id: fx.projectId }, data: { kind: 'build_directly' } });
    const project = await adminDb.project.findUniqueOrThrow({ where: { id: fx.projectId } });
    expect(project.kind).toBe('build_directly');
  });

  it('reads regular for a row that was already there when the column was added', async () => {
    await adminDb.$executeRawUnsafe('CREATE TEMP TABLE t_pre (id int PRIMARY KEY)');
    await adminDb.$executeRawUnsafe('INSERT INTO t_pre VALUES (1)');
    await adminDb.$executeRawUnsafe(
      `ALTER TABLE t_pre ADD COLUMN "kind" "project_kind" NOT NULL DEFAULT 'regular'`,
    );
    const rows = await adminDb.$queryRaw<{ kind: string }[]>`SELECT kind::text FROM t_pre`;
    expect(rows[0]!.kind).toBe('regular');
    await adminDb.$executeRawUnsafe('DROP TABLE t_pre');
  });
});
