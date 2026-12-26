import { afterAll, describe, expect, it } from 'vitest';
import { Prisma } from '@/generated/prisma/client';
import { adminDb } from '../helpers/adminDb';

// MOTIR-13544 · MOTIR-13538 — the end state of `GithubPullRequest.reopenedAt`'s
// three-phase retirement (`docs/decisions/delivery-reader-migration.md` §6a, and
// §6b for the mechanism).
//
// ─── WHAT THIS FILE HELD, AND WHAT IT HOLDS NOW ──────────────────────────────
//
// Phase 1 (MOTIR-13535) removed the field's only reader and its only writer.
//
// Phase 2 (MOTIR-13544) put `@ignore` on the field so the generated client stopped
// SELECTING `github_pull_request.reopened_at` while the column stayed. This file
// was that phase's check: it drove a direct pull-request read and the delivery
// readers' bare relation `include` through a query-logging client and asserted the
// SQL it EMITTED never named the column, because a read with no explicit `select`
// emits every scalar the MODEL declares, and no grep for the name can find that
// reader (MOTIR-3852). It also asserted the database still had the column.
//
// Phase 3 (MOTIR-13538) dropped the column
// (`20261226000000_drop_github_pull_request_reopened_at`) and deleted the field and
// its `@ignore` in the same commit, after MOTIR-13545 read from production that the
// phase-2 image was serving on every service. With the column gone there is nothing
// left for an emitted statement to name, so the emitted-SQL half went with it. The
// precedent is `tests/projectRepos/workspaceMergeModeColumnRetired.test.ts`.
//
// What stays is the two-sided END state, INVERTED on the database side rather than
// deleted: the column is out of the generated client AND out of the database.

const FIELD = 'reopenedAt';
const COLUMN = 'reopened_at';
const TABLE = 'github_pull_request';

async function columnsNamed(column: string): Promise<{ column_name: string }[]> {
  return adminDb.$queryRaw<{ column_name: string }[]>`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = ${TABLE}
      AND column_name = ${column}
  `;
}

afterAll(async () => {
  await adminDb.$disconnect();
});

describe('phase 3’s two-sided state — out of the client, and out of the database', () => {
  it('the generated client’s GithubPullRequest scalar-field enum has no member for the field', () => {
    const members = Object.keys(Prisma.GithubPullRequestScalarFieldEnum);
    expect(members).not.toContain(FIELD);
    // Positive half: the enum is the real one, not an empty object.
    expect(members).toEqual(expect.arrayContaining(['id', 'mergedAt', 'headSha']));
  });

  it('information_schema no longer reports the column on github_pull_request', async () => {
    // Inverted by MOTIR-13538 from phase 2's "still reports the column": the drop
    // migration has run on this database, exactly as the release runs it in
    // production.
    expect(await columnsNamed(COLUMN)).toEqual([]);
    // Positive half: the same query DOES find a column the table still has, so the
    // empty answer above is not a wrong schema or table name.
    expect(await columnsNamed('merged_at')).toEqual([{ column_name: 'merged_at' }]);
  });
});
