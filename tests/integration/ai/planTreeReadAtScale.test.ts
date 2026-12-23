import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { aiBoundaryService } from '@/lib/services/aiBoundaryService';
import { makeWorkItemFixture, type WorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';

// The plan-tree read on a LARGE project, read by several planning sessions at once
// (bug MOTIR-13259).
//
// Production answered 500 when a plan's final check opened its sessions together:
// every reader loaded both long texts of ~12,800 work items, one web task's CPU
// filled, and the transactions expired at Prisma's 5 s default (P2028). This suite
// holds the shape that fixed it — no long text in the read — and the outcome: twelve
// readers of 13,000 items in ONE process all answer. Each reader's transactions keep
// the default limit, so an answer IS a read that finished inside it.
//
// The bodies are the size production's are (about 6 KB and 1 KB): with a short body the
// old read passes too.

const ITEMS = 13_000;
const READERS = 12;
const STORY_EVERY = 20;

let fx: WorkItemFixture;

beforeAll(async () => {
  await adminDb.$executeRawUnsafe(
    'TRUNCATE TABLE "work_item_link", "work_item" RESTART IDENTITY CASCADE',
  );
  await truncateAuthTables();
  fx = await makeWorkItemFixture();
  const body = (chunks: number) => `repeat(md5(g::text) || ' ', ${chunks})`;
  // One story per twenty rows, the rest its subtasks; every fiftieth is a decision.
  await adminDb.$executeRawUnsafe(`
    INSERT INTO "work_item"
      ("id", "workspaceId", "projectId", "parentId", "kind", "key", "identifier", "title",
       "status", "reporterId", "position", "updatedAt", "descriptionMd", "explanationMd",
       "type", "executor")
    SELECT 'scale-' || g, '${fx.workspaceId}', '${fx.projectId}',
           CASE WHEN g % ${STORY_EVERY} = 0 THEN NULL ELSE 'scale-' || (g - g % ${STORY_EVERY}) END,
           (CASE WHEN g % ${STORY_EVERY} = 0 THEN 'story' ELSE 'subtask' END)::"work_item_kind",
           g, 'PROD-' || g, 'Work item number ' || g, 'done', '${fx.ownerId}',
           'a' || lpad(g::text, 6, '0'), now(), ${body(190)}, ${body(35)},
           (CASE WHEN g % 50 = 1 THEN 'decision' ELSE 'code' END)::"work_item_type", 'coding_agent'
      FROM generate_series(${STORY_EVERY}, ${STORY_EVERY + ITEMS - 1}) AS g
     ORDER BY g % ${STORY_EVERY} <> 0, g
  `);
  // An edit, then a newer pure status move the anchor must skip.
  await adminDb.$executeRawUnsafe(`
    INSERT INTO "work_item_revision"
      ("id", "workItemId", "changedById", "changedAt", "changeKind", "diff")
    SELECT 'rev-' || r || '-' || w."key", w."id", w."reporterId",
           now() - make_interval(hours => 3 - r), 'updated',
           CASE WHEN r = 1 THEN '{"title": {"from": "a", "to": "b"}}'::jsonb
                ELSE '{"status": {"from": "todo", "to": "done"}}'::jsonb END
      FROM "work_item" w, generate_series(1, 2) AS r
     WHERE w."projectId" = '${fx.projectId}'
  `);
  await adminDb.$executeRawUnsafe('ANALYZE "work_item", "work_item_revision"');
}, 120_000);

afterAll(async () => {
  await adminDb.$executeRawUnsafe(
    'TRUNCATE TABLE "work_item_link", "work_item" RESTART IDENTITY CASCADE',
  );
  await truncateAuthTables();
  await db.$disconnect();
  await adminDb.$disconnect();
}, 60_000);

/** Every statement any pg client sends (the pool's included) while `run` runs. */
async function captureSql(run: () => Promise<unknown>): Promise<string[]> {
  const sent: string[] = [];
  const original = pg.Client.prototype.query;
  const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const [first] = args;
    if (typeof first === 'string') sent.push(first);
    else if (first && typeof first === 'object' && 'text' in first) {
      sent.push((first as { text: string }).text);
    }
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof original);
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return sent;
}

describe('the plan-tree read on a 13,000-item project (MOTIR-13259)', () => {
  it('selects no long text, and compiles no plan', async () => {
    const sql = await captureSql(() => aiBoundaryService.readPlanTree(fx.projectId, fx.ctx));

    const treeRead = sql.filter(
      (s) => /FROM "(public"\.")?work_item"/.test(s) && /"title"/.test(s),
    );
    expect(treeRead).toHaveLength(1);
    // The decision read names a body only for an overturned decision, whose owed
    // re-plan is derived from it; nothing else in the whole read names one.
    const overturnedOnly = /CASE WHEN g\."state" = 'overturned' THEN wi\."descriptionMd" END/;
    expect(sql.some((s) => overturnedOnly.test(s))).toBe(true);
    for (const statement of sql) {
      expect(statement.replace(overturnedOnly, '').replace('AS "descriptionMd"', '')).not.toMatch(
        /descriptionMd|explanationMd|obsolescenceNoteMd/,
      );
    }

    const jitOff = sql.findIndex((s) => s.includes("app_bind_local('jit', 'off')"));
    const revisions = sql.findIndex((s) => s.includes('FROM "work_item_revision"'));
    expect(jitOff).toBeGreaterThan(-1);
    expect(revisions).toBeGreaterThan(jitOff);
  });

  it('answers twelve readers at once, each inside the transaction limit', async () => {
    const reads = await Promise.allSettled(
      Array.from({ length: READERS }, () => aiBoundaryService.readPlanTree(fx.projectId, fx.ctx)),
    );

    expect(reads.flatMap((r) => (r.status === 'rejected' ? [String(r.reason)] : []))).toEqual([]);
    for (const read of reads) {
      if (read.status === 'rejected') continue;
      expect(read.value.items).toHaveLength(ITEMS);
      expect(read.value.items[1]).toEqual({
        key: 'PROD-21',
        id: 'scale-21',
        kind: 'subtask',
        title: 'Work item number 21',
        status: 'done',
        parentKey: 'PROD-20',
        revision: 'rev-1-21',
        folderId: null,
        decision: null,
        obsolescence: null,
        subject: null,
      });
    }
  }, 60_000);
});
