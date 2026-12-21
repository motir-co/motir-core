/**
 * DRAFT, FOR REVIEW — NOT REGISTERED in `scripts/data-script-main.ts` and NOT RUN
 * (MOTIR-13135, "Existing data").
 *
 * Before the MOTIR-13135 fix, approving a plan that re-scoped an In Review work item moved
 * it back to Blocked / To Do / In Progress and left its approval gate `awaiting` over the
 * replaced work. This withdraws such a gate, as the fix would have: `superseded` with the
 * cause `replanned`, writing `state` and the cause and nothing else (like every withdrawal).
 *
 * SCOPED TO ONE WORK ITEM, by key — there is no sweep. A gate is stranded when ALL hold:
 *   · it is `awaiting` on that work item;
 *   · the work item is NOT in `in_review`, `implemented` or `approved` (the statuses that
 *     can legitimately hold a question);
 *   · a revision that changed the title or the description was written AFTER the gate was
 *     created (the re-scope).
 *
 * DRY RUN IS THE DEFAULT: it prints exactly which gates it would withdraw, with the
 * evidence, and writes nothing. `--apply` is required to write, and withdraws only the
 * gates it printed, re-checked under their locks in one transaction.
 *
 * Usage (Yue runs or approves it; see docs/runbooks/production-data-scripts.md):
 *   --item=MOTIR-9815            # dry run, prints the gates
 *   --item=MOTIR-9815 --apply
 *
 * To run in production it must first be registered in `data-script-main.ts` and
 * `build-data-script.mjs` and listed in the runbook table; left out of this draft so a
 * reviewer reads the logic alone.
 */
/* eslint-disable no-console -- a CLI operator script: console IS its output surface */
import { withSystemContext } from '@/lib/workspaces/context';

const TAG = '[withdraw-stranded-replanned-gates]';
const LEGIT_STATUSES = ['in_review', 'implemented', 'approved'];

interface Args {
  item: string;
  apply: boolean;
}

function parseArgs(argv: readonly string[]): Args {
  let item: string | undefined;
  let apply = false;
  for (const arg of argv) {
    if (arg === '--apply') apply = true;
    else if (arg.startsWith('--item=')) item = arg.slice('--item='.length);
    else throw new Error(`${TAG} unknown argument: ${arg}`);
  }
  if (!item || !/^[A-Z][A-Z0-9]*-\d+$/.test(item)) {
    throw new Error(`${TAG} --item=<KEY-n> is required, e.g. --item=MOTIR-9815`);
  }
  return { item, apply };
}

interface Stranded {
  gateId: string;
  kind: string;
  gateCreatedAt: Date;
  workItemId: string;
  status: string;
  rescopedAt: Date;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const { item, apply } = parseArgs(argv);
  await withSystemContext(async (tx) => {
    // Locks the gate rows, so the answer printed is the one written.
    const rows = await tx.$queryRaw<Stranded[]>`
      SELECT g."id" AS "gateId", g."kind"::text AS "kind", g."created_at" AS "gateCreatedAt",
             w."id" AS "workItemId", w."status" AS "status",
             (SELECT MAX(r."changed_at") FROM "work_item_revision" r
               WHERE r."work_item_id" = w."id"
                 AND (r."diff" ? 'title' OR r."diff" ? 'descriptionMd')) AS "rescopedAt"
      FROM "approval_gate" g
      JOIN "work_item" w ON w."id" = g."work_item_id"
      WHERE w."identifier" = ${item}
        AND g."state" = 'awaiting'
        AND w."status" <> ALL (${LEGIT_STATUSES})
      ORDER BY g."id"
      FOR UPDATE OF g
    `;
    const stranded = rows.filter(
      (row) => row.rescopedAt !== null && row.rescopedAt > row.gateCreatedAt,
    );

    console.log(`${TAG} ${apply ? 'APPLY' : 'DRY RUN'} for ${item}: ${stranded.length} gate(s)`);
    for (const row of stranded) {
      console.log(
        `  would withdraw gate ${row.gateId} (${row.kind}) — raised ${row.gateCreatedAt.toISOString()}, ` +
          `work item now '${row.status}', re-scoped ${row.rescopedAt.toISOString()}`,
      );
    }
    if (!apply || stranded.length === 0) return;

    const result = await tx.approvalGate.updateMany({
      where: { id: { in: stranded.map((row) => row.gateId) }, state: 'awaiting' },
      data: { state: 'superseded', supersededCause: 'replanned' },
    });
    console.log(`${TAG} withdrew ${result.count} gate(s)`);
  });
}
