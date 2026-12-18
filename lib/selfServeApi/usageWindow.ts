// USAGE WINDOWS for the self-serve API (MOTIR-12938). motir-ai caps one usage read
// at 366 days with the day bucket and 31 with the hour bucket
// (`MAX_USAGE_WINDOW_DAYS`, `src/services/selfServeReadService.ts` there). The
// constant is mirrored here because that repository's is not importable, and a test
// pins it to the contract.
//
// Pure helpers: validate a requested window, cut a longer span into reads the cap
// allows, and add up figures from the answered buckets.

import type {
  RawSelfServeUsage,
  RawSelfServeUsageModel,
  RawSelfServeUsageTotals,
} from '@/lib/ai/motirAiClient';

export type UsageBucket = 'day' | 'hour';

export const SELF_SERVE_USAGE_MAX_WINDOW_DAYS: Record<UsageBucket, number> = {
  day: 366,
  hour: 31,
};

const DAY_MS = 86_400_000;

/** Why a requested window would be refused, or `null` when motir-ai would accept it. */
export function usageWindowProblem(from: Date, to: Date, bucket: UsageBucket): string | null {
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    return 'the window needs a valid start and end';
  }
  if (from.getTime() >= to.getTime()) return 'the window must start before it ends';
  const maxDays = SELF_SERVE_USAGE_MAX_WINDOW_DAYS[bucket];
  if (to.getTime() - from.getTime() > maxDays * DAY_MS) {
    return `a ${bucket} window can span at most ${maxDays} days`;
  }
  return null;
}

/** Cut [from, to) into consecutive windows of at most `maxDays` days, oldest first. */
export function sliceWindows(
  from: Date,
  to: Date,
  maxDays: number,
): Array<{ from: Date; to: Date }> {
  const slices: Array<{ from: Date; to: Date }> = [];
  const step = maxDays * DAY_MS;
  for (let start = from.getTime(); start < to.getTime(); start += step) {
    slices.push({ from: new Date(start), to: new Date(Math.min(start + step, to.getTime())) });
  }
  return slices;
}

export interface UsageFigures {
  costMicroUsd: number;
  tokens: number;
  calls: number;
}

export const ZERO_FIGURES: UsageFigures = { costMicroUsd: 0, tokens: 0, calls: 0 };

function add(a: UsageFigures, b: RawSelfServeUsageTotals): UsageFigures {
  return {
    costMicroUsd: a.costMicroUsd + b.costMicroUsd,
    tokens: a.tokens + b.tokens,
    calls: a.calls + b.calls,
  };
}

/** One key's figures over every bucket of the reads given. */
export function keyFigures(reads: readonly RawSelfServeUsage[], keyId: string): UsageFigures {
  let sum = ZERO_FIGURES;
  for (const read of reads) {
    for (const bucket of read.buckets) {
      for (const key of bucket.keys) if (key.selfServeKeyId === keyId) sum = add(sum, key);
    }
  }
  return sum;
}

/** Every key id that appears in the reads' buckets, in code-point order. */
export function keyIdsIn(reads: readonly RawSelfServeUsage[]): string[] {
  const ids = new Set<string>();
  for (const read of reads) {
    for (const bucket of read.buckets) for (const key of bucket.keys) ids.add(key.selfServeKeyId);
  }
  return [...ids].sort();
}

/** One key's figures per model over every bucket, ordered by model. */
export function keyModelFigures(
  reads: readonly RawSelfServeUsage[],
  keyId: string,
): RawSelfServeUsageModel[] {
  const byModel = new Map<string, UsageFigures>();
  for (const read of reads) {
    for (const bucket of read.buckets) {
      for (const key of bucket.keys) {
        if (key.selfServeKeyId !== keyId) continue;
        for (const m of key.models)
          byModel.set(m.model, add(byModel.get(m.model) ?? ZERO_FIGURES, m));
      }
    }
  }
  return [...byModel.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([model, f]) => ({ model, ...f }));
}

/** Every model's figures over the whole window, across keys, ordered by model. */
export function modelFigures(reads: readonly RawSelfServeUsage[]): RawSelfServeUsageModel[] {
  const byModel = new Map<string, UsageFigures>();
  for (const read of reads) {
    for (const bucket of read.buckets) {
      for (const key of bucket.keys) {
        for (const m of key.models)
          byModel.set(m.model, add(byModel.get(m.model) ?? ZERO_FIGURES, m));
      }
    }
  }
  return [...byModel.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([model, f]) => ({ model, ...f }));
}
