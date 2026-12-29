/**
 * `pnpm db:dispose:dead-letters` — export, then delete, ONE job function's
 * unreplayed dead letters (bug MOTIR-13759).
 *
 * WHY. `docs/jobs.md`, *Disposing of a standing dead letter*, asks for every row
 * nobody will replay to be exported and deleted. Production's database admits only
 * core's own services, so there is no SQL editor to do it in; this is the route.
 *
 * WITHOUT `--delete` IT WRITES NOTHING. It prints one JSON object per row, newest
 * failure first — the export, and the only record of the failure once the row is
 * gone — and then the exact flags that delete the rows it printed. A credential or
 * one-time link in a payload is withheld (`lib/jobs/deadLetterExport.ts`).
 *
 * WITH `--delete` it takes the two figures the export printed: `--through`, the
 * newest `last_failed_at` it read, and `--count`, how many rows it read. A dead
 * letter that arrived later, another function's row and a replayed row are kept.
 * If MORE rows stand under `--through` than were read, it deletes nothing.
 *
 * Usage:
 *   pnpm db:dispose:dead-letters --function=<id>
 *   pnpm db:dispose:dead-letters --function=<id> --delete --through=<time> --count=<n>
 *
 * Against production it runs inside AWS as the data script `dispose-dead-letters`
 * (`scripts/data-script-main.ts`, `docs/runbooks/production-data-scripts.md`), as
 * the application role.
 */
import { deadLetterDisposalService } from '@/lib/services/deadLetterDisposalService';

const TAG = '[dispose-dead-letters]';
const USAGE =
  'usage: dispose-dead-letters --function=<id> [--delete --through=<time> --count=<rows>]';

export type Args =
  | { mode: 'export'; functionId: string }
  | { mode: 'delete'; functionId: string; through: Date; count: number };

/** Where the script writes — injectable so a test reads the lines it printed. */
export interface Out {
  log: (line: string) => void;
}

/** A refused command line. The entry prints it and answers 1; nothing was read or written. */
const refuse = (why: string): Error => new Error(`${TAG} ${why}\n${USAGE}`);

const VALUE_FLAGS = ['--function', '--through', '--count'] as const;
type ValueFlag = (typeof VALUE_FLAGS)[number];

/** Splits the command line, refusing a flag it does not know, an empty one or a repeat. */
function readFlags(argv: readonly string[]): {
  values: Map<ValueFlag, string>;
  isDelete: boolean;
} {
  const values = new Map<ValueFlag, string>();
  let isDelete = false;
  for (const arg of argv) {
    if (arg === '--delete') {
      isDelete = true;
      continue;
    }
    const flag = VALUE_FLAGS.find((name) => arg === name || arg.startsWith(`${name}=`));
    if (flag === undefined) throw refuse(`unknown argument: ${arg}`);
    const value = arg.slice(flag.length + 1);
    if (value === '') throw refuse(`${flag} needs a value: ${flag}=<value>`);
    if (values.has(flag)) throw refuse(`${flag} was given twice`);
    values.set(flag, value);
  }
  return { values, isDelete };
}

/** The export's own spelling of an instant, and nothing looser: this is the guard. */
function parseThrough(value: string): Date {
  const at = new Date(value);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== value) {
    throw refuse(`--through must be the time the export printed, such as 2026-12-01T07:00:00.000Z`);
  }
  return at;
}

function parseCount(value: string): number {
  if (!/^[1-9]\d{0,8}$/.test(value)) {
    throw refuse('--count must be the number of rows the export printed');
  }
  return Number(value);
}

export function parseArgs(argv: readonly string[]): Args {
  const { values, isDelete } = readFlags(argv);
  const functionId = values.get('--function');
  const through = values.get('--through');
  const count = values.get('--count');
  if (functionId === undefined) throw refuse('no function named: --function=<id> is required');
  if (!isDelete) {
    if (through !== undefined || count !== undefined) {
      throw refuse('--through and --count go with --delete');
    }
    return { mode: 'export', functionId };
  }
  if (through === undefined || count === undefined) {
    throw refuse('--delete needs --through and --count, as the export printed them');
  }
  return {
    mode: 'delete',
    functionId,
    through: parseThrough(through),
    count: parseCount(count),
  };
}

async function runExport(functionId: string, out: Out): Promise<number> {
  const { rows, through } = await deadLetterDisposalService.exportUnreplayed(functionId);
  if (through === null) {
    out.log(`${TAG} ${functionId} has no unreplayed dead letter.`);
    const standing = await deadLetterDisposalService.standingFunctions();
    for (const depth of standing) {
      out.log(`${TAG}   waiting: ${depth.functionId} (${depth.standing})`);
    }
    return 0;
  }
  for (const row of rows) out.log(JSON.stringify(row));
  out.log(
    `${TAG} exported ${rows.length} unreplayed dead letter(s) of ${functionId}; nothing was written.`,
  );
  out.log(`${TAG} to delete exactly these rows, once the export is saved:`);
  out.log(
    `${TAG}   dispose-dead-letters --function=${functionId} --delete --through=${through} --count=${rows.length}`,
  );
  return 0;
}

async function runDelete(args: Extract<Args, { mode: 'delete' }>, out: Out): Promise<number> {
  const { functionId, through, count } = args;
  const result = await deadLetterDisposalService.deleteUnreplayed({ functionId, through, count });
  if (result.outcome === 'more_than_read') {
    out.log(
      `${TAG} deleted nothing: ${result.found} unreplayed dead letter(s) of ${functionId} last ` +
        `failed by ${through.toISOString()}, and the export read ${count}. Export them again.`,
    );
    return 1;
  }
  out.log(
    `${TAG} deleted ${result.deleted} of ${count} exported dead letter(s) of ${functionId}` +
      (result.deleted < count ? '; the others were already replayed or deleted.' : '.'),
  );
  return 0;
}

/** The whole CLI over an argv: answers the exit code. A refused command line throws. */
export async function run(argv: readonly string[], opts: { out?: Out } = {}): Promise<number> {
  const out = opts.out ?? console;
  const args = parseArgs(argv);
  return args.mode === 'delete' ? runDelete(args, out) : runExport(args.functionId, out);
}

/** The data-script entry's `main`. */
export async function main(argv: readonly string[]): Promise<number> {
  return run(argv);
}
