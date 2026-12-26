import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Prisma, PrismaClient } from '@/generated/prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { workItemDeliveryRepository } from '@/lib/repositories/workItemDeliveryRepository';
import { createTestWorkItem, makeWorkItemFixture } from '../fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { currentWorkerAdminUrl } from '../helpers/parallelDb';
import { connectRepairRepo, deliveredPr, throwawayRepoName } from '../helpers/repairFixtures';

// MOTIR-13544 — phase 2 (SCHEMA-ONLY) of `GithubPullRequest.reopenedAt`'s
// three-phase retirement (`docs/decisions/delivery-reader-migration.md` §6a, and
// §6b for the mechanism).
//
// ─── WHAT THIS FILE HOLDS ────────────────────────────────────────────────────
//
// Phase 1 (MOTIR-13535) removed the field's only reader and its only writer. The
// declaration in `prisma/schema.prisma` was still a reader: a Prisma read with no
// explicit `select`, a bare relation `include` among them, emits every scalar the
// MODEL declares, and no grep for the name can find that one (MOTIR-3852). Phase 2
// puts `@ignore` on the field, so the generated client stops SELECTING
// `github_pull_request.reopened_at` while the column stays in the database.
//
// That is a two-sided state, and each side is checked from what RUNS, not from
// the schema text:
//
//   (a) the SQL the client emits for `github_pull_request` reads names no
//       `reopened_at`;
//   (b) the generated client's scalar-field enum has no `reopenedAt`;
//   (c) the database still has the column.
//
// ─── WHAT THE DROP (MOTIR-13538) DOES WITH THIS FILE ─────────────────────────
//
// Phase 3 drops the column and deletes the field and its `@ignore` in one commit,
// once MOTIR-13545 has confirmed this release serves on every production service.
// In that same commit it:
//
//   - INVERTS check (c): `information_schema.columns` reports no `reopened_at` on
//     `github_pull_request` (the `merged_at` positive half stays);
//   - DELETES check (a): with the column gone there is nothing left for an emitted
//     statement to name;
//   - keeps check (b).
//
// `tests/projectRepos/workspaceMergeModeColumnRetired.test.ts` is this file's
// phase-3 form for another column, with that history in its header.

const FIELD = 'reopenedAt';
const COLUMN = 'reopened_at';
const TABLE = 'github_pull_request';

/**
 * A client that records every statement it sends.
 *
 * It connects as the database OWNER, not as the runtime role: the subject is the
 * column list the generated client writes into its SQL, which is the same for
 * every role, and an owner read needs no workspace binding to return its rows.
 */
function loggingClient(): { client: PrismaClient; statements: string[] } {
  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString: currentWorkerAdminUrl() }),
    log: [{ emit: 'event', level: 'query' }],
  });
  const statements: string[] = [];
  client.$on('query', (e) => statements.push(e.query));
  return { client, statements };
}

/**
 * The logged statements that read FROM the pull-request table. Matched on the
 * quoted relation, because `work_item_delivery.github_pull_request_id` carries
 * the table's name too.
 */
function pullRequestReads(statements: readonly string[]): string[] {
  return statements.filter((sql) => /(?:FROM|JOIN) "public"\."github_pull_request"(?!_)/.test(sql));
}

async function columnsNamed(column: string): Promise<{ column_name: string }[]> {
  return adminDb.$queryRaw<{ column_name: string }[]>`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = ${TABLE}
      AND column_name = ${column}
  `;
}

beforeEach(async () => {
  await truncateAuthTables();
});

afterAll(async () => {
  await adminDb.$disconnect();
});

describe('phase 2’s two-sided state — out of the client, still in the database', () => {
  it('no statement the client emits for a pull-request read names the column', async () => {
    const fx = await makeWorkItemFixture();
    const card = await createTestWorkItem(fx, { kind: 'task', title: 'A delivered card' });
    const repo = await connectRepairRepo(fx, throwawayRepoName('reopened-at'));
    const seeded = await deliveredPr(fx, card.id, repo, { headRef: 'subtask/a-change' });

    const { client, statements } = loggingClient();
    let direct: string[];
    let throughDelivery: string[];
    try {
      // The direct read: no `select`, so every scalar the model declares.
      const row = await client.githubPullRequest.findUnique({ where: { id: seeded.id } });
      expect(row?.id).toBe(seeded.id);
      direct = [...statements];

      // The delivery read, through the repository's own bare `WITH_PR` include, so
      // this follows the include the delivery readers really use.
      statements.length = 0;
      const deliveries = await workItemDeliveryRepository.listByWorkItem(
        card.id,
        client as unknown as Prisma.TransactionClient,
      );
      expect(deliveries.map((d) => d.pullRequest.id)).toEqual([seeded.id]);
      throughDelivery = [...statements];
    } finally {
      await client.$disconnect();
    }

    for (const emitted of [direct, throughDelivery]) {
      // Positive half: the pull-request read really ran and was logged, and it
      // still names the columns that stay. Without this an empty log, or a read
      // that never reached the table, would pass the check below.
      const reads = pullRequestReads(emitted);
      expect(reads.length).toBeGreaterThan(0);
      for (const sql of reads) {
        expect(sql).toContain('"merged_at"');
        expect(sql).toContain('"head_sha"');
      }
      // The subject: nothing the client sent for this read names the column.
      for (const sql of emitted) {
        expect(sql).not.toContain(COLUMN);
      }
    }
  });

  it('the generated client’s GithubPullRequest scalar-field enum has no member for the field', () => {
    const members = Object.keys(Prisma.GithubPullRequestScalarFieldEnum);
    expect(members).not.toContain(FIELD);
    // Positive half: the enum is the real one, not an empty object.
    expect(members).toEqual(expect.arrayContaining(['id', 'mergedAt', 'headSha']));
  });

  it('information_schema still reports the column on github_pull_request', async () => {
    // Kept on purpose: the drop is MOTIR-13538, which inverts this assertion.
    expect(await columnsNamed(COLUMN)).toEqual([{ column_name: COLUMN }]);
    // Positive half: the same query finds a column that stays, so the answer above
    // is about this table and not about a wrong schema or table name.
    expect(await columnsNamed('merged_at')).toEqual([{ column_name: 'merged_at' }]);
  });
});
