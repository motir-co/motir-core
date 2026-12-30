import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '@/lib/db';
import { PROJECT_PHASE_VALUES } from '@/lib/dto/projects';
import { projectsService } from '@/lib/services/projectsService';
import { presentProject } from '@/lib/api/v1/projects/schema';
import { presentMcpProjectRow } from '@/lib/mcp/payloads/planning';
import { makeWorkItemFixture } from '../fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { REPO_ROOT } from '../helpers/importGraph';

// The project PHASE substrate (Story MOTIR-7137 · MOTIR-13807) against a REAL Postgres:
// `project.phase`, a `project_phase` enum defaulting to `developing`. "Every existing
// project is developing" is a property of the column's DEFAULT and of the migration doing
// NO backfill, so both are asserted against the catalog and the migration file itself.

const MIGRATION_DIR = path.join(REPO_ROOT, 'prisma', 'migrations');

function migrationSql(): string {
  const dir = readdirSync(MIGRATION_DIR).find((d) => d.endsWith('_project_phase'));
  if (!dir) throw new Error('no *_project_phase migration');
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

describe('Project.phase', () => {
  it('is a required project_phase column that defaults to developing, read from the catalog', async () => {
    const rows = await adminDb.$queryRaw<
      { column_default: string | null; is_nullable: 'YES' | 'NO'; udt_name: string }[]
    >`SELECT column_default, is_nullable, udt_name FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = 'project' AND column_name = 'phase'`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ is_nullable: 'NO', udt_name: 'project_phase' });
    expect(rows[0]!.column_default).toMatch(/'developing'/);
  });

  it('the enum holds exactly developing and live, in that order', async () => {
    const rows = await adminDb.$queryRaw<
      { enumlabel: string }[]
    >`SELECT e.enumlabel FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = 'project_phase' ORDER BY e.enumsortorder`;
    expect(rows.map((r) => r.enumlabel)).toEqual(['developing', 'live']);
  });

  it('is added by one CREATE TYPE and one ADD COLUMN with the developing default, no UPDATE, DROP or rename', () => {
    const sql = statements();
    expect(sql.match(/CREATE TYPE "project_phase"/g) ?? []).toHaveLength(1);
    const adds = sql.match(/ADD COLUMN\s+"phase"[^;]*;/g) ?? [];
    expect(adds).toHaveLength(1);
    expect(adds[0]).toMatch(/"project_phase" NOT NULL DEFAULT 'developing'/);
    expect(sql).not.toMatch(/^\s*UPDATE\s/im);
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/\bRENAME\b/i);
  });

  it('reads developing for a project written without a value', async () => {
    const fx = await makeWorkItemFixture();
    const project = await adminDb.project.findUniqueOrThrow({ where: { id: fx.projectId } });
    expect(project.phase).toBe('developing');
  });

  it('stores live when written', async () => {
    const fx = await makeWorkItemFixture();
    await adminDb.project.update({ where: { id: fx.projectId }, data: { phase: 'live' } });
    const project = await adminDb.project.findUniqueOrThrow({ where: { id: fx.projectId } });
    expect(project.phase).toBe('live');
  });

  it('reads developing for a row that was already there when the column was added', async () => {
    await adminDb.$executeRawUnsafe('CREATE TEMP TABLE t_pre (id int PRIMARY KEY)');
    await adminDb.$executeRawUnsafe('INSERT INTO t_pre VALUES (1)');
    await adminDb.$executeRawUnsafe(
      `ALTER TABLE t_pre ADD COLUMN "phase" "project_phase" NOT NULL DEFAULT 'developing'`,
    );
    const rows = await adminDb.$queryRaw<{ phase: string }[]>`SELECT phase::text FROM t_pre`;
    expect(rows[0]!.phase).toBe('developing');
    await adminDb.$executeRawUnsafe('DROP TABLE t_pre');
  });
});

describe('the phase on the project reads', () => {
  it('the vocabulary is the enum the column holds', () => {
    expect(PROJECT_PHASE_VALUES).toEqual(['developing', 'live']);
  });

  it('a project created through the service reads developing', async () => {
    const fx = await makeWorkItemFixture();
    const project = await projectsService.createProject({
      workspaceId: fx.workspaceId,
      actorUserId: fx.ownerId,
      name: 'Second',
      identifier: 'SECO',
    });
    expect(project.phase).toBe('developing');
  });

  it('the details read and the active-project read return the stored phase', async () => {
    const fx = await makeWorkItemFixture();
    await adminDb.project.update({ where: { id: fx.projectId }, data: { phase: 'live' } });
    const details = await projectsService.getDetails(fx.project.identifier, fx.ctx);
    expect(details.phase).toBe('live');
    const active = await projectsService.getActiveProject(fx.ownerId, fx.workspaceId);
    expect(active?.phase).toBe('live');
  });

  it('the public v1 project and the MCP project row do not carry it', async () => {
    const fx = await makeWorkItemFixture();
    const details = await projectsService.getDetails(fx.project.identifier, fx.ctx);
    expect(details).toHaveProperty('phase');
    expect(presentProject(details)).not.toHaveProperty('phase');
    expect(presentMcpProjectRow(details)).not.toHaveProperty('phase');
  });
});
