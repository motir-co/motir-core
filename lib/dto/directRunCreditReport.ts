import type { DirectRunCreditOutcome, GenerationJobMode } from '@/generated/prisma/client';
import type { BuildDirectlyStanding } from '@/lib/hosting/buildDirectlyLimits';
import type { BuildDirectlyHostingUseCase } from '@/lib/hosting/buildDirectlyUseCase';

// What build-directly runs cost, over every recorded run (Story MOTIR-8367 · MOTIR-13659).
// Figures are whole credits. Nothing here names a workspace, a build, a person, a job or a key.

/**
 * How far a split can be trusted: `ok` has enough fixed figures, `thin` has some,
 * `no_final_figures` has runs whose cost can still grow, `no_runs` has none recorded.
 */
export type RunCreditSampleStatus = 'ok' | 'thin' | 'no_final_figures' | 'no_runs';

export interface RunCreditSplit<Axis extends string, Value> {
  axis: Axis;
  value: Value;
  /** Every recorded run in the split. */
  runCount: number;
  /** Those whose figure is fixed. The three statistics below are over exactly these. */
  sampleSize: number;
  status: RunCreditSampleStatus;
  median: number | null;
  /** The figure at the rule's percentile, by nearest rank: one a run really cost. */
  highPercentile: number | null;
  max: number | null;
}

export interface RunCreditCap {
  hostingUseCase: BuildDirectlyHostingUseCase;
  /** Absent for a per-change cap. */
  segment?: BuildDirectlyStanding;
  /** The recommended starting cap; null where nothing was measured. */
  value: number | null;
  status: RunCreditSampleStatus;
  sampleSize: number;
  /** How the value was reached, in a sentence. */
  rule: string;
}

export interface DirectRunCreditReport {
  /** ISO 8601, UTC. */
  generatedAt: string;
  totalRuns: number;
  splits: {
    byHostingUseCase: RunCreditSplit<'hostingUseCase', BuildDirectlyHostingUseCase>[];
    byRunKind: RunCreditSplit<'runKind', GenerationJobMode>[];
    bySegment: RunCreditSplit<'segment', BuildDirectlyStanding>[];
    /** Null is a run still going. */
    byOutcome: RunCreditSplit<'outcome', DirectRunCreditOutcome | null>[];
  };
  caps: { firstBuild: RunCreditCap[]; perChange: RunCreditCap[] };
  rule: { percentile: number; headroomFactor: number; minSampleSize: number; formula: string };
}
