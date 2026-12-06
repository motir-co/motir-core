import { createHmac, randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { db } from '@/lib/db';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { githubWebhookDelivery } from '@/lib/jobs/definitions/githubWebhookDelivery';
import { githubCodeGraphForwardService } from '@/lib/services/githubCodeGraphForwardService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import {
  githubWebhookDeliveryIdempotencyKey,
  githubWebhookInboxService,
} from '@/lib/services/githubWebhookInboxService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../helpers/db';
import { JobTestEngine, dispatchedEvents, spyOnJobDispatch } from '../helpers/jobs';

// Bug MOTIR-12589 — ONE PUSH, TWO APPS, ONE GUID.
//
// Two of Motir's GitHub Apps are installed on `motir-co` and both subscribe to
// `push`: `motir-integration` (its installation is the one stored) and, since
// MOTIR-12527, `motir-studio` (its `motir-co` installation is not stored — it is
// there for Motir-hosted repositories). GitHub sends each App its own copy of one
// push under the SAME `X-GitHub-Delivery` GUID. The inbox kept one row per GUID, so
// when `motir-studio`'s copy arrived first it was answered `unknown_installation`
// and `motir-integration`'s was dropped as a duplicate: the merge to main never
// moved the stored head nor enqueued a refresh, and the code graph read as current.
//
// Against real Postgres, through the real route and the real delivery job:
//
//   1. both copies are stored and processed, in either arrival order;
//   2. either way, the head is recorded and exactly ONE refresh is enqueued;
//   3. a redelivery of the same copy (same GUID, same installation) is still a
//      no-op once processed, and still re-arms a failed one — that copy only;
//   4. `motir-studio` delivering a hosted repository's push on its own is handled
//      exactly as before;
//   5. a run enqueued before the installation joined the identity still finds its
//      row.

const SECRET = 'test-webhook-secret';
const INTEGRATION = '144235820';
const STUDIO = '171872601';
const REPO_ID = 125890;
const HOSTED_REPO_ID = 125891;
const HEAD = 'c0ffee'.padEnd(40, '1');
const PUSHED_AT = Math.floor(Date.parse('2026-12-06T20:15:00Z') / 1000);

let dispatch: ReturnType<typeof spyOnJobDispatch>;

function pushBody(installationId: string, repoId = REPO_ID, after = HEAD) {
  return {
    ref: 'refs/heads/main',
    after,
    repository: { id: repoId, full_name: 'motir-co/motir-meta', pushed_at: PUSHED_AT },
    installation: { id: Number(installationId) },
  };
}

/** POST one signed delivery to the real route; answers the route's JSON. */
async function post(deliveryId: string, body: unknown): Promise<unknown> {
  const { POST } = await import('@/app/api/github/webhook/route');
  const raw = JSON.stringify(body);
  const res = await POST(
    new NextRequest('http://localhost:3000/api/github/webhook', {
      method: 'POST',
      headers: {
        'x-github-event': 'push',
        'x-github-delivery': deliveryId,
        'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}`,
      },
      body: raw,
    }),
  );
  expect(res.status).toBe(202);
  return res.json();
}

/** Run the delivery job for one copy, as the worker does. */
async function runJob(deliveryId: string, installationId: string, generation = 0) {
  const ref = { deliveryId, installationId, generation };
  const outcome = await new JobTestEngine({
    function: githubWebhookDelivery,
    events: [
      {
        name: 'system.github-webhook-delivery',
        data: {
          ...ref,
          idempotencyKey: githubWebhookDeliveryIdempotencyKey(ref),
          workspaceId: null,
        },
      },
    ],
  }).execute();
  return outcome;
}

async function storedRepo(repoId = REPO_ID) {
  return adminDb.githubRepo.findFirstOrThrow({
    where: { repoId: String(repoId) },
    select: { defaultBranchHeadSha: true },
  });
}

function sent(name: string): unknown[] {
  return dispatchedEvents(dispatch)
    .filter((event) => event.name === name)
    .map((event) => event.data);
}

async function connect(installationId: string, login: string, repoId: number, name: string) {
  const user = await usersService.createUser({
    email: `${login}-${installationId}@example.com`,
    password: 'hunter2hunter2',
    name: 'Owner',
  });
  const { workspace } = await workspacesService.createWorkspace({
    name: login,
    ownerUserId: user.id,
  });
  await githubInstallationService.persistInstallation({
    workspaceId: workspace.id,
    installation: { installationId, accountLogin: login, accountType: 'Organization' },
    repos: [
      {
        providerRepoId: String(repoId),
        owner: login,
        name,
        defaultBranch: 'main',
        archived: false,
      },
    ],
  });
  // An indexed repository: a push to main refreshes its graph.
  await adminDb.githubRepo.updateMany({
    where: { repoId: String(repoId) },
    data: { indexedAt: new Date(), indexedHeadSha: 'old'.padEnd(40, '0') },
  });
}

beforeEach(async () => {
  await truncateAuthTables();
  await truncateJobRuns();
  _resetInstallationTokenCache();
  vi.stubEnv('GITHUB_WEBHOOK_SECRET', SECRET);
  dispatch = spyOnJobDispatch();
  // The forward to motir-ai is its own story's behaviour (MOTIR-12056), not this one's.
  vi.spyOn(githubCodeGraphForwardService, 'onPush').mockResolvedValue('ignored_ref');
  // `motir-integration` is the stored installation on `motir-co`; `motir-studio`'s
  // installation there is NOT stored.
  await connect(INTEGRATION, 'motir-co', REPO_ID, 'motir-meta');
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await truncateJobRuns();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('one push delivered by both Apps under one GUID', () => {
  for (const order of [
    { name: 'motir-studio first (the observed loss)', first: STUDIO, second: INTEGRATION },
    { name: 'motir-integration first', first: INTEGRATION, second: STUDIO },
  ]) {
    it(`${order.name}: both copies are stored and processed, the head recorded, one refresh enqueued`, async () => {
      const guid = randomUUID();

      expect(await post(guid, pushBody(order.first))).toEqual({
        ok: true,
        receipt: 'accepted',
        deliveryId: guid,
      });
      expect(await post(guid, pushBody(order.second))).toEqual({
        ok: true,
        receipt: 'accepted',
        deliveryId: guid,
      });

      const copies = await githubWebhookInboxService.findDeliveries(guid);
      expect(copies.map((c) => [c.installationId, c.state])).toEqual([
        [order.first, 'received'],
        [order.second, 'received'],
      ]);

      // Each copy's run is enqueued under its own key.
      const keys = (
        await adminDb.jobEvent.findMany({ where: { name: 'system.github-webhook-delivery' } })
      ).map((event) => event.idempotencyKey);
      expect(keys.sort()).toEqual([`${guid}:${INTEGRATION}:0`, `${guid}:${STUDIO}:0`].sort());

      // Processed in arrival order, as the worker would pick them up.
      for (const installationId of [order.first, order.second]) {
        expect((await runJob(guid, installationId)).result).toEqual({
          outcome: 'processed',
          event: 'push',
        });
      }

      expect(await githubWebhookInboxService.findDelivery(guid, STUDIO)).toMatchObject({
        state: 'processed',
        result: { event: 'push', outcome: 'unknown_installation' },
      });
      expect(await githubWebhookInboxService.findDelivery(guid, INTEGRATION)).toMatchObject({
        state: 'processed',
        result: { event: 'push', outcome: 'refresh_enqueued' },
      });
      expect((await storedRepo()).defaultBranchHeadSha).toBe(HEAD);
      expect(sent('system.code-graph-refresh')).toHaveLength(1);
      expect(sent('system.code-graph-refresh')[0]).toMatchObject({
        installationId: INTEGRATION,
        repoName: 'motir-meta',
        refreshCause: 'push',
      });
      expect(sent('pull-request/base-moved')).toHaveLength(1);
    });
  }

  it('the first copy to arrive is what findDelivery answers without an installation', async () => {
    const guid = randomUUID();
    await post(guid, pushBody(STUDIO));
    await post(guid, pushBody(INTEGRATION));
    expect(await githubWebhookInboxService.findDelivery(guid)).toMatchObject({
      installationId: STUDIO,
    });
    expect(await githubWebhookInboxService.findDelivery(randomUUID())).toBeNull();
    expect(await githubWebhookInboxService.findDelivery(guid, '1')).toBeNull();
  });
});

describe('a redelivery of one App’s copy', () => {
  it('of a processed copy changes nothing: answered duplicate, no new run, no second refresh', async () => {
    const guid = randomUUID();
    await post(guid, pushBody(STUDIO));
    await post(guid, pushBody(INTEGRATION));
    await runJob(guid, STUDIO);
    await runJob(guid, INTEGRATION);
    const before = await githubWebhookInboxService.findDeliveries(guid);

    expect(await post(guid, pushBody(INTEGRATION))).toMatchObject({ receipt: 'duplicate' });
    expect(await post(guid, pushBody(STUDIO))).toMatchObject({ receipt: 'duplicate' });

    expect(await githubWebhookInboxService.findDeliveries(guid)).toEqual(before);
    expect(
      await adminDb.jobEvent.count({ where: { name: 'system.github-webhook-delivery' } }),
    ).toBe(2);
    // A second run of the processed copy stands down.
    expect((await runJob(guid, INTEGRATION)).result).toEqual({
      outcome: 'skipped',
      reason: 'already_processed',
    });
    expect(sent('system.code-graph-refresh')).toHaveLength(1);
  });

  it('of a FAILED copy re-arms that copy only, and its new generation processes it', async () => {
    const guid = randomUUID();
    await post(guid, pushBody(STUDIO));
    await post(guid, pushBody(INTEGRATION));
    await runJob(guid, STUDIO);
    vi.spyOn(githubWebhookService, 'handleEvent').mockRejectedValueOnce(new Error('db away'));
    expect((await runJob(guid, INTEGRATION)).error?.message).toBe('db away');
    expect(await githubWebhookInboxService.findDelivery(guid, INTEGRATION)).toMatchObject({
      state: 'failed',
      lastError: 'db away',
    });

    expect(await post(guid, pushBody(INTEGRATION))).toMatchObject({ receipt: 'rearmed' });

    expect(await githubWebhookInboxService.findDelivery(guid, INTEGRATION)).toMatchObject({
      state: 'received',
      generation: 1,
      lastError: null,
    });
    // The other App's copy is untouched.
    expect(await githubWebhookInboxService.findDelivery(guid, STUDIO)).toMatchObject({
      state: 'processed',
      generation: 0,
    });
    expect(
      await adminDb.jobEvent.count({
        where: {
          name: 'system.github-webhook-delivery',
          idempotencyKey: `${guid}:${INTEGRATION}:1`,
        },
      }),
    ).toBe(1);
    // The old generation's retry stands down; the new one lands the push.
    expect((await runJob(guid, INTEGRATION, 0)).result).toEqual({
      outcome: 'skipped',
      reason: 'superseded',
    });
    expect((await runJob(guid, INTEGRATION, 1)).result).toEqual({
      outcome: 'processed',
      event: 'push',
    });
    expect((await storedRepo()).defaultBranchHeadSha).toBe(HEAD);
    expect(sent('system.code-graph-refresh')).toHaveLength(1);
  });
});

describe('a Motir-hosted repository', () => {
  it('a push delivered by motir-studio alone is handled as before', async () => {
    // `motir-studio`'s installation on the hosting organisation IS stored, with the
    // hosted repository behind it.
    await connect(STUDIO, 'motir-hosted', HOSTED_REPO_ID, 'acme-app');
    const guid = randomUUID();

    expect(await post(guid, pushBody(STUDIO, HOSTED_REPO_ID))).toMatchObject({
      receipt: 'accepted',
    });
    expect((await runJob(guid, STUDIO)).result).toEqual({ outcome: 'processed', event: 'push' });

    expect(await githubWebhookInboxService.findDeliveries(guid)).toEqual([
      expect.objectContaining({
        installationId: STUDIO,
        state: 'processed',
        result: { event: 'push', outcome: 'refresh_enqueued' },
      }),
    ]);
    expect((await storedRepo(HOSTED_REPO_ID)).defaultBranchHeadSha).toBe(HEAD);
    expect(sent('system.code-graph-refresh')).toEqual([
      expect.objectContaining({ installationId: STUDIO, repoName: 'acme-app' }),
    ]);
  });
});

describe('rows and runs from before the installation joined the identity', () => {
  it('a run enqueued without an installation finds its row, which holds none', async () => {
    const guid = randomUUID();
    // The row the previous build wrote: no installation column value of its own.
    await adminDb.githubWebhookDelivery.create({
      data: { deliveryId: guid, event: 'push', payload: pushBody(INTEGRATION) },
    });

    const outcome = await new JobTestEngine({
      function: githubWebhookDelivery,
      events: [
        {
          name: 'system.github-webhook-delivery',
          // The previous build's payload: no `installationId`.
          data: { deliveryId: guid, generation: 0, idempotencyKey: `${guid}:0`, workspaceId: null },
        },
      ],
    }).execute();

    expect(outcome.result).toEqual({ outcome: 'processed', event: 'push' });
    expect(await githubWebhookInboxService.findDelivery(guid, '')).toMatchObject({
      state: 'processed',
      result: { event: 'push', outcome: 'refresh_enqueued' },
    });
    expect((await storedRepo()).defaultBranchHeadSha).toBe(HEAD);
  });

  it('a row with no installation keeps the key it was always enqueued under', () => {
    expect(
      githubWebhookDeliveryIdempotencyKey({ deliveryId: 'g', installationId: '', generation: 2 }),
    ).toBe('g:2');
    expect(
      githubWebhookDeliveryIdempotencyKey({ deliveryId: 'g', installationId: '7', generation: 2 }),
    ).toBe('g:7:2');
  });

  it('a body that names no installation is stored with none', async () => {
    const guid = randomUUID();
    const receipt = await githubWebhookInboxService.receive({
      event: 'push',
      payload: { ref: 'refs/heads/main', after: HEAD, repository: { id: REPO_ID } },
      deliveryId: guid,
    });
    expect(receipt).toEqual({ kind: 'accepted', deliveryId: guid });
    expect(await githubWebhookInboxService.findDeliveries(guid)).toEqual([
      expect.objectContaining({ installationId: '', state: 'received' }),
    ]);
    expect(
      (await adminDb.jobEvent.findMany({ where: { name: 'system.github-webhook-delivery' } })).map(
        (event) => event.idempotencyKey,
      ),
    ).toEqual([`${guid}:0`]);
  });
});
