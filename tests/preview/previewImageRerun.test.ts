import { generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { previewEffect, previewStart } from '@/lib/jobs/definitions/previewLifecycle';
import { resetDatabaseFakes } from '@/lib/orchestrator/database';
import { getHostingDeployPort, resetHostingFakes } from '@/lib/orchestrator/hosting';
import { knownFailureReason } from '@/lib/preview/failureReason';
import { PREVIEW_IMAGE_WORKFLOW_PATH } from '@/lib/preview/lifecycleEvents';
import { hostingTenantAccountService } from '@/lib/services/hostingTenantAccountService';
import { previewLifecycleService } from '@/lib/services/previewLifecycleService';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { tenantNetworkSweepService } from '@/lib/services/tenantNetworkSweepService';
import { makeWorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { captureJobEvents, JobTestEngine, type CapturedJobEvent } from '../helpers/jobs';

// THE IMAGE RUN THAT FOUND NO NETWORK (MOTIR-13742), over real Postgres: an AWS
// account's idle network was removed, so the first preview-image run after it
// fails, and Motir runs it again once the network is back. The deploy port is the
// orchestrator's fake, whose push namespace takes the network's return with it as
// the AWS adapter does; GitHub is `fetch`, serving ONE workflow run whose attempts
// start and end as each test says. An account that never had a network is the same
// case (MOTIR-13775).

const ORG = 'motir-projects';
const REPO = 'acme-web';
const SHA = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const RUN_ID = 7001;
const MIN = 60_000;
/** The network goes a day before the pull request; times are minutes from T0. */
const T0 = new Date('2026-12-29T10:00:00Z').getTime();
const at = (minutes: number) => new Date(T0 + minutes * MIN);

interface Run {
  status: string;
  conclusion: string | null;
  startedAt: Date;
}
let run: Run | null;
let rerunStatus: number;
let reruns: number;
let statuses: string[];
/** How many status posts GitHub refuses, from now. */
let refusedStatuses: number;
let jobs: { events: CapturedJobEvent[]; restore: () => void };
let readyAt: Date;
let organizationId: string;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function installGitHub(): void {
  let deployment = 700;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes('/access_tokens')) {
        return json(200, {
          token: 'ghs_t',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      const path = url.replace(`https://api.github.com/repos/${ORG}/${REPO}`, '');
      if (path === '/deployments') return json(201, { id: (deployment += 1) });
      if (path.endsWith('/statuses')) {
        if (refusedStatuses > 0) {
          refusedStatuses -= 1;
          return json(502, { message: 'Bad Gateway' });
        }
        statuses.push(JSON.parse(String(init?.body)).state);
        return json(201, { id: 1 });
      }
      if (path === `/actions/runs/${RUN_ID}/rerun-failed-jobs`) {
        if (rerunStatus !== 201) return json(rerunStatus, { message: 'no' });
        reruns += 1;
        run = { status: 'in_progress', conclusion: null, startedAt: at(21) };
        return new Response(null, { status: 201 });
      }
      if (path === `/actions/runs/${RUN_ID}`) {
        if (!run) return json(404, {});
        return json(200, {
          status: run.status,
          conclusion: run.conclusion,
          run_attempt: 1,
          run_started_at: run.startedAt.toISOString(),
        });
      }
      if (path.startsWith('/contents/')) {
        const manifest = {
          schemaVersion: 1,
          targets: ['aws'],
          port: 3000,
          healthCheck: { path: '/' },
          startCommand: 'node server.js',
          buildCommand: 'pnpm build',
          requires: { websockets: false, backgroundWork: false },
          database: { kind: 'none' },
        };
        return json(200, {
          type: 'file',
          content: Buffer.from(JSON.stringify(manifest)).toString('base64'),
        });
      }
      if (/^\/pulls\/\d+$/.test(path)) return json(200, { state: 'open' });
      throw new Error(`unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
    }),
  );
}

const delivery = {
  repository: { id: 9001, name: REPO, owner: { login: ORG } },
  installation: { id: 556677 },
};

const push = (action: string, sha = SHA) =>
  previewLifecycleService.onPullRequest({
    action,
    number: 7,
    pull_request: { number: 7, head: { sha } },
    ...delivery,
  });

/** The run's latest attempt ends, and GitHub delivers it. */
function ends(conclusion: string, startedAt: Date, over: Record<string, unknown> = {}) {
  run = { status: 'completed', conclusion, startedAt };
  return previewLifecycleService.onImageRun({
    action: 'completed',
    workflow_run: {
      id: RUN_ID,
      path: PREVIEW_IMAGE_WORKFLOW_PATH,
      event: 'pull_request',
      head_sha: SHA,
      pull_requests: [{ number: 7 }],
      conclusion,
      run_started_at: startedAt.toISOString(),
      ...over,
    },
    ...delivery,
  });
}

const preview = () => adminDb.previewDeployment.findFirstOrThrow();
let drained = 0;

/** Run every job enqueued since the last drain, and the ones those jobs enqueue. */
async function drain(): Promise<void> {
  while (drained < jobs.events.length) {
    const event = jobs.events[drained]!;
    drained += 1;
    const fn = event.name === 'preview/start.requested' ? previewStart : previewEffect;
    const outcome = await new JobTestEngine({ function: fn, events: [event] }).execute();
    if (outcome.error) throw outcome.error;
  }
}

async function repository(target: 'aws' | 'fly' = 'aws', removed = true): Promise<void> {
  const fx = await makeWorkItemFixture();
  organizationId = fx.workspace.organizationId;
  const installation = await adminDb.githubInstallation.create({
    data: {
      installationId: '556677',
      workspaceId: null,
      accountLogin: ORG,
      accountType: 'Organization',
    },
  });
  const mirror = await adminDb.githubRepo.create({
    data: {
      installationId: installation.id,
      workspaceId: fx.workspaceId,
      organizationId,
      repoId: '9001',
      owner: ORG,
      name: REPO,
      defaultBranch: 'main',
      archived: false,
    },
  });
  const row = await projectRepoSetService.addRow(fx.projectId, { role: 'web', name: REPO }, fx.ctx);
  await projectRepoSetService.markCreating(row.id, fx.ctx);
  await projectRepoSetService.attachRealizedRepo(row.id, mirror.id, fx.ctx);
  await projectRepoSetService.setHosting(row.id, { target, useCase: 'mvp', size: 'small' }, fx.ctx);
  await adminDb.projectRepo.update({
    where: { id: row.id },
    data: { previewPushNamespace: `mh-${row.id}-pv`, previewEnabledAt: new Date() },
  });
  await adminDb.hostingTenantAccount.create({
    data: {
      organizationId,
      awsAccountId: '500000000001',
      state: 'ready',
      region: 'us-east-1',
      networkMissingSince: removed ? at(-24 * 60) : null,
    },
  });
}

beforeEach(async () => {
  await truncateAuthTables();
  run = null;
  rerunStatus = 201;
  reruns = 0;
  statuses = [];
  refusedStatuses = 0;
  drained = 0;
  readyAt = at(20);
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
  vi.stubEnv('MOTIR_PREVIEW_DOMAIN', 'preview.motir.site');
  vi.stubEnv('GITHUB_FALLBACK_ORG', ORG);
  vi.stubEnv('GITHUB_STUDIO_APP_ID', '4242');
  vi.stubEnv('GITHUB_STUDIO_APP_PRIVATE_KEY', privateKey);
  _resetInstallationTokenCache();
  resetHostingFakes();
  resetDatabaseFakes();
  installGitHub();
  jobs = captureJobEvents();
  const port = getHostingDeployPort('aws');
  const ensure = port.ensurePushNamespace.bind(port);
  vi.spyOn(port, 'ensurePushNamespace').mockImplementation(async (input) => {
    await tenantNetworkSweepService.networkReady(organizationId, { now: () => readyAt });
    return ensure(input);
  });
});

afterEach(() => {
  jobs.restore();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('the first pull request after the network was removed', () => {
  it('stays building, is run again once the network is back, and gets a healthy preview', async () => {
    await repository();
    await push('opened');
    // The run fails while the network is still being built.
    expect(await ends('failure', at(1))).toMatchObject({ outcome: 'building' });
    expect(await preview()).toMatchObject({ state: 'building', failureReason: null });
    expect(reruns).toBe(0);

    await drain();
    expect(reruns).toBe(1);
    expect(await preview()).toMatchObject({
      state: 'building',
      imageRerunRunId: null,
      imageRerunSha: SHA,
    });

    expect(await ends('success', at(21))).toMatchObject({ outcome: 'starting' });
    await drain();
    expect((await preview()).state).toBe('ready');
    // No failure was ever shown.
    expect(statuses).toEqual(['in_progress', 'success']);
  });

  it('is run again too when the failure is delivered after the network came back', async () => {
    await repository();
    await push('opened');
    await drain();
    expect(await ends('failure', at(19))).toMatchObject({ outcome: 'building' });
    await drain();
    expect(reruns).toBe(1);
  });

  it('is run again once per head: the re-run’s own failure is a failure', async () => {
    await repository();
    await push('opened');
    await ends('failure', at(1));
    await drain();
    expect(await ends('failure', at(21))).toMatchObject({ outcome: 'failed' });
    await drain();
    expect(reruns).toBe(1);
    expect(await preview()).toMatchObject({ state: 'failed' });
    expect(statuses).toEqual(['in_progress', 'failure']);

    // Even with the network gone again.
    await adminDb.hostingTenantAccount.updateMany({ data: { networkReadyAt: null } });
    expect(await ends('failure', at(60))).toMatchObject({ outcome: 'stale' });
    expect(reruns).toBe(1);
  });

  it('a newer head has a re-run of its own, and the older one’s is dropped', async () => {
    await repository();
    await push('opened');
    await ends('failure', at(1));
    await push('synchronize', SHA2);
    expect(await preview()).toMatchObject({ imageRerunRunId: null });
    await drain();
    expect(reruns).toBe(0);
    expect(await ends('failure', at(2), { head_sha: SHA2 })).toMatchObject({
      outcome: 'building',
    });
    await drain();
    expect(reruns).toBe(1);
  });

  it('a failed preview whose workflow a person runs again waits for the network as well', async () => {
    await repository('aws', false);
    await push('opened');
    await drain();
    await ends('failure', at(1));
    await drain();
    expect((await preview()).state).toBe('failed');

    await adminDb.hostingTenantAccount.updateMany({
      data: { networkMissingSince: at(5), networkReadyAt: null },
    });
    expect(await ends('failure', at(6))).toMatchObject({ outcome: 'building' });
    await drain();
    expect(reruns).toBe(1);
    expect(statuses).toEqual(['in_progress', 'failure', 'in_progress']);
  });
});

describe('the first pull request in an account that never had a network (MOTIR-13775)', () => {
  /** Neither the account's bring-up nor its previews' switch builds one. */
  const arrivals: [string, () => Promise<void>][] = [
    [
      'an account that has just become ready',
      async () => {
        await adminDb.hostingTenantAccount.updateMany({ data: { state: 'bootstrapping' } });
        await hostingTenantAccountService.runReconcile({
          now: () => at(-60),
          bootstrap: async () => undefined as never,
          checkQuotas: async () => undefined as never,
        });
      },
    ],
    [
      'an account that was ready before, once the sweep has seen it has none',
      async () => {
        await tenantNetworkSweepService.runSweep({
          now: () => at(-60),
          aws: async () => ({
            read: async () => ({ usedBy: [], network: null }),
            requestDelete: async () => null,
          }),
        });
      },
    ],
  ];

  it.each(arrivals)('%s: gets a healthy preview with no push', async (_what, arrive) => {
    await repository('aws', false);
    await arrive();
    await push('opened');
    expect(await ends('failure', at(1))).toMatchObject({ outcome: 'building' });
    await drain();
    expect(reruns).toBe(1);
    expect(await ends('success', at(21))).toMatchObject({ outcome: 'starting' });
    await drain();
    expect((await preview()).state).toBe('ready');
    expect(statuses).toEqual(['in_progress', 'success']);
  });

  it.each(arrivals)('%s: is run again once per head', async (_what, arrive) => {
    await repository('aws', false);
    await arrive();
    await push('opened');
    await ends('failure', at(1));
    await drain();
    expect(await ends('failure', at(21))).toMatchObject({ outcome: 'failed' });
    await drain();
    expect(reruns).toBe(1);
    expect(statuses).toEqual(['in_progress', 'failure']);
  });
});

describe('a failure that is not for want of the network', () => {
  it.each([
    ['an account whose network stands', false, 'failure', 1, {}],
    ['a run that started after the network came back', true, 'failure', 21, {}],
    ['a run that was cancelled', true, 'cancelled', 1, {}],
    ['a run that cannot be named', true, 'failure', 1, { id: null }],
  ] as const)('%s is failed at once', async (_what, removed, conclusion, minute, over) => {
    await repository('aws', removed);
    await push('opened');
    await drain();
    expect(await ends(conclusion, at(minute), over)).toMatchObject({ outcome: 'failed' });
    await drain();
    expect(reruns).toBe(0);
    expect(statuses).toEqual(['in_progress', 'failure']);
  });

  it('another hosting target is failed at once', async () => {
    await repository('fly');
    await push('opened');
    expect(await ends('failure', at(1))).toMatchObject({ outcome: 'failed' });
    await drain();
    expect(reruns).toBe(0);
  });
});

describe('the re-run against the run as GitHub has it', () => {
  async function waiting(): Promise<string> {
    await repository();
    await push('opened');
    await ends('failure', at(1));
    return (await preview()).id;
  }

  it('leaves a person’s re-run that is going to its own delivery, which asks again', async () => {
    const id = await waiting();
    run = { status: 'in_progress', conclusion: null, startedAt: at(10) };
    await drain();
    expect(reruns).toBe(0);
    expect((await preview()).imageRerunRunId).toBe(String(RUN_ID));

    expect(await ends('failure', at(10))).toMatchObject({ outcome: 'building' });
    await drain();
    expect(reruns).toBe(1);
    await previewLifecycleService.rerunImage(id);
    expect(reruns).toBe(1);
  });

  it('asks nothing of a run already run again since the network came back', async () => {
    await waiting();
    run = { status: 'in_progress', conclusion: null, startedAt: at(21) };
    await drain();
    expect(reruns).toBe(0);
    expect(await preview()).toMatchObject({ imageRerunRunId: null, imageRerunSha: SHA });
  });

  it('a refusal that may clear is retried by the effect', async () => {
    const id = await waiting();
    rerunStatus = 409;
    await expect(previewLifecycleService.runEffect(id, 'announce')).rejects.toThrow('409');
    expect((await preview()).state).toBe('building');
    rerunStatus = 201;
    await previewLifecycleService.runEffect(id, 'announce');
    expect(reruns).toBe(1);
  });

  it.each([
    ['refused for good', () => (rerunStatus = 422)],
    ['of a run that is gone', () => (run = null)],
  ])('a re-run %s fails the preview as the run did', async (_what, arrange) => {
    await waiting();
    arrange();
    await drain();
    const failed = await preview();
    expect(failed).toMatchObject({ state: 'failed', imageRerunRunId: null });
    expect(knownFailureReason(failed.failureReason!)).toEqual({
      key: 'imageBuild',
      values: { conclusion: 'failure' },
    });
    expect(statuses).toEqual(['in_progress', 'failure']);
  });

  it('a failure status GitHub refused is posted by the retry (MOTIR-13776)', async () => {
    const id = await waiting();
    // Announced already, so the one status left to post is the failure.
    await previewLifecycleService.runEffect(id, 'announce');
    await adminDb.previewDeployment.update({
      where: { id },
      data: { imageRerunRunId: String(RUN_ID) },
    });
    run = null;
    refusedStatuses = 1;
    drained = jobs.events.length - 1;
    await expect(drain()).rejects.toThrow('HTTP 502');
    expect((await preview()).state).toBe('failed');
    expect(statuses).toEqual(['in_progress']);

    drained -= 1;
    await drain();
    expect(statuses).toEqual(['in_progress', 'failure']);
  });

  it('does nothing once previews are switched off', async () => {
    const id = await waiting();
    await adminDb.projectRepo.updateMany({ data: { previewEnabledAt: null } });
    await previewLifecycleService.rerunImage(id);
    expect(reruns).toBe(0);
  });

  it('the reaper fails a wait nothing ended within the hour', async () => {
    await waiting();
    expect(
      await previewLifecycleService.reap({ now: () => new Date(Date.now() + 2 * 60 * MIN) }),
    ).toMatchObject({ startsAbandoned: 1, failed: 0 });
    expect(await preview()).toMatchObject({ state: 'failed', imageRerunRunId: null });
    // A second settle finds nothing to do.
    await previewLifecycleService.failImage(await preview());
    drained = jobs.events.length - 1;
    await drain();
    expect(statuses).toEqual(['failure']);
  });
});
