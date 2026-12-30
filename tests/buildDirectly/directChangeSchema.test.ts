import { afterAll, describe, expect, it } from 'vitest';
import {
  DirectChangeOutcome,
  DirectChangeRefusalCode,
  DirectChangeTurnKind,
  DirectChangeTurnRole,
  GenerationJobMode,
  PlanChangeTurnRole,
} from '@/generated/prisma/client';
import { GENERATION_STAGES } from '@/lib/hosting/generationStageEvents';
import { adminDb } from '../helpers/adminDb';

// The change tables (MOTIR-13574), pinned through the catalog of the real Postgres: the
// enum labels, the job's mode column, the three tenant tables' security, their unique
// indexes and their foreign keys' delete rules. It writes no row: refusing across
// workspaces and the unique constraints' behaviour belong to the story's integration gate.

const TABLES = ['direct_change', 'direct_change_thread', 'direct_change_turn'] as const;
const WORKSPACE_PREDICATE = "(workspace_id = current_setting('app.workspace_id'::text, true))";

afterAll(async () => {
  await adminDb.$disconnect();
});

async function enumLabels(typeName: string): Promise<string[]> {
  const rows = await adminDb.$queryRaw<{ enumlabel: string }[]>`
    SELECT e.enumlabel
      FROM pg_enum e
      JOIN pg_type t ON t.oid = e.enumtypid
     WHERE t.typname = ${typeName}
     ORDER BY e.enumsortorder
  `;
  return rows.map((row) => row.enumlabel);
}

async function columns(table: string) {
  return adminDb.$queryRaw<
    { column_name: string; udt_name: string; is_nullable: string; column_default: string | null }[]
  >`
    SELECT column_name, udt_name, is_nullable, column_default
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ${table}
     ORDER BY ordinal_position
  `;
}

async function indexes(table: string): Promise<Record<string, string>> {
  const rows = await adminDb.$queryRaw<{ indexname: string; indexdef: string }[]>`
    SELECT indexname, indexdef FROM pg_indexes
     WHERE schemaname = 'public' AND tablename = ${table}
  `;
  return Object.fromEntries(rows.map((row) => [row.indexname, row.indexdef]));
}

/** Each foreign key of `table` as `column -> referenced table (delete rule)`. */
async function foreignKeys(table: string): Promise<string[]> {
  const rows = await adminDb.$queryRaw<{ fk: string }[]>`
    SELECT a.attname::text || ' -> ' || f.relname::text || ' (' || c.confdeltype::text || ')' AS fk
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_class f ON f.oid = c.confrelid
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f' AND t.relname = ${table}
     ORDER BY a.attname
  `;
  return rows.map((row) => row.fk);
}

describe('the stage enum', () => {
  it('keeps the five first-build values first and appends exactly the three change values', async () => {
    expect(await enumLabels('generation_stage')).toEqual([
      ...GENERATION_STAGES,
      'change_entities_schema',
      'change_screens',
      'change_domain_logic',
    ]);
  });

  it('holds no change stage in any stored event', async () => {
    const rows = await adminDb.$queryRaw<{ count: bigint }[]>`
      SELECT count(*) AS count FROM generation_stage_event WHERE stage::text LIKE 'change\_%'
    `;
    expect(Number(rows[0]!.count)).toBe(0);
  });
});

describe('the job mode', () => {
  it('is a two-value type, non-null on the job table and defaulting to a first build', async () => {
    expect(await enumLabels('generation_job_mode')).toEqual(['first_build', 'change']);
    expect(Object.values(GenerationJobMode)).toEqual(['first_build', 'change']);
    const mode = (await columns('generation_job')).find((c) => c.column_name === 'mode');
    expect(mode).toEqual({
      column_name: 'mode',
      udt_name: 'generation_job_mode',
      is_nullable: 'NO',
      column_default: "'first_build'::generation_job_mode",
    });
  });

  it('is not indexed on the job table', async () => {
    expect(Object.keys(await indexes('generation_job')).sort()).toEqual([
      'generation_job_pkey',
      'generation_job_project_repository_id_idx',
      'generation_job_stop_requested_by_user_id_idx',
      'generation_job_workspace_id_idx',
    ]);
  });
});

describe('the closed vocabularies', () => {
  it('holds five settled outcomes and four refusal codes', async () => {
    expect(await enumLabels('direct_change_outcome')).toEqual([
      'live',
      'failed',
      'refused',
      'stopped_for_no_credit',
      'stopped',
    ]);
    expect(Object.values(DirectChangeOutcome)).toEqual(await enumLabels('direct_change_outcome'));
    expect(await enumLabels('direct_change_refusal_code')).toEqual([
      'no_credit',
      'budget_exhausted',
      'change_scope_refusal',
      'change_already_running',
    ]);
    expect(Object.values(DirectChangeRefusalCode)).toEqual(
      await enumLabels('direct_change_refusal_code'),
    );
  });

  it("holds two turn roles, both of them the planning chat's own words, and four turn kinds", async () => {
    expect(await enumLabels('direct_change_turn_role')).toEqual(['user', 'assistant']);
    expect(Object.values(DirectChangeTurnRole)).toEqual(['user', 'assistant']);
    for (const role of Object.values(DirectChangeTurnRole)) {
      expect(Object.values(PlanChangeTurnRole)).toContain(role);
    }
    expect(await enumLabels('direct_change_turn_kind')).toEqual([
      'message',
      'clarifying_question',
      'change_summary',
      'change_scope_refusal',
    ]);
    expect(Object.values(DirectChangeTurnKind)).toEqual(
      await enumLabels('direct_change_turn_kind'),
    );
  });
});

describe('the tenancy shape', () => {
  it.each(TABLES)('%s has row-level security enabled and forced', async (table) => {
    const rows = await adminDb.$queryRaw<{ enabled: boolean; forced: boolean }[]>`
      SELECT relrowsecurity AS enabled, relforcerowsecurity AS forced
        FROM pg_class WHERE relname = ${table} AND relnamespace = 'public'::regnamespace
    `;
    expect(rows).toEqual([{ enabled: true, forced: true }]);
  });

  it.each(TABLES)('%s has exactly one permissive FOR ALL workspace policy', async (table) => {
    const rows = await adminDb.$queryRaw<
      { policyname: string; permissive: string; cmd: string; qual: string; with_check: string }[]
    >`
      SELECT policyname, permissive, cmd, qual, with_check
        FROM pg_policies WHERE schemaname = 'public' AND tablename = ${table}
    `;
    expect(rows).toEqual([
      {
        policyname: `${table}_active_workspace`,
        permissive: 'PERMISSIVE',
        cmd: 'ALL',
        qual: WORKSPACE_PREDICATE,
        with_check: WORKSPACE_PREDICATE,
      },
    ]);
  });

  it.each(TABLES)('%s carries a non-null workspace id with its own index', async (table) => {
    const workspace = (await columns(table)).find((c) => c.column_name === 'workspace_id');
    expect(workspace).toMatchObject({ udt_name: 'text', is_nullable: 'NO' });
    expect((await indexes(table))[`${table}_workspace_id_idx`]).toContain('(workspace_id)');
  });
});

describe('the change record', () => {
  it('carries exactly the per-request facts, with the outcome and its job nullable', async () => {
    const shape = (await columns('direct_change')).map(
      (c) => `${c.column_name}:${c.udt_name}:${c.is_nullable}`,
    );
    expect(shape).toEqual([
      'id:text:NO',
      'workspace_id:text:NO',
      'project_id:text:NO',
      'project_repository_id:text:NO',
      'requested_by_user_id:text:YES',
      'change_text:text:NO',
      'hosting_use_case:hosting_use_case:NO',
      'generation_job_id:text:YES',
      'outcome:direct_change_outcome:YES',
      'commit_sha:text:YES',
      'refusal_code:direct_change_refusal_code:YES',
      'credits_spent:int4:YES',
      'created_at:timestamp:NO',
    ]);
  });

  it('is unique on its change job and indexed for paging a project newest first', async () => {
    const found = await indexes('direct_change');
    expect(Object.keys(found).sort()).toEqual([
      'direct_change_generation_job_id_key',
      'direct_change_pkey',
      'direct_change_project_id_created_at_idx',
      'direct_change_project_repository_id_idx',
      'direct_change_requested_by_user_id_idx',
      'direct_change_workspace_id_idx',
    ]);
    expect(found['direct_change_generation_job_id_key']).toMatch(
      /^CREATE UNIQUE INDEX .*\(generation_job_id\)$/,
    );
    expect(found['direct_change_project_id_created_at_idx']).toContain('(project_id, created_at)');
  });

  it('goes with its workspace, project and repository and outlives its job and its asker', async () => {
    expect(await foreignKeys('direct_change')).toEqual([
      'generation_job_id -> generation_job (n)',
      'project_id -> project (c)',
      'project_repository_id -> project_repository (c)',
      'requested_by_user_id -> user (n)',
      'workspace_id -> workspace (c)',
    ]);
  });
});

describe('the thread and its turns', () => {
  it('allows one thread per repository row', async () => {
    const found = await indexes('direct_change_thread');
    expect(found['direct_change_thread_project_repository_id_key']).toMatch(
      /^CREATE UNIQUE INDEX .*\(project_repository_id\)$/,
    );
    expect(await foreignKeys('direct_change_thread')).toEqual([
      'project_repository_id -> project_repository (c)',
      'workspace_id -> workspace (c)',
    ]);
  });

  it('orders a thread by a plain integer with no default, unique per thread', async () => {
    const seq = (await columns('direct_change_turn')).find((c) => c.column_name === 'seq');
    expect(seq).toEqual({
      column_name: 'seq',
      udt_name: 'int4',
      is_nullable: 'NO',
      column_default: null,
    });
    expect((await indexes('direct_change_turn'))['direct_change_turn_thread_id_seq_key']).toMatch(
      /^CREATE UNIQUE INDEX .*\(thread_id, seq\)$/,
    );
  });

  it('allows one turn per thread, job and role, with the job nullable', async () => {
    const found = await indexes('direct_change_turn');
    expect(found['direct_change_turn_thread_id_job_id_role_key']).toMatch(
      /^CREATE UNIQUE INDEX .*\(thread_id, job_id, role\)$/,
    );
    const shape = (await columns('direct_change_turn')).map(
      (c) => `${c.column_name}:${c.udt_name}:${c.is_nullable}`,
    );
    expect(shape).toEqual([
      'id:text:NO',
      'workspace_id:text:NO',
      'thread_id:text:NO',
      'seq:int4:NO',
      'role:direct_change_turn_role:NO',
      'kind:direct_change_turn_kind:NO',
      'text:text:NO',
      'detail:jsonb:YES',
      'job_id:text:YES',
      'author_user_id:text:YES',
      'created_at:timestamp:NO',
    ]);
    expect(found).toHaveProperty('direct_change_turn_author_user_id_idx');
    // A turn outlives the account that sent it.
    expect(await foreignKeys('direct_change_turn')).toEqual([
      'author_user_id -> user (n)',
      'thread_id -> direct_change_thread (c)',
      'workspace_id -> workspace (c)',
    ]);
  });
});

describe('no row is written by the migration', () => {
  it.each(TABLES)('%s is empty', async (table) => {
    const rows = await adminDb.$queryRawUnsafe<{ count: bigint }[]>(
      `SELECT count(*) AS count FROM "${table}"`,
    );
    expect(Number(rows[0]!.count)).toBe(0);
  });
});
