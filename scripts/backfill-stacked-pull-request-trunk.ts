/**
 * `pnpm db:backfill:stacked-trunk` — repair the pull requests merged into another pull
 * request's branch before Motir noticed that branch reaching the trunk (MOTIR-13056).
 *
 * Such a pull request keeps "Not on trunk" and its card stays held although its code shipped
 * with the pull request it was stacked on. This stamps each one with the pull request that
 * carried it (`github_pull_request.trunk_via_pull_request`) and decides its cards again through
 * the merge delivery's own path, so a card nothing else holds moves to Done.
 *
 * A pull request merged into a branch AFTER that branch had merged is left stranded, as is one
 * with no recorded merge time to decide it; both are counted in the report, never written. Pure
 * database work: no host calls, no GitHub credentials. Idempotent: a stamped row is not a
 * candidate again.
 *
 * Usage:
 *   pnpm db:backfill:stacked-trunk --dry-run          # decide + print, write nothing
 *   pnpm db:backfill:stacked-trunk                    # stamp + decide the cards again
 *   pnpm db:backfill:stacked-trunk --workspace=<id>
 *   pnpm db:backfill:stacked-trunk --repo=motir-co/motir-codegraph
 */
/* eslint-disable no-console -- a CLI operator script: console IS its output surface */
import './_loadEnv'; // MUST be first — populates DATABASE_URL before @/lib/db loads
import { db } from '@/lib/db';
import { stackedTrunkRepairService } from '@/lib/services/stackedTrunkRepairService';

const TAG = '[backfill-stacked-trunk]';

function parseArgs(argv: string[]) {
  let dryRun = false;
  let workspaceId: string | undefined;
  let repoRef: string | undefined;
  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('--workspace=')) workspaceId = arg.slice('--workspace='.length);
    else if (arg.startsWith('--repo=')) repoRef = arg.slice('--repo='.length);
    else throw new Error(`${TAG} unknown argument: ${arg}`);
  }
  return { dryRun, workspaceId, repoRef };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.dryRun) console.log(`${TAG} DRY RUN — deciding only, nothing will be written.`);
  const report = await stackedTrunkRepairService.repair({
    dryRun: args.dryRun,
    ...(args.workspaceId ? { workspaceId: args.workspaceId } : {}),
    ...(args.repoRef ? { repoRef: args.repoRef } : {}),
  });
  for (const repo of report.repos) {
    if (repo.carried.length === 0 && repo.leftStranded === 0) continue;
    console.log(
      `${TAG}   ${repo.repoRef}: ${args.dryRun ? 'would carry' : 'carried'} ` +
        `${repo.carried.length} (${repo.carried.map((n) => `#${n}`).join(', ') || 'none'}), ` +
        `${repo.leftStranded} side-branch merge(s) left stranded or undecided.`,
    );
  }
  for (const r of report.redecided) {
    console.log(`${TAG}   ${r.repoRef}#${r.number}: cards decided again → ${r.outcome}`);
  }
}

main()
  .catch((err) => {
    console.error(`${TAG} failed:`, err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
