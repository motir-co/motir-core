// MOTIR-13510 — a directly built app's image is built on the AWS fleet, as
// production has it: no Fly setting, the CI runner's switch on `aws`, and the real
// AWS adapter over an in-memory EC2. The build lands on a CI runner account, an
// account that refuses it is left for the next, and a finished build is judged by
// the registry, because EC2 keeps no exit code.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ec2Api, Ec2Instance } from '@motir/orchestrator';
import type { FleetShard } from '@/generated/prisma/client';
import { INSTALL_FLEET_SHARD_ID, INSTALL_FLEET_TAG } from '@/lib/ciFleet/installFleet';
import { db } from '@/lib/db';
import { DIRECT_BUILD_EXIT, DIRECT_BUILD_IMAGE_ENV_VAR } from '@/lib/hosting/directBuildImage';
import {
  buildAndPushImage,
  type DirectBuildImageDeps,
} from '@/lib/hosting/directBuildImageBuilder';
import {
  DirectBuildImageNoRoomError,
  type DirectBuildImageFailedError,
} from '@/lib/hosting/errors';
import type { HostingManifest } from '@/lib/hosting/manifest';
import { directDeploy } from '@/lib/jobs/definitions/directDeploy';
import { jobServices } from '@/lib/jobs/services';
import { setAwsEc2OverrideForTests } from '@/lib/orchestrator';
import { resetDatabaseFakes } from '@/lib/orchestrator/database';
import { resetHostingFakes } from '@/lib/orchestrator/hosting';
import { directBuildDeployService } from '@/lib/services/directBuildDeployService';
import { directBuildReleaseService } from '@/lib/services/directBuildReleaseService';
import { fleetShardOrchestratorService } from '@/lib/services/fleetShardOrchestratorService';
import {
  connectBuiltApp,
  makeBuiltApp,
  type BuiltApp,
} from '../buildDirectly/directDeployFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// The EC2 fake throws the package SOURCE's `Ec2ApiError`, which the adapter tells
// by `instanceof`, so the package resolves to its source here.
const paths = vi.hoisted(() => ({
  orchestratorSource: '../../packages/orchestrator/src/index',
  ec2Fake: '../../packages/orchestrator/test/contract/awsEc2Fake',
}));
vi.mock('@motir/orchestrator', async () => import(/* @vite-ignore */ paths.orchestratorSource));

interface Ec2Fake extends Ec2Api {
  readonly instances: ReadonlyMap<string, Ec2Instance>;
  readonly consoles: Map<string, string>;
  readonly userData: ReadonlyMap<string, string>;
  seedShardNetwork(shardTag: string, zones?: readonly string[]): unknown;
  setState(instanceId: string, state: string): void;
  failNext(method: keyof Ec2Api, code?: string, httpStatus?: number): void;
  liveInstanceIds(): string[];
}

const COMMIT = 'c'.repeat(40);
const DIGEST = `sha256:${'d'.repeat(64)}`;
const BUILDER = `ghcr.io/motir-co/motir-direct-build@sha256:${'b'.repeat(64)}`;

let AwsEc2Fake: new () => Ec2Fake;
let app: BuiltApp;
let clock: number;
/** Each account's EC2, by account id. */
let ec2s: Map<string, Ec2Fake>;
/** What each sleep of the builder does to the world. */
let onSleep: () => void;
let slotShards: Set<string | null>;
const imageDigest = vi.fn(async (): Promise<string | null> => DIGEST);

const report = (exit: number) =>
  `[motir-runner-exit] boot mode image-build ended (result=exit-code exited=${exit}); powering off\n`;

async function account(name: string, machineLimit: number): Promise<FleetShard> {
  const row = await adminDb.fleetShard.create({
    data: {
      name,
      fleetKind: 'ci_runner',
      provider: 'aws',
      state: 'active',
      githubOrg: 'motir-projects',
      githubInstallationId: '556677',
      awsAccountId: String(100_000_000_000 + ec2s.size),
      awsRegion: 'us-east-1',
      credentialRef: `FLEET_SHARD_${name.toUpperCase()}`,
      machineLimit,
    },
  });
  addEc2(row.id, name);
  return row;
}

function addEc2(id: string, tag: string): Ec2Fake {
  const ec2 = new AwsEc2Fake();
  ec2.seedShardNetwork(tag);
  ec2s.set(id, ec2);
  return ec2;
}

const launched = () =>
  [...ec2s].flatMap(([shard, ec2]) => [...ec2.instances.keys()].map((id) => ({ shard, ec2, id })));

/** The one VM ends, reporting `exit` on its console, or nothing. */
function end(exit?: number): void {
  const [vm] = launched();
  if (vm!.ec2.liveInstanceIds().length === 0) return;
  if (exit !== undefined) vm!.ec2.consoles.set(vm!.id, report(exit));
  vm!.ec2.setState(vm!.id, 'terminated');
}

const deps: DirectBuildImageDeps = {
  archiveUrlResolver: () => async () => 'https://codeload.example.com/a.tgz?token=short%20lived',
  pushLogin: async () => ({
    registry: 'registry.example.com',
    username: 'AWS',
    password: 'push-only',
  }),
  imageDigest,
  now: () => new Date(clock),
  sleep: async (ms) => {
    clock += ms;
    const slots = await adminDb.fleetInFlightSlot.findMany();
    for (const slot of slots) slotShards.add(slot.fleetShardId);
    onSleep();
  },
};
const build = () =>
  buildAndPushImage({ projectRepositoryId: app.repository.id, commitSha: COMMIT }, deps);
const failure = async () =>
  (await build().then(
    () => null,
    (e: unknown) => e,
  )) as DirectBuildImageFailedError;

async function expectClean(): Promise<void> {
  for (const { ec2 } of launched()) expect(ec2.liveInstanceIds()).toEqual([]);
  expect(await adminDb.fleetInFlightSlot.count()).toBe(0);
}

beforeEach(async () => {
  ({ AwsEc2Fake } = (await import(/* @vite-ignore */ paths.ec2Fake)) as {
    AwsEc2Fake: new () => Ec2Fake;
  });
  await truncateAuthTables();
  await adminDb.fleetInFlightSlot.deleteMany({});
  await adminDb.fleetShard.deleteMany({});
  fleetShardOrchestratorService.resetCache();
  resetHostingFakes();
  ec2s = new Map();
  setAwsEc2OverrideForTests((shard) => ec2s.get(shard.id)!);
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv('MOTIR_FLEET_CI_RUNNER_PROVIDER', 'aws');
  vi.stubEnv('FLY_FLEET_APP', '');
  vi.stubEnv('FLY_FLEET_API_TOKEN', '');
  vi.stubEnv(DIRECT_BUILD_IMAGE_ENV_VAR, BUILDER);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  imageDigest.mockClear();
  clock = Date.now();
  slotShards = new Set();
  onSleep = () => end();
  app = await makeBuiltApp('NOTES');
  await connectBuiltApp(app);
});

afterEach(async () => {
  setAwsEc2OverrideForTests(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await adminDb.fleetInFlightSlot.deleteMany({});
  await adminDb.fleetShard.deleteMany({});
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a build on the CI runner’s pool', () => {
  it('boots one image-build VM on the account, on its slot, and answers the registry’s digest', async () => {
    vi.stubEnv('MOTIR_CLOUD', 'true');
    const pool = await account('ci-a', 5);
    await expect(build()).resolves.toMatchObject({ digest: DIGEST });
    const [vm, ...more] = launched();
    expect(more).toEqual([]);
    expect(vm!.shard).toBe(pool.id);
    expect(vm!.ec2.userData.get(vm!.id)).toContain(
      `MOTIR_BOOT_MODE=image-build\nMOTIR_CONTAINER_IMAGE=${BUILDER}\n`,
    );
    expect(slotShards).toEqual(new Set([pool.id]));
    await expectClean();
    const usage = await adminDb.ciContainerUsage.findFirstOrThrow({
      where: { projectId: app.projectId },
    });
    expect(usage).toMatchObject({
      workload: 'image_build',
      containerProvider: 'aws',
      containerRegion: 'us-east-1',
    });
  });

  it('moves to the next account when one is out of capacity', async () => {
    const full = await account('ci-full', 50);
    const next = await account('ci-next', 5);
    ec2s.get(full.id)!.failNext('runInstances', 'VcpuLimitExceeded', 400);
    await expect(build()).resolves.toMatchObject({ digest: DIGEST });
    expect(launched().map((vm) => vm.shard)).toEqual([next.id]);
    expect(slotShards).toEqual(new Set([next.id]));
    const row = await adminDb.fleetShard.findUniqueOrThrow({ where: { id: full.id } });
    expect(row.admissionPausedReason).toBe('capacity_refused');
    await expectClean();
  });

  it('gives its slot back when every account refuses, and when none has room', async () => {
    const only = await account('ci-only', 5);
    ec2s.get(only.id)!.failNext('runInstances', 'VcpuLimitExceeded', 400);
    const refused = await failure();
    expect(refused).toBeInstanceOf(DirectBuildImageNoRoomError);
    expect(refused.detail).toBe('no room on the fleet (shard_capacity)');
    await expectClean();
    // Paused by that refusal.
    expect(await failure()).toBeInstanceOf(DirectBuildImageNoRoomError);
    expect(launched()).toEqual([]);
  });

  it('does not move for a fault that is the build’s own', async () => {
    const first = await account('ci-first', 50);
    await account('ci-second', 5);
    ec2s.get(first.id)!.failNext('runInstances', 'InvalidParameterValue', 400);
    const fault = await failure();
    expect(fault.stage).toBe('container');
    expect(fault).not.toBeInstanceOf(DirectBuildImageNoRoomError);
    expect(launched()).toEqual([]);
    await expectClean();
  });
});

describe('a deploy whose build finds the pool full', () => {
  const MANIFEST: HostingManifest = {
    schemaVersion: 1,
    targets: ['serverless'],
    port: 3000,
    healthCheck: { path: '/api/health' },
    startCommand: 'node server.js',
    buildCommand: 'pnpm build',
    requires: { websockets: false, backgroundWork: false },
    database: { kind: 'none' },
  };

  it('goes online by itself once a slot frees, with no retry pressed', async () => {
    vi.stubEnv('ENVIRONMENT_CONFIG_ENCRYPTION_KEY', 'cd'.repeat(32));
    vi.stubEnv('MOTIR_PUBLIC_TENANT_DOMAIN', 'motir.site');
    resetDatabaseFakes();
    await adminDb.projectRepo.update({
      where: { id: app.repository.id },
      data: { seedSource: 'initialised', state: 'created', hostingSize: 'small' },
    });
    const pool = await account('ci-a', 1);
    // The account's one place is taken by another organisation's machine.
    await adminDb.fleetInFlightSlot.create({
      data: {
        workload: 'direct_build_image',
        ref: 'someone-else',
        organizationId: 'org-other',
        fleetShardId: pool.id,
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const deploy = await directBuildDeployService.requestDeploy(
      app.repository,
      COMMIT,
      app.ownerId,
    );
    const carry = directBuildReleaseService.carryDeployOnline;
    vi.spyOn(directBuildReleaseService, 'carryDeployOnline').mockImplementation((input) =>
      carry(input, {
        buildAndPushImage: (commit) => buildAndPushImage(commit, deps),
        readManifest: async () => MANIFEST,
      }),
    );
    const states: string[] = [];
    const ctx = {
      event: { data: { workspaceId: app.workspaceId, deployId: deploy.id, idempotencyKey: 'k' } },
      step: {
        run: (_id: string, fn: () => unknown) => fn(),
        sleep: async () => {
          states.push((await adminDb.directDeploy.findFirstOrThrow()).state);
          expect(launched()).toEqual([]);
          if (states.length === 2) await adminDb.fleetInFlightSlot.deleteMany({});
        },
      },
    };

    const result = await (
      directDeploy.handler as unknown as (c: typeof ctx, s: typeof jobServices) => Promise<unknown>
    )(ctx, jobServices);

    expect(result).toEqual({ outcome: 'online', reason: null, state: 'online' });
    expect(states).toEqual(['going_online', 'going_online']);
    expect(launched().map((vm) => vm.shard)).toEqual([pool.id]);
    await expectClean();
  });
});

describe('a build that pushed nothing', () => {
  beforeEach(async () => {
    await account('ci-a', 5);
    imageDigest.mockResolvedValue(null);
  });
  afterEach(() => {
    imageDigest.mockResolvedValue(DIGEST);
  });

  it('is named by the exit code its VM reported', async () => {
    onSleep = () => end(DIRECT_BUILD_EXIT.FETCH);
    expect(await failure()).toMatchObject({ stage: 'source', detail: 'exit 20 (FETCH)' });
    await expectClean();
  });

  it('is named by a console EC2 posts only after the VM is gone', async () => {
    let sleeps = 0;
    onSleep = () => {
      end();
      sleeps += 1;
      const [vm] = launched();
      if (sleeps === 5) vm!.ec2.consoles.set(vm!.id, report(DIRECT_BUILD_EXIT.CREDENTIAL_REFUSED));
    };
    expect((await failure()).stage).toBe('credential');
    // The slot was not held while the console was waited for.
    expect(await adminDb.fleetInFlightSlot.count()).toBe(0);
  });

  it('is still a failure when the console never says, and the wait ends', async () => {
    const before = clock;
    expect((await failure()).detail).toContain('with no exit code');
    expect(clock - before).toBeLessThan(6 * 60_000);
  });

  it('is a push that did not land when its VM claims it pushed', async () => {
    let sleeps = 0;
    onSleep = () => {
      end();
      sleeps += 1;
      const [vm] = launched();
      if (sleeps === 3) vm!.ec2.consoles.set(vm!.id, report(DIRECT_BUILD_EXIT.PUSHED));
    };
    expect((await failure()).stage).toBe('push');
  });
});

describe('the install fleet', () => {
  beforeEach(() => {
    vi.stubEnv('MOTIR_INSTALL_FLEET_KINDS', 'ci_runner');
    vi.stubEnv('MOTIR_INSTALL_FLEET_SUBNET_IDS', `subnet-${INSTALL_FLEET_TAG}-us-east-1a`);
    vi.stubEnv('MOTIR_INSTALL_FLEET_SECURITY_GROUP_ID', `sg-${INSTALL_FLEET_TAG}`);
    vi.stubEnv('MOTIR_INSTALL_FLEET_INSTANCE_PROFILE_ARN', 'arn:aws:iam::1:instance-profile/x');
    vi.stubEnv('MOTIR_INSTALL_FLEET_REGION', 'us-east-1');
    addEc2(INSTALL_FLEET_SHARD_ID, INSTALL_FLEET_TAG);
  });

  it('takes the build of an install’s own organisation where it takes its CI', async () => {
    await expect(build()).resolves.toMatchObject({ digest: DIGEST });
    expect(launched().map((vm) => vm.shard)).toEqual([INSTALL_FLEET_SHARD_ID]);
    expect(slotShards).toEqual(new Set([null]));
    await expectClean();
  });

  it('has no other account to move to', async () => {
    await account('ci-a', 5);
    ec2s.get(INSTALL_FLEET_SHARD_ID)!.failNext('runInstances', 'VcpuLimitExceeded', 400);
    const refused = await failure();
    expect(refused).toBeInstanceOf(DirectBuildImageNoRoomError);
    expect(refused.detail).toBe('no room on the fleet (capacity_refused)');
    expect(launched()).toEqual([]);
    await expectClean();
  });
});
