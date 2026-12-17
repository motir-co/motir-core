/**
 * `pnpm db:repair:context-refs` — rewrite the Context refs bullets that were wrapped in a second
 * pair of backticks (MOTIR-12921) to the text the fixed renderer writes.
 *
 * WHY. The renderer wrapped a ref that already held a link or a code span, so `record_code_name`'s
 * `` [`name`](https://…) `` was stored as `` `[`name`](https://…)` ``: the card showed raw Markdown
 * and the run prompt named a file called `[`. The renderer only runs on write, so the stored
 * bodies keep the damage until this runs. `contextRefRepairService` holds the rule; no other part
 * of a description changes.
 *
 * IDEMPOTENT: a second run writes 0. CROSS-TENANT BY DEFAULT; `--workspace=<id>` narrows.
 *
 * Usage:
 *   pnpm db:repair:context-refs --dry-run        # rehearse: list what would change, write nothing
 *   pnpm db:repair:context-refs                  # apply everywhere
 *   pnpm db:repair:context-refs --workspace=<id> [--dry-run]
 *
 * Needs only `DATABASE_URL`. Against production it runs inside AWS as the data script
 * `repair-context-refs` (`scripts/data-script-main.ts`, `docs/runbooks/production-data-scripts.md`).
 */
import {
  contextRefRepairService,
  type ContextRefRepairReport,
} from '@/lib/services/contextRefRepairService';

const TAG = '[repair-context-refs]';

export interface Args {
  dryRun: boolean;
  workspaceId: string | undefined;
}

export function parseArgs(argv: readonly string[]): Args {
  let dryRun = false;
  let workspaceId: string | undefined;
  for (const arg of argv) {
    if (arg === '--dry-run') dryRun = true;
    else if (arg.startsWith('--workspace=') && arg.length > '--workspace='.length)
      workspaceId = arg.slice('--workspace='.length);
    else throw new Error(`${TAG} unknown argument: ${arg}`);
  }
  return { dryRun, workspaceId };
}

/** Where the script writes — injectable so a test reads the lines it printed. */
export interface Out {
  log: (line: string) => void;
  error: (line: string) => void;
}

function printReport(out: Out, report: ContextRefRepairReport): void {
  for (const id of report.repairedIdentifiers) {
    out.log(`${TAG}   ${report.dryRun ? 'would repair' : 'repaired'} ${id}`);
  }
  for (const f of report.failed) out.error(`${TAG}   ${f.identifier} FAILED — ${f.error}`);
  out.log(
    `${TAG} ${report.dryRun ? 'would repair' : 'repaired'} ${report.repaired}, ` +
      `failed ${report.failed.length} — ${report.examined} candidate body(ies) read.`,
  );
}

/** The whole CLI over an argv: returns the exit code. */
export async function run(
  argv: readonly string[],
  opts: { out?: Out; signal?: AbortSignal } = {},
): Promise<number> {
  const out = opts.out ?? console;
  const args = parseArgs(argv);
  if (args.dryRun) out.log(`${TAG} DRY RUN — deciding only, nothing will be written.`);
  out.log(
    `${TAG} scope: ${args.workspaceId ? `workspace ${args.workspaceId}` : 'every workspace'}.`,
  );
  const report = await contextRefRepairService.repair({
    dryRun: args.dryRun,
    ...(args.workspaceId ? { workspaceId: args.workspaceId } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  printReport(out, report);
  if (report.interrupted) {
    out.error(`${TAG} INTERRUPTED. Bodies already repaired are kept; re-run to resume.`);
    return 1;
  }
  if (report.failed.length > 0) {
    out.error(`${TAG} ${report.failed.length} body(ies) failed — see above.`);
    return 1;
  }
  out.log(`${TAG} done.` + (args.dryRun ? ' Re-run without --dry-run to apply.' : ''));
  return 0;
}

/** The data-script entry's `main`: `run` on the process's streams, SIGINT / SIGTERM wired. */
export async function main(argv: readonly string[]): Promise<number> {
  const controller = new AbortController();
  const stop = (signal: NodeJS.Signals) => {
    if (controller.signal.aborted) return;
    console.error(`${TAG} ${signal} received — stopping after the body in flight.`);
    controller.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    return await run(argv, { signal: controller.signal });
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}
