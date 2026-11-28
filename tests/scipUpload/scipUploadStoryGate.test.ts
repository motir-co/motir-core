import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { mintCodeGraphUploadCredential } from '@/lib/ai/motirAiClient';
import { scipUploadCredentialMaintenance } from '@/lib/jobs/definitions/scipUploadCredentialMaintenance';
import { RepoTransferRefusedError } from '@/lib/projectRepos/errors';
import { projectRepoTakeoverService } from '@/lib/services/projectRepoTakeoverService';
import { scipUploadManagedCredentialService as maintenance } from '@/lib/services/scipUploadManagedCredentialService';
import {
  CODEGRAPH_REPOSITORY_ID_VARIABLE,
  CODEGRAPH_UPLOAD_URL_VARIABLE,
  SCIP_UPLOAD_TOKEN_SECRET,
} from '@/lib/codeGraph/scipUploadActionsNames';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { JobTestEngine } from '../helpers/jobs';
import {
  connectIdentity,
  hostedRow,
  importedRow,
  NEW_OWNER,
  startScipUploadGate,
  tablesHolding,
  viewerCtx,
  type ScipUploadGate,
} from '../helpers/scipUploadGateHarness';

// STORY MOTIR-12262's INTEGRATION GATE, motir-core side (MOTIR-12344): the ASSEMBLED
// pieces of the story below the browser — the hourly maintenance pass and its job, the
// person routes, the takeover saga — over the real Postgres, the real Actions client
// (libsodium sealing real) and core's real motir-ai client, with the outside systems
// replaced at their edges by `tests/helpers/scipUploadGateHarness.ts`: GitHub by the
// shared Actions fake, motir-ai by a loopback REPLAY of its three routes over real HTTP.
// The shell form against the code graph stand-in is `scipUploadStoryGateSeam.test.ts`.
//
// Each piece is pinned alone by its own suite. What can still be wrong is the WIRING,
// which is what these cases assert: the token the sweep installs is the one the replay
// issued, a rotation's revoke reaches motir-ai, the takeover revokes a credential the
// sweep minted, the row reads what the pass recorded, and no token lands in ANY table.
//
// Every wait is on a response or a committed read; nothing sleeps.

const { requireCompliantWorkspaceContext } = vi.hoisted(() => ({
  requireCompliantWorkspaceContext: vi.fn(),
}));
vi.mock('@/lib/auth/requireCompliantSession', () => ({ requireCompliantWorkspaceContext }));

const collection =
  await import('@/app/api/projects/[key]/repositories/[rowId]/scip-upload-credentials/route');
const revokeRoute =
  await import('@/app/api/projects/[key]/repositories/[rowId]/scip-upload-credentials/[credentialId]/revoke/route');

let fx: WorkItemFixture;
let gate: ScipUploadGate;

const params = (rowId: string) => ({ params: Promise.resolve({ key: 'PROD', rowId }) });
const mint = (rowId: string, name = 'ci') =>
  collection.POST(
    new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ name }) }),
    params(rowId),
  );
const list = (rowId: string) => collection.GET(new Request('http://localhost/x'), params(rowId));
const revoke = (rowId: string, credentialId: string) =>
  revokeRoute.POST(new Request('http://localhost/x', { method: 'POST' }), {
    params: Promise.resolve({ key: 'PROD', rowId, credentialId }),
  });

const read = (rowId: string) => adminDb.projectRepo.findUniqueOrThrow({ where: { id: rowId } });
const actionsWrites = () =>
  gate.repoActions.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.url}`);
const aiMints = () =>
  gate.replay.aiCalls().filter((c) => c.method === 'POST' && !c.path.endsWith('/revoke'));
const aiRevokes = () => gate.replay.aiCalls().filter((c) => c.path.endsWith('/revoke'));

/** The row, GitHub and the code graph agree on one installed credential. */
async function expectInstalled(rowId: string, repoRef: string) {
  const row = await read(rowId);
  expect(row.scipUploadManagedState).toBe('installed');
  expect(row.scipUploadPendingCredentialId).toBeNull();
  const live = gate.replay.live(repoRef);
  expect(live.map((c) => c.credentialId)).toEqual([row.scipUploadInstalledCredentialId]);
  expect(gate.repoActions.secrets(repoRef).get(SCIP_UPLOAD_TOKEN_SECRET)).toBe(live[0]!.token);
  expect(Object.fromEntries(gate.repoActions.variables(repoRef))).toEqual({
    [CODEGRAPH_REPOSITORY_ID_VARIABLE]: gate.replay.repositoryIdOf(repoRef),
    [CODEGRAPH_UPLOAD_URL_VARIABLE]: gate.replay.url,
  });
  return { row, credential: live[0]! };
}

/** The sweep, through the REAL job handler, as the hourly schedule would run it. */
async function runSweepJob() {
  const engine = new JobTestEngine({ function: scipUploadCredentialMaintenance });
  return engine.execute({
    events: [{ name: 'system.scip-upload-credential-maintenance', data: {} }],
  });
}

beforeEach(async () => {
  await truncateAuthTables();
  fx = await makeWorkItemFixture();
  requireCompliantWorkspaceContext.mockResolvedValue({ ok: true, ctx: fx.ctx });
  gate = await startScipUploadGate();
});

afterEach(async () => {
  await gate.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── Hosted: Motir installs and keeps the credential, with no person step ────────

describe('a hosted row — Motir installs with no person step', () => {
  it('a first pass seals the replay’s token into the secret and writes both variables; a second pass changes nothing', async () => {
    const { rowId, repoRef } = await hostedRow(fx, 'acme-web');
    gate.replay.registered.add(repoRef);
    gate.repoActions.calls.length = 0;

    expect(await maintenance.maintainRow(rowId)).toMatchObject({ outcome: 'installed' });
    const { credential } = await expectInstalled(rowId, repoRef);
    // Sealed, never sent in the clear.
    for (const call of gate.github) expect(call.rawBody ?? '').not.toContain(credential.token);
    expect(actionsWrites().some((w) => w.includes(`/secrets/${SCIP_UPLOAD_TOKEN_SECRET}`))).toBe(
      true,
    );

    gate.repoActions.calls.length = 0;
    const mintsBefore = aiMints().length;
    expect(await maintenance.maintainRow(rowId)).toMatchObject({
      outcome: 'installed',
      action: 'unchanged',
    });
    expect(aiMints()).toHaveLength(mintsBefore);
    expect(actionsWrites()).toEqual([]);
    expect(gate.replay.live(repoRef)).toHaveLength(1);
  });

  it('waits, writing nothing, while the code graph has not registered it — and the first sweep job after registration installs', async () => {
    const { rowId, repoRef } = await hostedRow(fx, 'acme-web');
    gate.repoActions.calls.length = 0;

    expect(await maintenance.maintainRow(rowId)).toEqual({ rowId, outcome: 'waiting' });
    expect(gate.replay.live(repoRef)).toEqual([]);
    expect(gate.repoActions.calls).toEqual([]);
    expect((await read(rowId)).scipUploadManagedState).toBe('waiting_for_code_graph');

    gate.replay.registered.add(repoRef);
    const run = await runSweepJob();
    expect(run.result).toMatchObject({ installed: 1, waiting: 0, repairing: 0 });
    await expectInstalled(rowId, repoRef);
  });

  it.each(['deleted', 'changed'] as const)(
    'writes back a %s variable with no mint and no revoke',
    async (how) => {
      const { rowId, repoRef } = await hostedRow(fx, 'acme-web');
      gate.replay.registered.add(repoRef);
      await maintenance.maintainRow(rowId);
      const variables = gate.repoActions.variables(repoRef);
      if (how === 'deleted') variables.delete(CODEGRAPH_UPLOAD_URL_VARIABLE);
      else variables.set(CODEGRAPH_REPOSITORY_ID_VARIABLE, 'someone-else');
      const before = gate.replay.aiCalls().length;

      expect(await maintenance.maintainRow(rowId)).toMatchObject({
        outcome: 'installed',
        action: 'repaired',
      });
      await expectInstalled(rowId, repoRef);
      const since = gate.replay.aiCalls().slice(before);
      expect(since.filter((c) => c.method === 'POST')).toEqual([]);
    },
  );

  it('rotates on a deleted secret: a new credential installed, the old one revoked at motir-ai, never three live', async () => {
    const { rowId, repoRef } = await hostedRow(fx, 'acme-web');
    gate.replay.registered.add(repoRef);
    await maintenance.maintainRow(rowId);
    const { credential: old } = await expectInstalled(rowId, repoRef);
    gate.repoActions.secrets(repoRef).delete(SCIP_UPLOAD_TOKEN_SECRET);

    expect(await maintenance.maintainRow(rowId)).toMatchObject({
      outcome: 'installed',
      action: 'rotated',
    });
    const { row, credential } = await expectInstalled(rowId, repoRef);
    expect(credential.credentialId).not.toBe(old.credentialId);
    expect(row.scipUploadInstalledCredentialId).toBe(credential.credentialId);
    expect(old.revokedAt).not.toBeNull();
    expect(aiRevokes().map((c) => c.path)).toEqual([
      `/v1/code-graph/upload-credentials/${old.credentialId}/revoke`,
    ]);
    expect(gate.replay.maxLive).toBeLessThanOrEqual(2);
  });

  it('records repairing when motir-ai is unavailable, and the next pass installs one credential', async () => {
    const { rowId, repoRef } = await hostedRow(fx, 'acme-web');
    gate.replay.registered.add(repoRef);
    gate.replay.failNext('GET /v1/code-graph/upload-credentials', 'codegraph_unavailable', 503);

    expect(await maintenance.maintainRow(rowId)).toMatchObject({ outcome: 'repairing' });
    expect((await read(rowId)).scipUploadManagedState).toBe('repairing');
    expect(gate.replay.live(repoRef)).toEqual([]);

    expect(await maintenance.maintainRow(rowId)).toMatchObject({ outcome: 'installed' });
    await expectInstalled(rowId, repoRef);
  });

  it('records repairing when the secret write fails after the mint, leaves no unrecorded live credential, and the next pass completes', async () => {
    const { rowId, repoRef } = await hostedRow(fx, 'acme-web');
    gate.replay.registered.add(repoRef);
    gate.repoActions.failNext('PUT', `/secrets/${SCIP_UPLOAD_TOKEN_SECRET}`, 500);

    expect(await maintenance.maintainRow(rowId)).toMatchObject({
      outcome: 'repairing',
      step: 'secret',
    });
    const row = await read(rowId);
    expect(row.scipUploadManagedState).toBe('repairing');
    const recorded = [row.scipUploadInstalledCredentialId, row.scipUploadPendingCredentialId];
    for (const c of gate.replay.live(repoRef)) expect(recorded).toContain(c.credentialId);

    expect(await maintenance.maintainRow(rowId)).toMatchObject({ outcome: 'installed' });
    await expectInstalled(rowId, repoRef);
    expect(gate.replay.maxLive).toBeLessThanOrEqual(2);
  });
});

// ── Hosted: the person routes refuse, the takeover withdraws ────────────────────

describe('a hosted row — no person can mint, list or revoke', () => {
  it('answers 409 managed-by-Motir on all three routes with no motir-ai or GitHub call', async () => {
    const { rowId, repoRef } = await hostedRow(fx, 'acme-web');
    gate.replay.registered.add(repoRef);
    await maintenance.maintainRow(rowId);
    const { credential } = await expectInstalled(rowId, repoRef);
    const aiBefore = gate.replay.calls.length;
    const githubBefore = gate.github.length;

    for (const res of [
      await mint(rowId),
      await list(rowId),
      await revoke(rowId, credential.credentialId),
    ]) {
      expect(res.status).toBe(409);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        code: 'scip_upload_credential_managed_by_motir',
        retryable: false,
      });
      expect(JSON.stringify(body)).not.toContain(credential.token);
    }
    expect(gate.replay.calls.length).toBe(aiBefore);
    expect(gate.github.length).toBe(githubBefore);
    expect(credential.revokedAt).toBeNull();
  });
});

describe('the takeover withdraws the credential the sweep installed', () => {
  function sequence(): string[] {
    const github = gate.github.map((c, i) => ({ c, i }));
    return github.flatMap(({ c }) => {
      if (c.url.endsWith('/transfer') && c.method === 'POST') return ['transfer'];
      const named = /\/actions\/(secrets|variables)\/([A-Z_]+)$/.exec(c.url);
      if (named && c.method === 'DELETE') return [`delete:${named[2]}`];
      return [];
    });
  }

  it('deletes the secret and both variables and revokes every live credential before the transfer', async () => {
    await connectIdentity(fx);
    const { rowId, repoRef } = await hostedRow(fx, 'acme-web');
    gate.replay.registered.add(repoRef);
    await maintenance.maintainRow(rowId);
    const { credential: installed } = await expectInstalled(rowId, repoRef);
    // A second live credential, as a pass that died after its mint leaves one.
    await mintCodeGraphUploadCredential({
      coreOrganizationId: fx.workspace.organizationId,
      repoRef,
      name: 'motir-managed',
    });
    const second = gate.replay.live(repoRef).find((c) => c !== installed)!;

    // Revokes happen at the replay, transfers at GitHub: merge the two timelines by
    // checking the revokes were all made before the transfer request was recorded.
    let revokedAtTransfer: string[] | null = null;
    const original = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        if (String(input).endsWith('/transfer')) {
          revokedAtTransfer = gate.replay.credentials
            .filter((c) => c.repoRef === repoRef && c.revokedAt !== null)
            .map((c) => c.credentialId);
          expect((await read(rowId)).scipUploadInstalledCredentialId).toBeNull();
        }
        return original(input, init);
      }),
    );

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);
    expect(sequence()).toEqual([
      `delete:${SCIP_UPLOAD_TOKEN_SECRET}`,
      `delete:${CODEGRAPH_REPOSITORY_ID_VARIABLE}`,
      `delete:${CODEGRAPH_UPLOAD_URL_VARIABLE}`,
      'transfer',
    ]);
    expect(revokedAtTransfer).toEqual([installed.credentialId, second.credentialId]);
    expect(gate.replay.live(repoRef)).toEqual([]);
    expect(gate.repoActions.secrets(repoRef).size).toBe(0);
    expect(gate.repoActions.variables(repoRef).size).toBe(0);

    // A takeover-requested row is never written by a pass.
    const aiBefore = gate.replay.calls.length;
    const githubBefore = gate.github.length;
    expect(await maintenance.maintainRow(rowId)).toEqual({
      rowId,
      outcome: 'skipped',
      reason: 'takeover',
    });
    expect(gate.replay.calls.length).toBe(aiBefore);
    expect(gate.github.length).toBe(githubBefore);
  });

  it('fails the takeover, with no transfer, when motir-ai cannot revoke', async () => {
    await connectIdentity(fx);
    const { rowId, repoRef } = await hostedRow(fx, 'acme-web');
    gate.replay.registered.add(repoRef);
    await maintenance.maintainRow(rowId);
    const { credential } = await expectInstalled(rowId, repoRef);
    gate.replay.failNext('/revoke', 'codegraph_unavailable', 503);

    const refusal = projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);
    await expect(refusal).rejects.toBeInstanceOf(RepoTransferRefusedError);
    expect(sequence()).not.toContain('transfer');
    expect(credential.revokedAt).toBeNull();
    expect((await read(rowId)).takeoverState).toBe('failed');
  });
});

// ── Imported: the person mints, lists and revokes; Motir writes nothing ─────────

describe('an imported row — a person mints, lists and revokes', () => {
  it('mints once (201, no-store), lists without a token, revokes — and GitHub hears nothing', async () => {
    const { rowId, repoRef } = await importedRow(fx, 'billing');
    gate.replay.registered.add(repoRef);
    const githubBefore = gate.github.length;

    const minted = await mint(rowId, 'ci');
    expect(minted.status).toBe(201);
    expect(minted.headers.get('cache-control')).toBe('no-store');
    const body = (await minted.json()) as Record<string, unknown>;
    const issued = gate.replay.live(repoRef)[0]!;
    expect(body).toMatchObject({
      credentialId: issued.credentialId,
      name: 'ci',
      token: issued.token,
      repositoryId: gate.replay.repositoryIdOf(repoRef),
      uploadUrl: gate.replay.url,
      revokedAt: null,
    });
    expect(body).not.toHaveProperty('installedInActions');

    const listed = (await (await list(rowId)).json()) as {
      credentials: Array<Record<string, unknown>>;
    };
    expect(listed.credentials).toEqual([
      expect.objectContaining({
        credentialId: issued.credentialId,
        name: 'ci',
        displayPrefix: issued.displayPrefix,
        createdAt: issued.createdAt,
        revokedAt: null,
      }),
    ]);
    expect(JSON.stringify(listed)).not.toContain(issued.token);

    expect((await revoke(rowId, issued.credentialId)).status).toBe(200);
    const after = (await (await list(rowId)).json()) as {
      credentials: Array<Record<string, unknown>>;
    };
    expect(after.credentials[0]!['revokedAt']).toEqual(expect.any(String));
    expect(gate.github.length).toBe(githubBefore);
    expect((await read(rowId)).scipUploadInstalledCredentialId).toBeNull();
  });

  it('is never touched by the sweep: no GitHub call for it and no mint', async () => {
    const { repoRef } = await importedRow(fx, 'billing');
    gate.replay.registered.add(repoRef);
    const githubBefore = gate.github.length;

    const run = await runSweepJob();
    expect(run.result).toMatchObject({ installed: 0, repairing: 0 });
    expect(gate.github.slice(githubBefore)).toEqual([]);
    expect(gate.replay.aiCalls()).toEqual([]);
  });

  it.each([
    ['codegraph_repository_not_registered', 409, false],
    ['upload_credential_limit_reached', 409, false],
    ['codegraph_unavailable', 503, true],
  ] as const)(
    'passes motir-ai’s %s through and writes nothing',
    async (code, status, retryable) => {
      const { rowId, repoRef } = await importedRow(fx, 'billing');
      gate.replay.registered.add(repoRef);
      gate.replay.failNext('POST /v1/code-graph/upload-credentials', code, status);
      const githubBefore = gate.github.length;

      const res = await mint(rowId);
      expect(res.status).toBe(status);
      expect(await res.json()).toMatchObject({ code, retryable });
      expect(gate.replay.credentials).toEqual([]);
      expect(gate.github.length).toBe(githubBefore);
    },
  );
});

describe('repository:manage gates all three routes on either kind of row', () => {
  it('refuses a viewer on a hosted and an imported row with no motir-ai call', async () => {
    const hosted = await hostedRow(fx, 'acme-web');
    const imported = await importedRow(fx, 'billing');
    gate.replay.registered.add(hosted.repoRef);
    gate.replay.registered.add(imported.repoRef);
    requireCompliantWorkspaceContext.mockResolvedValue({ ok: true, ctx: await viewerCtx(fx) });

    for (const { rowId } of [hosted, imported]) {
      for (const res of [await mint(rowId), await list(rowId), await revoke(rowId, 'c1')]) {
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ retryable: false });
      }
    }
    expect(gate.replay.calls).toEqual([]);
  });
});

// ── No issued token anywhere motir-core keeps ───────────────────────────────────

describe('no issued token lands in a table, a step result or a log line', () => {
  it('after the install, the rotation, the sweep job and an imported mint', async () => {
    const hosted = await hostedRow(fx, 'acme-web');
    const imported = await importedRow(fx, 'billing');
    gate.replay.registered.add(hosted.repoRef);
    gate.replay.registered.add(imported.repoRef);

    const install = await runSweepJob();
    gate.repoActions.secrets(hosted.repoRef).delete(SCIP_UPLOAD_TOKEN_SECRET);
    const rotation = await runSweepJob();
    await expectInstalled(hosted.rowId, hosted.repoRef);
    expect((await mint(imported.rowId)).status).toBe(201);

    const tokens = gate.replay.credentials.map((c) => c.token);
    expect(tokens).toHaveLength(3);
    const steps = JSON.stringify([install.result, rotation.result]);
    const logs = gate.consoleLines.join('\n');
    // The scan is not vacuous: a value Motir DOES store is found by it.
    const installedId = (await read(hosted.rowId)).scipUploadInstalledCredentialId!;
    expect(await tablesHolding(installedId)).not.toEqual([]);
    for (const token of tokens) {
      expect(await tablesHolding(token)).toEqual([]);
      expect(steps).not.toContain(token);
      expect(logs).not.toContain(token);
    }
  });
});
