// MOTIR-13659 — the operator's cost report over real rows in two workspaces: four total
// splits, their statistics and states, the recommended caps with their rule, and the command.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { DirectRunCredit, Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import type { DirectRunCreditReport } from '@/lib/dto/directRunCreditReport';
import { directRunCreditReportService } from '@/lib/services/directRunCreditReportService';
import { main, parseArgs, run } from '@/scripts/report-run-credits';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { seedBuild } from './buildProgressFixtures';

const KEY_REF = 987654;
type Cell = Partial<
  Pick<DirectRunCredit, 'runKind' | 'hostingUseCase' | 'segment' | 'outcome' | 'isFinal'>
>;

let builds: { workspaceId: string; buildRecordId: string }[];
let jobs = 0;

/** One run per figure, alternating between the two workspaces. */
async function runs(figures: number[], cell: Cell = {}) {
  const data: Prisma.DirectRunCreditCreateManyInput[] = figures.map((creditsSpent, i) => ({
    ...builds[i % 2]!,
    generationJobId: `job-${++jobs}`,
    gatewayKeyRef: KEY_REF,
    creditsSpent,
    runKind: 'first_build',
    hostingUseCase: 'internal_tool',
    segment: 'free',
    ...(cell.isFinal === false ? {} : { isFinal: true, outcome: 'succeeded' }),
    ...cell,
  }));
  await adminDb.directRunCredit.createMany({ data });
}
const upTo = (n: number, from = 1) => Array.from({ length: n }, (_, i) => from + i);

async function printed(argv: string[]): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await run(argv, { out: { log: (line) => lines.push(line) } });
  return { code, text: lines.join('\n') };
}
const EMPTY = {
  runCount: 0,
  sampleSize: 0,
  status: 'no_runs',
  median: null,
  highPercentile: null,
  max: null,
};
const entry = <K extends keyof DirectRunCreditReport['splits']>(
  report: DirectRunCreditReport,
  split: K,
  value: string | null,
) => report.splits[split].find((e) => e.value === value);

beforeEach(async () => {
  await truncateAuthTables();
  builds = [];
  for (const identifier of ['AAA', 'BBB']) {
    const o = await makeWorkItemFixture({ name: identifier, identifier });
    builds.push({ workspaceId: o.workspaceId, buildRecordId: await seedBuild(o) });
  }
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('with nothing recorded', () => {
  it('every value of every axis is there once, with no figure and no recommendation', async () => {
    const report = await directRunCreditReportService.buildReport();
    expect(report.totalRuns).toBe(0);
    const { splits, caps } = report;
    expect(splits.byHostingUseCase).toEqual(
      ['internal_tool', 'mvp'].map((value) => ({ axis: 'hostingUseCase', value, ...EMPTY })),
    );
    expect(splits.byRunKind).toEqual(
      ['first_build', 'change'].map((value) => ({ axis: 'runKind', value, ...EMPTY })),
    );
    expect(splits.bySegment).toEqual(
      ['free', 'paying', 'member', 'unknown'].map((value) => ({
        axis: 'segment',
        value,
        ...EMPTY,
      })),
    );
    expect(splits.byOutcome).toEqual(
      ['succeeded', 'failed', 'stopped_for_no_credit', 'stopped', null].map((value) => ({
        axis: 'outcome',
        value,
        ...EMPTY,
      })),
    );
    expect(caps.firstBuild.map((c) => `${c.hostingUseCase}/${c.segment}`)).toEqual([
      'internal_tool/free',
      'internal_tool/paying',
      'internal_tool/member',
      'internal_tool/unknown',
      'mvp/free',
      'mvp/paying',
      'mvp/member',
      'mvp/unknown',
    ]);
    expect(caps.perChange.map((c) => c.hostingUseCase)).toEqual(['internal_tool', 'mvp']);
    for (const cap of [...caps.firstBuild, ...caps.perChange]) {
      expect(cap).toMatchObject({ value: null, status: 'no_runs', sampleSize: 0 });
      expect(cap.rule).toContain('no run is recorded');
    }
    for (const cap of caps.perChange) expect(cap).not.toHaveProperty('segment');
  });
});

describe('the statistics', () => {
  it('counts runs of every workspace, and takes figures only from the final ones', async () => {
    await runs(upTo(10));
    await runs([5000, 9000], { isFinal: false });
    const report = await directRunCreditReportService.buildReport();
    expect(report.totalRuns).toBe(12);
    // 5.5 averages the two middle values; rank ceil(0.9 × 10) is the ninth, not the tenth.
    expect(entry(report, 'byHostingUseCase', 'internal_tool')).toEqual({
      axis: 'hostingUseCase',
      value: 'internal_tool',
      runCount: 12,
      sampleSize: 10,
      status: 'thin',
      median: 5.5,
      highPercentile: 9,
      max: 10,
    });
    expect(entry(report, 'byOutcome', 'succeeded')).toMatchObject({ runCount: 10, max: 10 });
    expect(entry(report, 'byOutcome', null)).toMatchObject({
      runCount: 2,
      sampleSize: 0,
      status: 'no_final_figures',
      median: null,
      highPercentile: null,
      max: null,
    });
    for (const split of Object.values(report.splits)) {
      expect(split.reduce((sum, e) => sum + e.runCount, 0)).toBe(12);
    }
  });

  it('sorts figures as numbers and takes the middle one at an odd count', async () => {
    await runs([100, 9, 20]);
    const report = await directRunCreditReportService.buildReport();
    expect(entry(report, 'bySegment', 'free')).toMatchObject({
      median: 20,
      highPercentile: 100,
      max: 100,
    });
  });

  it('nineteen final figures are thin and twenty are not', async () => {
    await runs(upTo(19));
    expect(
      entry(await directRunCreditReportService.buildReport(), 'byRunKind', 'first_build'),
    ).toMatchObject({ status: 'thin' });
    await runs([20]);
    expect(
      entry(await directRunCreditReportService.buildReport(), 'byRunKind', 'first_build'),
    ).toMatchObject({ status: 'ok', sampleSize: 20, median: 10.5, highPercentile: 18, max: 20 });
  });
});

describe('the recommended caps', () => {
  it('take the percentile with headroom, rounded up, and say how', async () => {
    // Rank 18 of 20 is 27: 40.5 rounds up, over a highest run of 29.
    await runs(upTo(20, 10), { segment: 'member' });
    const { caps, rule } = await directRunCreditReportService.buildReport();
    const cap = caps.firstBuild.find((c) => c.segment === 'member')!;
    expect(cap).toMatchObject({
      hostingUseCase: 'internal_tool',
      value: 41,
      status: 'ok',
      sampleSize: 20,
    });
    for (const said of ['90th percentile', '1.5', 'sample of 20']) expect(cap.rule).toContain(said);
    expect(cap.rule).not.toContain('thin');
    expect(rule).toEqual({
      percentile: 90,
      headroomFactor: 1.5,
      minSampleSize: 20,
      formula: 'ceil(max(p90 × 1.5, max))',
    });
  });

  it('never sit below the highest run, and a thin sample still recommends, flagged', async () => {
    await runs([...upTo(10), 500], { hostingUseCase: 'mvp', segment: 'unknown' });
    const { caps } = await directRunCreditReportService.buildReport();
    const cap = caps.firstBuild.find((c) => c.hostingUseCase === 'mvp' && c.segment === 'unknown')!;
    expect(cap).toMatchObject({ value: 500, status: 'thin', sampleSize: 11 });
    expect(cap.rule).toContain('thin');
  });

  it('a cell whose runs are all still going recommends nothing', async () => {
    await runs([70, 80], { isFinal: false });
    const { caps } = await directRunCreditReportService.buildReport();
    expect(caps.firstBuild[0]).toMatchObject({
      value: null,
      status: 'no_final_figures',
      sampleSize: 0,
    });
    expect(caps.firstBuild[0]!.rule).toContain('final figure yet');
  });

  it('a change counts by the same rule for either use case and never as a first build', async () => {
    await runs([100], { runKind: 'change' });
    await runs([200], { runKind: 'change', hostingUseCase: 'mvp', segment: 'paying' });
    const { caps, splits } = await directRunCreditReportService.buildReport();
    expect(caps.perChange.map((c) => c.value)).toEqual([150, 300]);
    for (const cap of caps.perChange) {
      expect(cap.rule).toContain('includes any calls the live app made during the run');
    }
    expect(caps.firstBuild.every((c) => c.value === null)).toBe(true);
    expect(splits.byRunKind.map((e) => e.runCount)).toEqual([0, 2]);
    expect(splits.byHostingUseCase.map((e) => e.runCount)).toEqual([1, 1]);
  });
});

describe('the command', () => {
  it('prints the splits, then the caps with their rule', async () => {
    await runs(upTo(20, 10));
    await runs([5], { isFinal: false, runKind: 'change' });
    const { code, text } = await printed([]);
    expect(code).toBe(0);
    expect(text).toContain('21 recorded runs');
    expect(text).toContain('  first_build: runs=20 sample=20 status=ok median=19.5 p90=27 max=29');
    expect(text).toContain(
      '  still_running: runs=1 sample=0 status=no_final_figures median=none p90=none max=none',
    );
    expect(text).toContain('  internal_tool / free: cap=41 status=ok sample=20');
    expect(text).toContain('  mvp / paying: cap=none status=no_runs sample=0');
    expect(text).toContain('ceil(max(p90 × 1.5, max))');
  });

  it('exports the same report as JSON, naming no key, tenant, build or job', async () => {
    await runs([1, 2, 3]);
    const { code, text } = await printed(['--json']);
    expect(code).toBe(0);
    const { generatedAt, ...report } = JSON.parse(text) as DirectRunCreditReport;
    const { generatedAt: _now, ...direct } = await directRunCreditReportService.buildReport();
    expect(report).toEqual(direct);
    expect(new Date(generatedAt).toISOString()).toBe(generatedAt);
    for (const output of [text, (await printed([])).text]) {
      for (const hidden of [String(KEY_REF), 'job-', builds[0]!.workspaceId, 'planned_product']) {
        expect(output).not.toContain(hidden);
      }
      for (const { buildRecordId } of builds) expect(output).not.toContain(buildRecordId);
      expect(output.toLowerCase()).not.toMatch(/prototype|keyref|key_ref/);
    }
  });

  it('refuses an argument it does not know with the usage, and prints no report', async () => {
    const lines: string[] = [];
    await expect(
      run(['--json', '--all'], { out: { log: (line) => lines.push(line) } }),
    ).rejects.toThrow(/unknown argument: --all\nusage: pnpm credits:report-runs/);
    expect(lines).toEqual([]);
    await expect(main(['--csv'])).rejects.toThrow('unknown argument: --csv');
    expect(parseArgs([])).toEqual({ json: false });
  });
});
