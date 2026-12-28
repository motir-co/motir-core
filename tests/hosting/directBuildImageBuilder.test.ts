// MOTIR-13493 — a directly built app's release image: one container per build on
// the fleet's fake, the hosting port's namespace, a registry that answers for the
// digest. Every ending tears the container down and gives its slot back, and
// nothing the container says is taken for a push the registry does not hold.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  fakeOrchestrator,
  OrchestratorApiError,
  OrchestratorNotConfiguredError,
} from '@motir/orchestrator';
import { db } from '@/lib/db';
import {
  DIRECT_BUILD_EXIT,
  DIRECT_BUILD_IMAGE_ENV_VAR,
  DIRECT_BUILD_TIMEOUT_SECONDS,
} from '@/lib/hosting/directBuildImage';
import {
  buildAndPushImage,
  type DirectBuildImageDeps,
} from '@/lib/hosting/directBuildImageBuilder';
import {
  DirectBuildImageFailedError,
  DirectBuildImageNoRoomError,
  type DirectBuildImageStage,
} from '@/lib/hosting/errors';
import { getHostingDeployPort, resetHostingFakes } from '@/lib/orchestrator/hosting';
import { fleetCeilingService } from '@/lib/services/fleetCeilingService';
import {
  connectBuiltApp,
  makeBuiltApp,
  type BuiltApp,
} from '../buildDirectly/directDeployFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

const COMMIT = 'c'.repeat(40);
const DIGEST = `sha256:${'d'.repeat(64)}`;
const BUILDER = `ghcr.io/motir-co/motir-direct-build@sha256:${'b'.repeat(64)}`;
const ARCHIVE = 'https://codeload.example.com/acme/app/legacy.tar.gz?token=short-lived';
const LOGIN = { registry: 'registry.example.com', username: 'AWS', password: 'push-only-login' };

let app: BuiltApp;
let clock: number;
/** What each poll does to the running container. */
let onPoll: (containerId: string) => void;
let inFlightWhileRunning: number[];

async function inFlight(): Promise<number> {
  return adminDb.fleetInFlightSlot.count({ where: { workload: 'direct_build_image' } });
}

const archiveUrl = vi.fn(async (..._args: [string, string, string, string]) => ARCHIVE);
const pushLogin = vi.fn(async () => LOGIN);
const imageDigest = vi.fn(async (): Promise<string | null> => DIGEST);
const ensureNamespace = vi.fn();

function deps(overrides: DirectBuildImageDeps = {}): DirectBuildImageDeps {
  return {
    hosting: () => ({
      ensurePushNamespace: (input) => {
        ensureNamespace(input);
        return getHostingDeployPort('serverless').ensurePushNamespace(input);
      },
    }),
    archiveUrlResolver: () => archiveUrl,
    pushLogin,
    imageDigest,
    now: () => new Date(clock),
    sleep: async (ms) => {
      clock += ms;
      inFlightWhileRunning.push(await inFlight());
      onPoll(fakeOrchestrator.provisioned.at(-1)!.id);
    },
    ...overrides,
  };
}

const build = (overrides?: DirectBuildImageDeps, commitSha = COMMIT) =>
  buildAndPushImage({ projectRepositoryId: app.repository.id, commitSha }, deps(overrides));

const endsWith = (exitCode: number | null) => (id: string) =>
  fakeOrchestrator.completeJob(id, { exitCode });

async function failure(run: Promise<unknown>): Promise<DirectBuildImageFailedError> {
  const error = await run.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(DirectBuildImageFailedError);
  return error as DirectBuildImageFailedError;
}

/** Nothing left behind: no live container, no slot. */
async function expectClean(teardowns: number): Promise<void> {
  expect(fakeOrchestrator.liveContainerIds()).toEqual([]);
  expect(fakeOrchestrator.teardowns).toHaveLength(teardowns);
  expect(await inFlight()).toBe(0);
}

beforeEach(async () => {
  await truncateAuthTables();
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv(DIRECT_BUILD_IMAGE_ENV_VAR, BUILDER);
  fakeOrchestrator.reset();
  resetHostingFakes();
  vi.clearAllMocks();
  clock = Date.now();
  inFlightWhileRunning = [];
  onPoll = endsWith(DIRECT_BUILD_EXIT.PUSHED);
  app = await makeBuiltApp('NOTES');
  await connectBuiltApp(app);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a commit that builds', () => {
  it('answers the namespace’s image at the commit, with the digest the registry holds', async () => {
    const { imageRepository } = await getHostingDeployPort('serverless').ensurePushNamespace({
      repositoryId: app.repository.id,
      kind: 'production',
    });
    await expect(build()).resolves.toEqual({ ref: `${imageRepository}:${COMMIT}`, digest: DIGEST });
    expect(ensureNamespace).toHaveBeenCalledExactlyOnceWith({
      repositoryId: app.repository.id,
      kind: 'production',
    });
    expect(imageDigest).toHaveBeenCalledExactlyOnceWith(imageRepository, COMMIT);
    expect(archiveUrl).toHaveBeenCalledExactlyOnceWith(
      '556677',
      'motir-projects',
      'notes-app',
      COMMIT,
    );
  });

  it('boots one pinned container whose environment holds the link, the login and nothing else', async () => {
    const { ref } = await build();
    expect(fakeOrchestrator.specs).toHaveLength(1);
    const [spec] = fakeOrchestrator.specs;
    expect(spec).toMatchObject({
      image: BUILDER,
      workload: 'direct_build_image',
      workspaceId: app.workspaceId,
      projectId: app.projectId,
      timeoutSeconds: DIRECT_BUILD_TIMEOUT_SECONDS,
    });
    expect(spec!.env).toEqual({
      SOURCE_URL: ARCHIVE,
      IMAGE_REF: ref,
      REGISTRY: LOGIN.registry,
      REGISTRY_USERNAME: LOGIN.username,
      REGISTRY_PASSWORD: LOGIN.password,
    });
  });

  it('holds one fleet slot while it runs, gives it back, and is costed on its own line', async () => {
    vi.stubEnv('MOTIR_CLOUD', 'true');
    let polls = 0;
    onPoll = (id) => {
      polls += 1;
      if (polls === 25) endsWith(DIRECT_BUILD_EXIT.PUSHED)(id);
    };
    await build();
    expect(new Set(inFlightWhileRunning)).toEqual(new Set([1]));
    await expectClean(1);
    expect(fakeOrchestrator.teardowns[0]!.reason).toBe('job_completed');
    const [usage, ...more] = await adminDb.ciContainerUsage.findMany();
    expect(more).toEqual([]);
    expect(usage).toMatchObject({ workload: 'image_build', projectId: app.projectId });
    expect(usage!.containerStoppedAt).not.toBeNull();
  });
});

describe('a call refused before a container is booted', () => {
  async function expectNothingAsked(run: Promise<unknown>, stage: DirectBuildImageStage) {
    expect((await failure(run)).stage).toBe(stage);
    expect(fakeOrchestrator.specs).toEqual([]);
    expect(pushLogin).not.toHaveBeenCalled();
    await expectClean(0);
  }

  it('refuses something that is not a commit, and a repository that does not exist', async () => {
    await expectNothingAsked(build({}, 'main'), 'repository');
    await expectNothingAsked(
      buildAndPushImage({ projectRepositoryId: 'missing', commitSha: COMMIT }, deps()),
      'repository',
    );
    expect(ensureNamespace).not.toHaveBeenCalled();
  });

  it('refuses a repository row with no repository behind it', async () => {
    await adminDb.projectRepo.update({
      where: { id: app.repository.id },
      data: { githubRepoId: null },
    });
    await expectNothingAsked(build(), 'repository');
  });

  it('refuses a repository hosted on another target', async () => {
    await adminDb.projectRepo.update({
      where: { id: app.repository.id },
      data: { hostingTarget: 'fly' },
    });
    await expectNothingAsked(build(), 'repository');
    expect(ensureNamespace).not.toHaveBeenCalled();
  });

  it('refuses a host that serves no archive link', async () => {
    const archiveUrlResolver = () => {
      throw new Error('unsupported');
    };
    await expectNothingAsked(build({ archiveUrlResolver }), 'source');
    expect(ensureNamespace).not.toHaveBeenCalled();
  });

  it.each([
    ['unset', ''],
    ['a tag', 'ghcr.io/motir-co/motir-direct-build:latest'],
  ])('refuses a builder image that is %s', async (_name, image) => {
    vi.stubEnv(DIRECT_BUILD_IMAGE_ENV_VAR, image);
    await expectNothingAsked(build(), 'container');
  });

  it('refuses a fleet with no price for the container', async () => {
    vi.stubEnv('FLY_FLEET_REGION', 'xx-nowhere');
    await expectNothingAsked(build(), 'container');
  });

  it('reports a namespace that could not be ensured', async () => {
    const hosting = () => ({
      ensurePushNamespace: async () => {
        throw new OrchestratorApiError('aws', 403, 'AccessDenied');
      },
    });
    await expectNothingAsked(build({ hosting }), 'namespace');
  });

  it('mints no login without Motir’s own configured identity', async () => {
    // The real login: no management role configured, so nothing may stand in for it.
    vi.stubEnv(
      'MOTIR_HOSTING_AWS_SERVERLESS_ROLE_ARN',
      'arn:aws:iam::212859366014:role/motir-hosting-serverless-deploy',
    );
    vi.stubEnv('AWS_ORG_ADMIN_ROLE_ARN', '');
    vi.stubEnv('AWS_PROFILE', 'operator');
    const { pushLogin: _injected, ...real } = deps();
    const error = await failure(
      buildAndPushImage({ projectRepositoryId: app.repository.id, commitSha: COMMIT }, real),
    );
    expect(error.stage).toBe('credential');
    expect(error.cause).toMatchObject({ name: 'OrchestratorNotConfiguredError' });
    expect(fakeOrchestrator.specs).toEqual([]);
    expect(await inFlight()).toBe(0);
  });
});

describe('a container that does not push', () => {
  it.each<[string, number | null, DirectBuildImageStage]>([
    ['the source could not be fetched', DIRECT_BUILD_EXIT.FETCH, 'source'],
    ['the image did not build', DIRECT_BUILD_EXIT.BUILD, 'container'],
    ['the push failed', DIRECT_BUILD_EXIT.PUSH, 'push'],
    ['the registry refused the login', DIRECT_BUILD_EXIT.CREDENTIAL_REFUSED, 'credential'],
    ['it was misconfigured', DIRECT_BUILD_EXIT.CONFIG, 'container'],
    ['it was killed', 137, 'container'],
    ['no exit code is known', null, 'container'],
  ])('%s', async (_name, exitCode, stage) => {
    onPoll = endsWith(exitCode);
    const error = await failure(build());
    expect(error.stage).toBe(stage);
    expect(error.message).not.toContain(LOGIN.password);
    if (exitCode !== null) expect(error.detail).toContain(`exit ${exitCode}`);
    expect(imageDigest).not.toHaveBeenCalled();
    await expectClean(1);
  });

  it('is stopped when it runs past its time', async () => {
    fakeOrchestrator.setBootBehaviour('hang');
    onPoll = () => {
      clock += 60_000;
    };
    expect((await failure(build())).stage).toBe('container');
    expect(fakeOrchestrator.teardowns[0]!.reason).toBe('job_timed_out');
    await expectClean(1);
  });

  it('is stopped when it never starts, and when it ends before it was seen running', async () => {
    fakeOrchestrator.setBootBehaviour('never_start');
    onPoll = () => {};
    expect((await failure(build())).detail).toContain('never started');
    onPoll = endsWith(null);
    expect((await failure(build())).detail).toContain('never started');
    expect(fakeOrchestrator.teardowns.map((t) => t.reason)).toEqual([
      'provision_failed',
      'provision_failed',
    ]);
    await expectClean(2);
  });

  it('is stopped when it can no longer be read', async () => {
    onPoll = () => {};
    const describe_ = vi
      .spyOn(fakeOrchestrator, 'describe')
      .mockRejectedValue(new OrchestratorApiError('fake', 502, 'down'));
    expect((await failure(build())).detail).toContain('could not be read');
    expect(describe_.mock.calls.length).toBeLessThan(10);
    await expectClean(1);
  });

  it('keeps its slot when it could not be torn down, because it may still be running', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    onPoll = (id) => {
      endsWith(DIRECT_BUILD_EXIT.PUSHED)(id);
      fakeOrchestrator.failNextTeardown();
    };
    await expect(build()).resolves.toMatchObject({ digest: DIGEST });
    expect(await inFlight()).toBe(1);
  });
});

describe('a boot that fails', () => {
  it('gives the slot back when the fleet refuses the container', async () => {
    fakeOrchestrator.failNextProvision();
    expect((await failure(build())).stage).toBe('container');
    await expectClean(0);
  });

  it('boots nothing when the commit has no archive link', async () => {
    archiveUrl.mockRejectedValueOnce(new Error(`404 for ${ARCHIVE}`));
    const error = await failure(build());
    expect(error.stage).toBe('source');
    expect(error.message).not.toContain('short-lived');
    expect(fakeOrchestrator.specs).toEqual([]);
    await expectClean(0);
  });

  it('boots nothing when the fleet has no room', async () => {
    vi.stubEnv('MOTIR_FLEET_MAX_IN_FLIGHT', '0');
    const error = await failure(build());
    expect(error).toMatchObject({ stage: 'container' });
    expect(error).toBeInstanceOf(DirectBuildImageNoRoomError);
    expect(error.detail).toContain('no room on the fleet');
    expect(fakeOrchestrator.specs).toEqual([]);
  });
});

describe('a slot or a boot that waiting would not change', () => {
  it('is a failed build when the organisation may not run it', async () => {
    vi.spyOn(fleetCeilingService, 'reserve').mockResolvedValueOnce({
      outcome: 'deferred',
      reason: 'ai_plan_required',
      detail: 'no plan',
    });
    const error = await failure(build());
    expect(error).not.toBeInstanceOf(DirectBuildImageNoRoomError);
    expect(error.detail).toBe('no slot on the fleet (ai_plan_required)');
  });

  it('is a failed build when the fleet is not configured, and no room when it is down', async () => {
    const boot = vi.spyOn(fakeOrchestrator, 'provision');
    boot.mockRejectedValueOnce(new OrchestratorNotConfiguredError('no fleet'));
    expect(await failure(build())).not.toBeInstanceOf(DirectBuildImageNoRoomError);
    boot.mockRejectedValueOnce(new OrchestratorApiError('fly', 503, 'down'));
    expect(await failure(build())).toBeInstanceOf(DirectBuildImageNoRoomError);
    expect(await inFlight()).toBe(0);
  });
});

describe('what the registry says', () => {
  it('is no image at the tag, whatever the exit code was', async () => {
    imageDigest.mockResolvedValueOnce(null);
    expect((await failure(build())).stage).toBe('push');
    await expectClean(1);
  });

  it('cannot be read', async () => {
    imageDigest.mockRejectedValueOnce(new OrchestratorApiError('aws', 403, 'AccessDenied'));
    expect((await failure(build())).stage).toBe('digest');
    await expectClean(1);
  });
});
