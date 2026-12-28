import { DirectRunCreditOutcome, GenerationJobMode } from '@/generated/prisma/client';
import type {
  DirectRunCreditReport,
  RunCreditCap,
  RunCreditSampleStatus,
  RunCreditSplit,
} from '@/lib/dto/directRunCreditReport';
import type { BuildDirectlyStanding } from '@/lib/hosting/buildDirectlyLimits';
import type { BuildDirectlyHostingUseCase } from '@/lib/hosting/buildDirectlyUseCase';
import {
  directRunCreditRepository,
  type RunCreditReportRow,
} from '@/lib/repositories/directRunCreditRepository';
import { withSystemContext } from '@/lib/workspaces/context';

// THE RUN-COST REPORT (Story MOTIR-8367 · MOTIR-13659): what a first build and a change of a
// directly built app cost, split four ways, and the default caps those figures suggest.
//
// ⚠️ IT RECOMMENDS AND SETS NOTHING. The caps in force live in `BUILD_DIRECTLY_LIMITS`; this
// reads none of them and prints none of them.
//
// A run is counted once, as a run: an app with two changes contributes three. Counts take
// every recorded run; statistics take only fixed figures, because a live one can still grow
// and would pull the sample down. The segment and the use case are the ones on the row, taken
// when the run happened.

const PERCENTILE = 90;
const HEADROOM_FACTOR = 1.5;
const MIN_SAMPLE_SIZE = 20;

const RULE: DirectRunCreditReport['rule'] = {
  percentile: PERCENTILE,
  headroomFactor: HEADROOM_FACTOR,
  minSampleSize: MIN_SAMPLE_SIZE,
  formula: `ceil(max(p${PERCENTILE} × ${HEADROOM_FACTOR}, max))`,
};

// Keyed records, so a member added to either vocabulary fails the build here.
const USE_CASES = Object.keys({
  internal_tool: true,
  mvp: true,
} satisfies Record<BuildDirectlyHostingUseCase, true>) as BuildDirectlyHostingUseCase[];
const SEGMENTS = Object.keys({
  free: true,
  paying: true,
  member: true,
  unknown: true,
} satisfies Record<BuildDirectlyStanding, true>) as BuildDirectlyStanding[];
const RUN_KINDS = Object.values(GenerationJobMode);
/** The empty outcome is a run still going, so every run falls in one entry. */
const OUTCOMES = [...Object.values(DirectRunCreditOutcome), null];

type Rows = readonly RunCreditReportRow[];
type Sample = Pick<
  RunCreditSplit<string, unknown>,
  'runCount' | 'sampleSize' | 'status' | 'median' | 'highPercentile' | 'max'
>;

function statusOf(runCount: number, sampleSize: number): RunCreditSampleStatus {
  if (runCount === 0) return 'no_runs';
  if (sampleSize === 0) return 'no_final_figures';
  return sampleSize < MIN_SAMPLE_SIZE ? 'thin' : 'ok';
}

/** The average of the two middle values, which are the same one at an odd count. */
function medianOf(ascending: readonly number[]): number {
  const middle = (ascending.length - 1) / 2;
  return (ascending[Math.floor(middle)]! + ascending[Math.ceil(middle)]!) / 2;
}

/** Nearest rank, in whole numbers: 90 × 10 / 100 is exactly rank 9. */
function percentileOf(ascending: readonly number[]): number {
  return ascending[Math.ceil((PERCENTILE * ascending.length) / 100) - 1]!;
}

function sampleOf(rows: Rows): Sample {
  const figures = rows.filter((row) => row.isFinal).map((row) => row.creditsSpent);
  figures.sort((a, b) => a - b);
  const measured = figures.length > 0;
  return {
    runCount: rows.length,
    sampleSize: figures.length,
    status: statusOf(rows.length, figures.length),
    median: measured ? medianOf(figures) : null,
    highPercentile: measured ? percentileOf(figures) : null,
    max: measured ? figures[figures.length - 1]! : null,
  };
}

/** One entry for every value of an axis, a value no run carries included. */
function splitBy<Axis extends string, Value>(
  rows: Rows,
  axis: Axis,
  values: readonly Value[],
  valueOf: (row: RunCreditReportRow) => unknown,
): RunCreditSplit<Axis, Value>[] {
  return values.map((value) => ({
    axis,
    value,
    ...sampleOf(rows.filter((row) => valueOf(row) === value)),
  }));
}

const NO_FIGURE: Partial<Record<RunCreditSampleStatus, string>> = {
  no_runs: 'No recommendation: no run is recorded here',
  no_final_figures: 'No recommendation: no run recorded here has a final figure yet',
};

function ruleSentence({ status, sampleSize, highPercentile, max }: Sample): string {
  const method = `the ${PERCENTILE}th percentile × ${HEADROOM_FACTOR}, or the highest run if that is more, rounded up`;
  const none = NO_FIGURE[status];
  if (none) return `${none} (sample of 0). The rule is ${method}.`;
  const thin =
    status === 'thin' ? ` The sample is thin: fewer than ${MIN_SAMPLE_SIZE} final figures.` : '';
  return (
    `From a sample of ${sampleSize}: ${method}. ` +
    `The percentile is ${highPercentile} and the highest run ${max}.${thin}`
  );
}

function capOf(
  rows: Rows,
  cell: Pick<RunCreditCap, 'hostingUseCase' | 'segment'>,
  note = '',
): RunCreditCap {
  const sample = sampleOf(rows);
  const { highPercentile, max } = sample;
  return {
    ...cell,
    value:
      highPercentile === null || max === null
        ? null
        : Math.ceil(Math.max(highPercentile * HEADROOM_FACTOR, max)),
    status: sample.status,
    sampleSize: sample.sampleSize,
    rule: ruleSentence(sample) + note,
  };
}

const LIVE_APP_NOTE =
  ' A change run’s figure includes any calls the live app made during the run, because both use the same key.';

function capsOf(rows: Rows): DirectRunCreditReport['caps'] {
  const cell = (hostingUseCase: BuildDirectlyHostingUseCase, kind: GenerationJobMode) =>
    rows.filter((row) => row.hostingUseCase === hostingUseCase && row.runKind === kind);
  return {
    firstBuild: USE_CASES.flatMap((hostingUseCase) => {
      const builds = cell(hostingUseCase, 'first_build');
      return SEGMENTS.map((segment) =>
        capOf(
          builds.filter((row) => row.segment === segment),
          { hostingUseCase, segment },
        ),
      );
    }),
    perChange: USE_CASES.map((hostingUseCase) =>
      capOf(cell(hostingUseCase, 'change'), { hostingUseCase }, LIVE_APP_NOTE),
    ),
  };
}

export const directRunCreditReportService = {
  /** The report over every recorded run in every workspace, from one read. */
  async buildReport(): Promise<DirectRunCreditReport> {
    const rows = await withSystemContext((tx) =>
      directRunCreditRepository.listAllRunCreditsForReport(tx),
    );
    return {
      generatedAt: new Date().toISOString(),
      totalRuns: rows.length,
      splits: {
        byHostingUseCase: splitBy(rows, 'hostingUseCase', USE_CASES, (r) => r.hostingUseCase),
        byRunKind: splitBy(rows, 'runKind', RUN_KINDS, (r) => r.runKind),
        bySegment: splitBy(rows, 'segment', SEGMENTS, (r) => r.segment),
        byOutcome: splitBy(rows, 'outcome', OUTCOMES, (r) => r.outcome),
      },
      caps: capsOf(rows),
      rule: { ...RULE },
    };
  },
};
