import {
  AwsManagementApiError,
  awsManagementCredentials,
  createAwsManagementApi,
  type AwsManagementApi,
  type FleetWorkloadKind,
} from '@motir/orchestrator';
import type { FleetShard, Prisma } from '@/generated/prisma/client';
import { LiveQuotaReadFailedError } from '@/lib/ciFleet/errors';
import type { FleetShardLimitSource } from '@/lib/dto/fleetShard';
import { fleetKindOnPool } from '@/lib/ciFleet/shardTargets';
import { FLEET_WORKLOAD_KINDS } from '@/lib/ciFleet/workloads';
import { SPOT_FLEET_QUOTA_CODE } from '@/lib/ciFleet/quotaCodes';
import { fleetShardRepository } from '@/lib/repositories/fleetShardRepository';
import { withSystemContext } from '@/lib/workspaces/context';

// THE LIVE GRANTED vCPU QUOTA (Story MOTIR-9362 · MOTIR-9458). Add-shard reads an
// account's `L-1216C47A` once, at creation; a raise AWS grants later never
// reached the row, so the 70% reading compared use against a stale number. This
// re-reads it on every growth pass for every SHARED (`primary`), `active` AWS
// account of the kinds switched to their pool — and for each such kind's AWS
// spares that are not disabled, whose readiness is measured against the same
// figure (MOTIR-11233) — and writes it only when AWS's answer differs from the
// row.
//
// ⚠️ A read that fails is a typed failure, never a fallback: the stored value and
// no default stand in for what AWS says, so growth can neither trigger nor be
// suppressed on a guess. The member session lives in memory for the read only.
// No schedule of its own — the per-pass job (MOTIR-9462) calls it first.

/** How many accounts are read at once. */
const READ_CONCURRENCY = 8;

export type LiveQuotaReading =
  | {
      shardId: string;
      fleetKind: FleetWorkloadKind;
      granted: number;
      changed: boolean;
      /** The account's Spot quota as AWS answered it, or null when that read
       *  failed — which never fails the On-Demand reading (MOTIR-12896). */
      spotGranted: number | null;
    }
  | { shardId: string; fleetKind: FleetWorkloadKind; failure: LiveQuotaReadFailedError };

export interface FleetShardQuotaDeps {
  /** The management API, from this deployment's management credential. */
  management(): AwsManagementApi;
  /** Is the kind switched to its AWS pool? */
  onPool(kind: FleetWorkloadKind): Promise<boolean>;
  now(): Date;
}

/** The management API from this deployment's management credential — the
 *  default seam of every pool service that reaches AWS. */
export function fleetManagementApi(): AwsManagementApi {
  return createAwsManagementApi(awsManagementCredentials(process.env));
}

const defaultDeps: FleetShardQuotaDeps = {
  management: fleetManagementApi,
  onPool: fleetKindOnPool,
  now: () => new Date(),
};

/** AWS's error code, or the error's class name — never a free-text message,
 *  which could quote what a call was given. */
export function awsReasonOf(err: unknown): string {
  if (err instanceof AwsManagementApiError) return err.awsCode;
  if (err instanceof Error) return err.name;
  return 'UnknownError';
}

async function inBatches<T, R>(items: T[], size: number, run: (item: T) => Promise<R>) {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(...(await Promise.all(items.slice(i, i + size).map(run))));
  }
  return out;
}

/**
 * Write an account's granted vCPU quota only when it differs, keeping the other
 * three limits and their sources (`setLimits` would null them). Re-read in the
 * write's transaction, so a concurrent change of another limit is not
 * overwritten. `provider_read` for a live read; `raised` for an approved raise
 * (MOTIR-9459). Answers whether the row changed.
 */
export async function recordGrantedVcpuQuota(
  shardId: string,
  granted: number,
  source: Extract<FleetShardLimitSource, 'provider_read' | 'raised'>,
  at: Date,
): Promise<boolean> {
  return withSystemContext(async (tx) => {
    const row = await fleetShardRepository.findById(shardId, tx);
    if (!row || row.vcpuQuota === granted) return false;
    const limitsSource =
      row.limitsSource && typeof row.limitsSource === 'object' && !Array.isArray(row.limitsSource)
        ? (row.limitsSource as Record<string, unknown>)
        : {};
    await fleetShardRepository.updateLimits(
      shardId,
      {
        vcpuQuota: granted,
        machineLimit: row.machineLimit,
        githubRegistrationsPer5Min: row.githubRegistrationsPer5Min,
        githubApiPerHour: row.githubApiPerHour,
      },
      { ...limitsSource, vcpuQuota: source },
      at,
      tx,
    );
    return true;
  });
}

/**
 * Write an account's granted EC2 Spot vCPU quota only when it differs
 * (MOTIR-12896). Re-read in the write's transaction. Answers whether the row
 * changed.
 */
export async function recordGrantedSpotQuota(shardId: string, granted: number): Promise<boolean> {
  return withSystemContext(async (tx) => {
    const row = await fleetShardRepository.findById(shardId, tx);
    if (!row || row.vcpuSpotQuota === granted) return false;
    await fleetShardRepository.updateSpotQuota(shardId, granted, tx);
    return true;
  });
}

/**
 * The accounts of one kind whose granted quota is read each pass: the shared
 * (`primary`), `active` AWS accounts, then the kind's AWS spares that are not
 * disabled (MOTIR-11233). A spare is read because its readiness is measured
 * against its granted quota: a raise AWS closed without approving can still
 * have applied an increase, and nothing else would ever correct the row.
 */
async function accountsToRead(
  fleetKind: FleetWorkloadKind,
  tx: Prisma.TransactionClient,
): Promise<FleetShard[]> {
  const shared = await fleetShardRepository.listByRole(
    'primary',
    { fleetKind, state: 'active', provider: 'aws' },
    tx,
  );
  const spares = await fleetShardRepository.listSparesForKind(fleetKind, tx);
  return [...shared, ...spares.filter((spare) => spare.provider === 'aws')];
}

export const fleetShardQuotaService = {
  /**
   * Read the live granted `L-1216C47A` of every shared, active AWS account and
   * every AWS spare not disabled, of `kind` (or of every kind) switched to its
   * pool, and write each to its row
   * only when it changed. One reading per account; one account's failure never
   * stops the others.
   */
  async refreshLiveGrantedQuotas(
    kind?: FleetWorkloadKind,
    deps: FleetShardQuotaDeps = defaultDeps,
  ): Promise<LiveQuotaReading[]> {
    const kinds: FleetWorkloadKind[] = [];
    for (const candidate of kind ? [kind] : FLEET_WORKLOAD_KINDS) {
      if (await deps.onPool(candidate)) kinds.push(candidate);
    }
    if (kinds.length === 0) return [];

    const shards: FleetShard[] = [];
    for (const fleetKind of kinds) {
      shards.push(...(await withSystemContext((tx) => accountsToRead(fleetKind, tx))));
    }
    if (shards.length === 0) return [];

    let management: AwsManagementApi | null = null;
    let managementFailure: unknown = null;
    try {
      management = deps.management();
    } catch (err) {
      managementFailure = err;
    }

    return inBatches(shards, READ_CONCURRENCY, async (shard): Promise<LiveQuotaReading> => {
      const fleetKind = shard.fleetKind as FleetWorkloadKind;
      const fail = (reason: string): LiveQuotaReading => ({
        shardId: shard.id,
        fleetKind,
        failure: new LiveQuotaReadFailedError(shard.id, shard.name, reason),
      });
      if (!management) return fail(awsReasonOf(managementFailure));
      // The row's CHECK requires both on an aws account; kept total regardless.
      if (!shard.awsAccountId || !shard.awsRegion) return fail('MissingAwsLocation');
      let granted: number;
      let session: Awaited<ReturnType<AwsManagementApi['assumeMemberRole']>>;
      try {
        session = await management.assumeMemberRole(shard.awsAccountId);
        granted = await management.readVcpuQuota(session, shard.awsRegion);
      } catch (err) {
        return fail(awsReasonOf(err));
      }
      const changed = await recordGrantedVcpuQuota(shard.id, granted, 'provider_read', deps.now());
      // The Spot quota is read and stored beside it. Its own failure is not the
      // account's: the On-Demand reading above already stands, and the row keeps
      // its last Spot figure until the next pass (MOTIR-12896).
      let spotGranted: number | null = null;
      try {
        spotGranted = await management.readVcpuQuota(
          session,
          shard.awsRegion,
          SPOT_FLEET_QUOTA_CODE,
        );
        await recordGrantedSpotQuota(shard.id, spotGranted);
      } catch (err) {
        spotGranted = null;
        console.warn('[fleetShardQuota] the Spot quota read failed; the On-Demand reading stands', {
          shardId: shard.id,
          reason: awsReasonOf(err),
        });
      }
      return { shardId: shard.id, fleetKind, granted, changed, spotGranted };
    });
  },
};
