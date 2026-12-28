/**
 * `pnpm credits:report-runs` — print what build-directly runs cost, over every recorded run,
 * and the default caps those figures suggest (MOTIR-13659 · story MOTIR-8367).
 *
 * Read-only: it writes no row, asks no gateway and changes no limit. The caps it prints are
 * recommendations; the ones in force are `BUILD_DIRECTLY_LIMITS`.
 *
 * Usage:
 *   pnpm credits:report-runs            # readable lines
 *   pnpm credits:report-runs --json     # the report as JSON
 *
 * Needs `DATABASE_URL`. Against production it runs inside AWS as the data script
 * `report-run-credits` (`docs/runbooks/production-data-scripts.md`), as the application role,
 * which is why its read runs under `withSystemContext`.
 */
import type {
  DirectRunCreditReport,
  RunCreditCap,
  RunCreditSplit,
} from '@/lib/dto/directRunCreditReport';
import { directRunCreditReportService } from '@/lib/services/directRunCreditReportService';

const TAG = '[report-run-credits]';
const USAGE = 'usage: pnpm credits:report-runs [--json]';

/** The command line. A bad flag throws with the usage: the entry prints it and answers 1. */
export function parseArgs(argv: readonly string[]): { json: boolean } {
  const unknown = argv.find((arg) => arg !== '--json');
  if (unknown !== undefined) throw new Error(`${TAG} unknown argument: ${unknown}\n${USAGE}`);
  return { json: argv.includes('--json') };
}

/** Where the script writes — injectable so a test reads the lines it printed. */
export interface Out {
  log: (line: string) => void;
}

const figure = (value: number | null): string => (value === null ? 'none' : String(value));

function splitLine(split: RunCreditSplit<string, string | null>, percentile: number): string {
  return (
    `  ${split.value ?? 'still_running'}: runs=${split.runCount} sample=${split.sampleSize} ` +
    `status=${split.status} median=${figure(split.median)} ` +
    `p${percentile}=${figure(split.highPercentile)} max=${figure(split.max)}`
  );
}

function capLines(cap: RunCreditCap): string[] {
  const cell = [cap.hostingUseCase, cap.segment].filter(Boolean).join(' / ');
  return [
    `  ${cell}: cap=${figure(cap.value)} status=${cap.status} sample=${cap.sampleSize}`,
    `    ${cap.rule}`,
  ];
}

/** The report as the lines an operator reads: the four splits, then the caps with their rule. */
export function printReport(report: DirectRunCreditReport, out: Out): void {
  const { splits, caps, rule } = report;
  const lines = [
    `${TAG} ${report.totalRuns} recorded runs, ${report.generatedAt}. Figures are credits.`,
  ];
  const sections: [string, RunCreditSplit<string, string | null>[]][] = [
    ['By hosting use case', splits.byHostingUseCase],
    ['By run kind', splits.byRunKind],
    ['By segment', splits.bySegment],
    ['By outcome', splits.byOutcome],
  ];
  for (const [title, entries] of sections) {
    lines.push(title, ...entries.map((entry) => splitLine(entry, rule.percentile)));
  }
  lines.push('Recommended first-build caps', ...caps.firstBuild.flatMap(capLines));
  lines.push('Recommended per-change caps', ...caps.perChange.flatMap(capLines));
  lines.push(
    `Rule: ${rule.formula} over final figures; fewer than ${rule.minSampleSize} is a thin sample.`,
  );
  for (const line of lines) out.log(line);
}

/** The whole CLI over an argv: answers the exit code, or throws on an argument it does not know. */
export async function run(argv: readonly string[], opts: { out?: Out } = {}): Promise<number> {
  const out = opts.out ?? console;
  const { json } = parseArgs(argv);
  const report = await directRunCreditReportService.buildReport();
  if (json) out.log(JSON.stringify(report, null, 2));
  else printReport(report, out);
  return 0;
}

/** The data-script entry's `main`. */
export async function main(argv: readonly string[]): Promise<number> {
  return run(argv);
}
