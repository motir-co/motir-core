import { generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import { projectRepoTakeoverService } from '@/lib/services/projectRepoTakeoverService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { ciMinutesMeterService } from '@/lib/services/ciMinutesMeterService';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { githubInstallationRepository } from '@/lib/repositories/githubInstallationRepository';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import {
  GithubIdentityRequiredError,
  ProjectRepoNotTransferableError,
  ProjectRepoTakeoverStateError,
  RepoTransferRefusedError,
} from '@/lib/projectRepos/errors';
import { encryptToken } from '@/lib/github/tokenCrypto';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { createRunnerGroupFake, type RunnerGroupFake } from '../helpers/runnerGroupFake';
import {
  createActionsVariableFake,
  type ActionsVariableFake,
} from '../helpers/actionsVariableFake';
import {
  createRepositoryActionsConfigFake,
  type RepositoryActionsConfigFake,
} from '../helpers/repositoryActionsConfigFake';
import type { FakeHostingControls, HostingDeployPort } from '@motir/orchestrator';
import { getHostingDeployPort, resetHostingFakes } from '@/lib/orchestrator/hosting';
import { resetDatabaseFakes } from '@/lib/orchestrator/database';
import { previewEnablementService } from '@/lib/services/previewEnablementService';
import {
  CODEGRAPH_REPOSITORY_ID_VARIABLE,
  CODEGRAPH_UPLOAD_URL_VARIABLE,
  SCIP_UPLOAD_TOKEN_SECRET,
  SCIP_UPLOAD_VARIABLES,
} from '@/lib/codeGraph/scipUploadActionsNames';
import { previewLifecycleService } from '@/lib/services/previewLifecycleService';
import { getDatabasePort } from '@/lib/orchestrator/database';
import { hostedApplicationHandoverService } from '@/lib/services/hostedApplicationHandoverService';
import { hostedApplicationRepository } from '@/lib/repositories/hostedApplicationRepository';
import type { FakeDatabaseControls } from '@motir/orchestrator';

// TAKE IT OVER over real Postgres (Story MOTIR-1775 · MOTIR-711) — the handoff that
// moves a Motir-owned repository into the user's own GitHub.
//
// What is pinned here is every place the saga could be quietly wrong, and each one
// is proved by RUNNING it rather than reasoned about:
//
//   1. THE ORDER OF THE TWO HOST CALLS. `ci-minutes-allowance.md` §G requires the
//      Actions re-enable to happen BEFORE the transfer, because afterwards Motir's
//      credential no longer reaches the repository. Asserted as an ORDER over the
//      recorded calls — an end-state assertion ("enabled at the end") passes with
//      the bug, which is exactly why it is not the assertion.
//   2. `transfer_pending` is a REAL state resolved by the `repository` webhook,
//      never an optimistic assumption — and the webhook is IDEMPOTENT under the
//      redelivery GitHub makes routine.
//   3. `done` requires a real `GithubInstallation` under the new owner. A completed
//      transfer alone must NOT settle the row: that would report a broken loop as a
//      finished handoff.
//   4. A connect-existing row is the already-yours NO-OP, and taking over one row of
//      several leaves the others untouched and working.
//   5. Metering stops at the transfer with NO metering code change — driven through
//      the SHIPPED meter, before and after.
//   6. Concurrency: two simultaneous requests produce ONE consistent outcome.
//
// Real Postgres; the ONLY fake is `fetch` (the GitHub HTTP boundary — the shipped
// convention for these suites). Tests connect as the superuser, so RLS is inert
// here by design; tenancy is proved in `project-repo-rls.test.ts`.

const MOTIR_ORG = 'motir-projects';
const INSTALLATION_ID = '556677';
const NEW_OWNER = 'yue-personal';

interface Call {
  url: string;
  method: string;
  body: Record<string, unknown> | null;
}

let calls: Call[];
/** The project's own runner group (MOTIR-1972) — the establish/connect
 *  ARRANGEMENT these tests build now syncs it. */
let runnerGroups: RunnerGroupFake;
/** The repository's Actions secrets and variables (MOTIR-5775) — what switching
 *  previews on writes and the saga's step before the transfer withdraws. */
let repoActions: RepositoryActionsConfigFake;
let orgVariables: ActionsVariableFake;
/** Status the fake GitHub answers the transfer with; 202 is the real success. */
let transferStatus: number;
/** Whether the transfer response reports the repo ALREADY under the new owner —
 *  how an org target (no acceptance step) is staged versus a personal one. */
let transferCompletes: boolean;
/** Status the fake GitHub answers the Actions PUT with; 204 is the real success. */
let actionsStatus: number;
/** The repositories' deployment environments, `owner/repo/name` (MOTIR-12132). */
let environments: Set<string>;
/** Status the fake answers an environment DELETE with when not 204/404. */
let environmentDeleteStatus: number | null;

// motir-ai's code-graph upload credentials, at its HTTP edge (MOTIR-12339): the
// takeover revokes every live credential of a hosted repository before it moves.
const AI = 'http://motir-ai.test';
interface AiCredential {
  credentialId: string;
  name: string;
  displayPrefix: string;
  createdAt: string;
  revokedAt: string | null;
}
/** The code graph's credentials by `repoRef`; a repoRef absent here is not registered. */
let aiCredentials: Map<string, AiCredential[]>;
/** A problem code the next motir-ai call answers 503 with instead. */
let aiProblem: string | null;

function motirAi(u: string, method: string, body: Record<string, unknown> | null): Response {
  const url = new URL(u);
  if (aiProblem) {
    const code = aiProblem;
    aiProblem = null;
    return json(503, { type: `https://motir.co/errors/${code}`, title: code, status: 503, code });
  }
  const repoRef = String(
    method === 'GET' ? url.searchParams.get('repoRef') : (body?.['repoRef'] ?? ''),
  );
  const held = aiCredentials.get(repoRef);
  if (!held) {
    const code = 'codegraph_repository_not_registered';
    return json(409, { type: `https://motir.co/errors/${code}`, title: code, status: 409, code });
  }
  if (url.pathname === '/v1/code-graph/upload-credentials' && method === 'GET') {
    return json(200, { repositoryId: 'cgr_1', credentials: held });
  }
  const revoke = /^\/v1\/code-graph\/upload-credentials\/([^/]+)\/revoke$/.exec(url.pathname);
  if (revoke && method === 'POST') {
    const credential = held.find((c) => c.credentialId === decodeURIComponent(revoke[1]!));
    const revoked = credential !== undefined && credential.revokedAt === null;
    if (credential && revoked) credential.revokedAt = new Date().toISOString();
    return json(200, { credentialId: decodeURIComponent(revoke[1]!), revoked });
  }
  throw new Error(`unexpected motir-ai call: ${method} ${u}`);
}

/** A credential Motir's maintenance minted for `repoRef`. */
function aiCredential(repoRef: string, id: string, revokedAt: string | null = null): AiCredential {
  const credential: AiCredential = {
    credentialId: id,
    name: 'motir-managed',
    displayPrefix: `cgk_${id}`,
    createdAt: '2026-11-20T00:00:00.000Z',
    revokedAt,
  };
  aiCredentials.set(repoRef, [...(aiCredentials.get(repoRef) ?? []), credential]);
  return credential;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function installGitHub(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit): Promise<Response> => {
      const u = String(url);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : null;
      calls.push({ url: u, method, body });
      if (new URL(u).origin === AI) return motirAi(u, method, body);

      if (u.includes('/access_tokens')) {
        // GitHub mints only for an installation id IT issued. A token asked for
        // under any other id — Motir's own `GithubInstallation.id` cuid above all,
        // the MOTIR-10062 defect — is the 404 production answers, never a token.
        const id = decodeURIComponent(
          /\/app\/installations\/([^/]+)\/access_tokens/.exec(u)?.[1] ?? '',
        );
        const known = await adminDb.githubInstallation.findUnique({
          where: { installationId: id },
        });
        if (!known) return json(404, { message: 'Not Found' });
        return json(200, {
          token: 'ghs_provisioning',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      // Establishing / connecting a row now syncs the project's own runner
      // group (MOTIR-1972), so this suite's GitHub has to serve those endpoints.
      const group = await runnerGroups.handle(u, method, body);
      if (group) return group;
      const repoConfig = await repoActions.handle(
        u,
        method,
        typeof init?.body === 'string' ? init.body : null,
      );
      if (repoConfig) return repoConfig;
      const orgVariable = orgVariables.handle(u, method, body);
      if (orgVariable) return orgVariable;
      if (u.endsWith('/actions/permissions') && method === 'PUT') {
        if (actionsStatus !== 204) return json(actionsStatus, { message: 'nope' });
        return new Response(null, { status: 204 });
      }
      // MOTIR-1900's collaborator invitation, which `attachRealizedRepo` fires
      // post-commit — so the fixture's own establish hop reaches it. Served (not
      // just tolerated) so the fixture builds a row the way production does; it
      // is best-effort in the service, and `hostCallSequence` ignores it.
      if (u.endsWith(`/orgs/${MOTIR_ORG}/installation`)) {
        return json(200, { id: Number(INSTALLATION_ID) });
      }
      if (u.includes('/collaborators/')) {
        return json(201, { id: 1, html_url: 'https://github.com/invitation/1' });
      }
      if (u.includes('/actions/runs/')) {
        // The workflow-jobs read the SHIPPED meter makes. One 10-minute
        // ubuntu-latest job — the amount is irrelevant here; whether it is
        // metered AT ALL is the assertion.
        return json(200, {
          total_count: 1,
          jobs: [
            {
              id: 1,
              name: 'ci',
              started_at: '2026-07-31T11:50:00.000Z',
              completed_at: '2026-07-31T12:00:00.000Z',
              labels: ['ubuntu-latest'],
              run_attempt: 1,
            },
          ],
        });
      }
      const environment = /\/repos\/([^/]+)\/([^/]+)\/environments\/([^/]+)$/.exec(u);
      if (environment && method === 'DELETE') {
        if (environmentDeleteStatus) return json(environmentDeleteStatus, { message: 'nope' });
        const key = environment.slice(1).map(decodeURIComponent).join('/');
        return environments.delete(key)
          ? new Response(null, { status: 204 })
          : json(404, { message: 'Not Found' });
      }
      if (u.endsWith('/transfer') && method === 'POST') {
        if (transferStatus !== 202) return json(transferStatus, { message: 'no such owner' });
        // GitHub answers 202 in BOTH cases; the BODY is what says where the repo
        // is, which is why the client reads `owner.login` rather than the status.
        return json(202, {
          id: 900_001,
          name: 'acme-web',
          owner: { login: transferCompletes ? NEW_OWNER : MOTIR_ORG },
        });
      }
      throw new Error(`unexpected fetch: ${method} ${u}`);
    }),
  );
}

/**
 * The takeover's OWN two host calls, in the order they were made — the instrument
 * behind the §G ordering assertion.
 *
 * ⚠️ CLASSIFIES BY EXACT ENDPOINT and drops everything else, deliberately. An
 * "everything that isn't /transfer is the Actions call" fallback silently absorbs
 * any OTHER GitHub call in the fixture's path and reports it as an extra
 * `actions` — which is exactly what happened when MOTIR-1900 wired a collaborator
 * invitation into `attachRealizedRepo`, a seam this file's fixture uses. The
 * ordering assertion must be about these two calls and nothing else, or an
 * unrelated card's new side effect breaks it.
 */
const PREVIEW_TEARDOWN_MARK = 'motir:preview-teardown';

function hostCallSequence(): string[] {
  return calls.flatMap((c) => {
    if (c.url.endsWith('/transfer') && c.method === 'POST') return ['transfer'];
    // MOTIR-5776's step, recorded by the spy the preview-teardown suite installs.
    if (c.url === PREVIEW_TEARDOWN_MARK) return ['preview_teardown'];
    if (c.url.endsWith('/actions/permissions') && c.method === 'PUT') return ['actions'];
    // MOTIR-5775's step: the preview push secret withdrawn while Motir still can.
    if (c.url.endsWith('/actions/secrets/MOTIR_FLY_PREVIEW_PUSH_TOKEN') && c.method === 'DELETE') {
      return ['preview_secret'];
    }
    return [];
  });
}

/**
 * A Motir-CREATED row, realized against the shared provisioning installation —
 * the only shape a takeover applies to. `state: 'created'` is reached through the
 * real machine (`proposed → creating → created`), never by writing the column, so
 * the fixture cannot accidentally manufacture an ownership the product could not.
 */
async function motirOwnedRow(
  fx: WorkItemFixture,
  name: string,
  opts: { repoId?: string } = {},
): Promise<{ rowId: string; repoId: string }> {
  const inst = await adminDb.githubInstallation.upsert({
    where: { installationId: INSTALLATION_ID },
    create: {
      installationId: INSTALLATION_ID,
      workspaceId: null,
      accountLogin: MOTIR_ORG,
      accountType: 'Organization',
    },
    update: {},
  });
  const repoId = opts.repoId ?? `host-${name}`;
  const mirror = await adminDb.githubRepo.create({
    data: {
      installationId: inst.id,
      workspaceId: fx.workspaceId,
      organizationId: fx.workspace.organizationId,
      repoId,
      owner: MOTIR_ORG,
      name,
      defaultBranch: 'main',
      archived: false,
    },
  });
  const row = await projectRepoSetService.addRow(fx.projectId, { role: 'web', name }, fx.ctx);
  await projectRepoSetService.markCreating(row.id, fx.ctx);
  await projectRepoSetService.attachRealizedRepo(row.id, mirror.id, fx.ctx);
  return { rowId: row.id, repoId };
}

/** A row realized by CONNECTING a repository the user already owned — the
 *  already-yours case, reached through the real `proposed → connected` hop. */
async function connectedRow(fx: WorkItemFixture, name: string): Promise<string> {
  const inst = await adminDb.githubInstallation.upsert({
    where: { installationId: `inst-user-${fx.workspaceId}` },
    create: {
      installationId: `inst-user-${fx.workspaceId}`,
      workspaceId: fx.workspaceId,
      accountLogin: NEW_OWNER,
      accountType: 'User',
    },
    update: {},
  });
  const mirror = await adminDb.githubRepo.create({
    data: {
      installationId: inst.id,
      workspaceId: fx.workspaceId,
      organizationId: fx.workspace.organizationId,
      repoId: `host-${name}`,
      owner: NEW_OWNER,
      name,
      defaultBranch: 'main',
      archived: false,
    },
  });
  const row = await projectRepoSetService.addRow(fx.projectId, { role: 'api', name }, fx.ctx);
  await projectRepoSetService.attachRealizedRepo(row.id, mirror.id, fx.ctx);
  return row.id;
}

/** Give the acting user a connected GitHub identity — the precondition a takeover
 *  has, and whose absence is the connect-prompt error. */
async function connectIdentity(fx: WorkItemFixture): Promise<void> {
  await adminDb.githubIdentity.create({
    data: {
      userId: fx.ownerId,
      githubUserId: `gh-${fx.ownerId}`,
      githubLogin: NEW_OWNER,
      accessTokenEncrypted: encryptToken('gho_user'),
    },
  });
}

async function readRow(rowId: string, fx: WorkItemFixture) {
  const rows = await projectRepoSetService.listByProject(fx.projectId, fx.ctx);
  return rows.find((r) => r.id === rowId)!;
}

beforeEach(async () => {
  await truncateAuthTables();
  calls = [];
  transferStatus = 202;
  transferCompletes = false;
  actionsStatus = 204;
  environments = new Set();
  environmentDeleteStatus = null;
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  vi.stubEnv('GITHUB_FALLBACK_ORG', MOTIR_ORG);
  vi.stubEnv('MOTIR_AI_URL', AI);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
  aiCredentials = new Map();
  aiProblem = null;
  // BOTH App identities: the takeover's own calls mint under the PROVISIONING
  // app (`Administration: write` — MOTIR-1779), while the CI meter reads a run's
  // jobs under the USER-FACING one. The metering assertion drives the shipped
  // meter, so it needs the second pair too.
  vi.stubEnv('GITHUB_STUDIO_APP_ID', '4242');
  vi.stubEnv('GITHUB_STUDIO_APP_PRIVATE_KEY', privateKey);
  vi.stubEnv('GITHUB_APP_ID', '999');
  vi.stubEnv('GITHUB_APP_PRIVATE_KEY', privateKey);
  _resetInstallationTokenCache();
  runnerGroups = createRunnerGroupFake(MOTIR_ORG);
  repoActions = createRepositoryActionsConfigFake();
  orgVariables = createActionsVariableFake(MOTIR_ORG);
  installGitHub();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

// ── §G — the ORDER of the two host calls ────────────────────────────────────

describe('the runner variable needs no unset — the ORG scope is the mechanism (MOTIR-2015)', () => {
  it('makes NO Actions-variable call on the handover path, and needs none', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    // §N.1. `MOTIR_RUNNER` is an ORGANIZATION variable, so it is a property of
    // `motir-projects` and not of the repository: the transfer moves the repo OUT
    // of the org, it stops resolving the org's variables the instant the move
    // lands, `vars.MOTIR_RUNNER` is empty in the new owner's account, and
    // `runs-on: ${{ vars.MOTIR_RUNNER || 'ubuntu-latest' }}` falls back on its own.
    //
    // This asserts the ABSENCE deliberately, because the absence is the design.
    // A REPOSITORY variable would travel with the repo and take PRECEDENCE, so the
    // handed-over repo would keep asking for `motir-runner` in an account where no
    // runner will ever register — and a job nobody can serve does not fail, it
    // QUEUES until GitHub expires it at 24 hours. If a future card ever introduces
    // a repo-scoped `MOTIR_RUNNER` (§7.3's per-project-label fallback), this test
    // is what will fail, and the unset belongs in this saga, ordered BEFORE the
    // transfer for the same reason §G orders the Actions re-enable before it.
    //
    // The one repository-variable call the handover DOES make is the SCIP upload
    // credential's withdrawal (MOTIR-12339): its two variables are deleted because
    // they travel with the repo. Nothing ever writes a runner variable here.
    const scip = new Set<string>(SCIP_UPLOAD_VARIABLES);
    expect(
      calls.filter(
        (c) =>
          c.url.includes('/actions/variables') &&
          !(c.method === 'DELETE' && scip.has(c.url.split('/').pop()!)),
      ),
    ).toEqual([]);
  });
});

describe('the SCIP upload credential withdrawn before the transfer (MOTIR-12339)', () => {
  const FULL_NAME = `${MOTIR_ORG}/acme-web`;
  function scipSequence(): string[] {
    return calls.flatMap((c) => {
      if (c.url.endsWith('/transfer') && c.method === 'POST') return ['transfer'];
      if (c.url.endsWith('/actions/permissions') && c.method === 'PUT') return ['actions'];
      const named = /\/actions\/(secrets|variables)\/([A-Z_]+)$/.exec(c.url);
      if (named && c.method === 'DELETE') return [`delete:${named[2]}`];
      const revoked = /\/upload-credentials\/([^/]+)\/revoke$/.exec(c.url);
      if (revoked && c.method === 'POST') return [`revoke:${revoked[1]}`];
      return [];
    });
  }

  it('deletes the secret and both variables, then revokes every live credential, after the re-enable and before the transfer', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    const current = aiCredential(FULL_NAME, 'cred_1');
    const pending = aiCredential(FULL_NAME, 'cred_2');
    aiCredential(FULL_NAME, 'cred_0', '2026-11-19T00:00:00.000Z');
    repoActions.variables(FULL_NAME).set(CODEGRAPH_REPOSITORY_ID_VARIABLE, 'cgr_1');
    repoActions.variables(FULL_NAME).set(CODEGRAPH_UPLOAD_URL_VARIABLE, 'https://cg.test');
    await adminDb.projectRepo.update({
      where: { id: rowId },
      data: { scipUploadInstalledCredentialId: 'cred_1' },
    });

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    expect(scipSequence()).toEqual([
      'actions',
      `delete:${SCIP_UPLOAD_TOKEN_SECRET}`,
      `delete:${CODEGRAPH_REPOSITORY_ID_VARIABLE}`,
      `delete:${CODEGRAPH_UPLOAD_URL_VARIABLE}`,
      'revoke:cred_1',
      'revoke:cred_2',
      'transfer',
    ]);
    expect(current.revokedAt).not.toBeNull();
    expect(pending.revokedAt).not.toBeNull();
    expect(repoActions.variables(FULL_NAME).size).toBe(0);
    const row = await adminDb.projectRepo.findUniqueOrThrow({ where: { id: rowId } });
    expect(row.scipUploadInstalledCredentialId).toBeNull();
  });

  it('fails the takeover, with no transfer, when a delete fails', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    repoActions.failNext('DELETE', `/secrets/${SCIP_UPLOAD_TOKEN_SECRET}`, 500);

    const refusal = projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);
    await expect(refusal).rejects.toBeInstanceOf(RepoTransferRefusedError);
    await expect(refusal).rejects.toThrow(/SCIP upload credential/);
    expect(scipSequence()).not.toContain('transfer');
    expect((await readRow(rowId, fx)).takeover).toMatchObject({ state: 'failed' });
  });

  it('fails the takeover, with no transfer, when the code graph cannot revoke', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    const live = aiCredential(FULL_NAME, 'cred_1');
    aiProblem = 'codegraph_unavailable';

    const refusal = projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);
    await expect(refusal).rejects.toBeInstanceOf(RepoTransferRefusedError);
    await expect(refusal).rejects.toThrow(/SCIP upload credential/);
    expect(scipSequence()).not.toContain('transfer');
    expect(live.revokedAt).toBeNull();
    expect((await readRow(rowId, fx)).takeover).toMatchObject({ state: 'failed' });
  });
});

describe('previews off before the transfer (MOTIR-5775)', () => {
  /** A Motir-created Fly-hosted row with previews switched on. */
  async function previewedRow(fx: WorkItemFixture) {
    vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
    resetHostingFakes();
    resetDatabaseFakes();
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    await projectRepoSetService.setHosting(
      rowId,
      { target: 'fly', useCase: 'mvp', size: 'small' },
      fx.ctx,
    );
    expect((await previewEnablementService.enable(rowId)).outcome).toBe('enabled');
    calls.length = 0;
    return rowId;
  }
  const fly = () => getHostingDeployPort('fly') as HostingDeployPort & FakeHostingControls;

  it('revokes the token and deletes the secret AFTER the re-enable and BEFORE the transfer', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const rowId = await previewedRow(fx);

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    // The saga's own step list, in the order it ran.
    expect(hostCallSequence()).toEqual(['actions', 'preview_secret', 'transfer']);
    expect(fly().liveCredentials(`mh-${rowId}-pv`)).toBe(0);
    expect(repoActions.secrets(`${MOTIR_ORG}/acme-web`).size).toBe(0);
    expect(repoActions.variables(`${MOTIR_ORG}/acme-web`).size).toBe(0);
    // The org switch serves every hosted repository; it is not touched.
    expect(orgVariables.variables.get('MOTIR_HOSTING_BUILD')).toMatchObject({ value: 'on' });
  });

  it.each([
    ['the revoke', () => fly().failNext('revokeDeployCredentials'), /revoke_push_credentials/],
    [
      'the secret delete',
      () => repoActions.failNext('DELETE', '/secrets/MOTIR_FLY_PREVIEW_PUSH_TOKEN', 403),
      /delete_push_secret/,
    ],
  ])('fails the saga, with no transfer, when %s fails', async (_label, fail, step) => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const rowId = await previewedRow(fx);
    fail();

    const refusal = projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);
    await expect(refusal).rejects.toBeInstanceOf(RepoTransferRefusedError);
    await expect(refusal).rejects.toThrow(step);
    expect(hostCallSequence()).not.toContain('transfer');
    expect((await readRow(rowId, fx)).takeover).toMatchObject({ state: 'failed' });
  });
});

describe('previews torn down before the transfer (MOTIR-5776)', () => {
  const fly = () => getHostingDeployPort('fly') as HostingDeployPort & FakeHostingControls;
  const neon = () => getDatabasePort('neon') as unknown as FakeDatabaseControls;

  /** A previewed row with one live preview whose app exists. */
  async function previewedRowWithPreview(fx: WorkItemFixture) {
    vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
    resetHostingFakes();
    resetDatabaseFakes();
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    await projectRepoSetService.setHosting(
      rowId,
      { target: 'fly', useCase: 'mvp', size: 'small' },
      fx.ctx,
    );
    expect((await previewEnablementService.enable(rowId)).outcome).toBe('enabled');
    const { githubRepoId } = await adminDb.projectRepo.findUniqueOrThrow({
      where: { id: rowId },
      select: { githubRepoId: true },
    });
    const app = await fly().ensureApp({
      repositoryId: rowId,
      environment: { kind: 'preview', pullRequest: 3 },
    });
    await adminDb.previewDeployment.create({
      data: {
        workspaceId: fx.workspaceId,
        repoId: githubRepoId!,
        pullRequestNumber: 3,
        headSha: 'f'.repeat(40),
        host: 'pr-3--acme-web.preview.motir.site',
        state: 'ready',
        flyAppName: app.appRef,
      },
    });
    const teardown = previewLifecycleService.teardownRepository.bind(previewLifecycleService);
    const spy = vi
      .spyOn(previewLifecycleService, 'teardownRepository')
      .mockImplementation(async (...args) => {
        calls.push({ url: PREVIEW_TEARDOWN_MARK, method: 'CALL', body: null });
        return teardown(...args);
      });
    calls.length = 0;
    return { rowId, appRef: app.appRef, spy };
  }

  it('closes every preview and destroys the image app and the Neon project AFTER disable, BEFORE the transfer', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, appRef, spy } = await previewedRowWithPreview(fx);

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    expect(hostCallSequence()).toEqual([
      'actions',
      'preview_secret',
      'preview_teardown',
      'transfer',
    ]);
    // Handed the namespace disable has since cleared from the row.
    expect(spy).toHaveBeenCalledWith(rowId, { pushNamespace: `mh-${rowId}-pv` });
    expect(await adminDb.previewDeployment.findFirstOrThrow()).toMatchObject({
      state: 'closed',
      flyAppName: null,
    });
    expect(fly().app(appRef)).toBeUndefined();
    expect(fly().pushNamespaces()).toEqual([]);
    expect(neon().databases()).toEqual([]);
  });

  it('a teardown that does not finish does not stop the handover', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await previewedRowWithPreview(fx);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fly().failNext('destroyApp');

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);
    expect(hostCallSequence()).toEqual([
      'actions',
      'preview_secret',
      'preview_teardown',
      'transfer',
    ]);
    // Committed closed before its teardown, so the reaper finishes it.
    expect((await adminDb.previewDeployment.findFirstOrThrow()).state).toBe('closed');
  });
});

describe('the Actions re-enable', () => {
  it('happens BEFORE the transfer — the ordering §G makes binding', async () => {
    // The whole point: once the repo leaves Motir's org, the provisioning App's
    // `Administration: write` no longer reaches it, so a re-enable issued after
    // the transfer would 404 and the repo would arrive at its new owner with
    // Actions dead. This asserts the ORDER, not the end state — an end-state
    // assertion passes with the bug.
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    expect(hostCallSequence()).toEqual(['actions', 'transfer']);
  });

  it('mints its token for GitHub\u2019s NUMERIC installation id, never Motir\u2019s cuid (MOTIR-10062)', async () => {
    // The mirror row's `installationId` is the foreign key to
    // `GithubInstallation.id` — a cuid GitHub has never heard of. The token must be
    // minted for the installation's own `installationId`, the id GitHub issued.
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    const cuid = (
      await adminDb.githubInstallation.findUniqueOrThrow({
        where: { installationId: INSTALLATION_ID },
      })
    ).id;

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    const minted = calls.filter((c) => c.url.includes('/access_tokens')).map((c) => c.url);
    expect(minted).toContain(
      `https://api.github.com/app/installations/${INSTALLATION_ID}/access_tokens`,
    );
    expect(minted.some((u) => u.includes(cuid))).toBe(false);
    expect(hostCallSequence()).toEqual(['actions', 'transfer']);
  });

  it('fails the takeover, calling nothing, when the installation is no longer on record', async () => {
    // Nothing on GitHub can be addressed without the installation GitHub issued,
    // so the row records `failed` with its reason and is never transferred.
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    vi.spyOn(githubInstallationRepository, 'findHostInstallationIdsByIds').mockResolvedValue(
      new Map(),
    );

    await expect(
      projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx),
    ).rejects.toBeInstanceOf(RepoTransferRefusedError);

    expect(hostCallSequence()).toEqual([]);
    const row = await readRow(rowId, fx);
    expect(row.takeover).toMatchObject({ state: 'failed' });
    expect(row.takeover?.failureReason).toMatch(/installation/);
  });

  it('re-enables UNCONDITIONALLY — even for a repo Motir had PAUSED at exhaustion', async () => {
    // §G: "the transfer RESUMES Actions on the repository, unconditionally — even
    // while the org is still exhausted." Once GitHub bills the user, Motir has no
    // reason to hold their CI off.
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    // Stage the MOTIR-1907 pause: intent disabled, already asserted on the host.
    await withWorkspaceContext({ userId: fx.ownerId, workspaceId: fx.workspaceId }, async (tx) => {
      await projectRepoRepository.setCiActionsIntent([rowId], true, new Date(), tx);
      await projectRepoRepository.markCiActionsApplied(rowId, tx);
    });

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    const enable = calls.find((c) => c.url.endsWith('/actions/permissions'));
    expect(enable?.body).toEqual({ enabled: true });

    // And the stored INTENT is cleared, or MOTIR-1907's sweep would re-assert the
    // disable Motir just deliberately lifted — a real re-pause of the user's CI.
    const persisted = await adminDb.projectRepo.findUniqueOrThrow({ where: { id: rowId } });
    expect(persisted.ciActionsDisabled).toBe(false);
    expect(persisted.ciActionsAppliedAt?.getTime()).toBe(persisted.ciActionsIntentAt?.getTime());
  });

  it('does NOT transfer when the re-enable fails — the repo stays Motir-reachable', async () => {
    // Transferring after a failed re-enable would strand the repository: Motir can
    // no longer reach it to fix what it just failed to do.
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    actionsStatus = 500;

    await expect(
      projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx),
    ).rejects.toBeInstanceOf(RepoTransferRefusedError);

    expect(hostCallSequence()).toEqual(['actions']);
    const row = await readRow(rowId, fx);
    expect(row.takeover).toMatchObject({ state: 'failed' });
    expect(row.takeover?.failureReason).toBeTruthy();
  });
});

// ── The asynchronous transfer + its confirmation ────────────────────────────

describe('the transfer', () => {
  it('lands in `transfer_pending` for a personal target — never an optimistic done', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');

    const out = await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    expect(out.state).toBe('transfer_pending');
    expect(out.transferAccepted).toBe(false);
    const row = await readRow(rowId, fx);
    expect(row.takeover).toMatchObject({ state: 'transfer_pending', targetOwner: NEW_OWNER });
    // NOT transferred yet — the accept has not happened.
    expect(row.takeover?.transferredAt).toBeNull();
  });

  it('skips straight to `awaiting_reinstall` when GitHub reports the new owner already', async () => {
    // An ORG target usually needs no acceptance, and GitHub says so in the body.
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    transferCompletes = true;

    const out = await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    expect(out).toMatchObject({ state: 'awaiting_reinstall', transferAccepted: true });
  });

  it('records `failed` WITH ITS REASON when GitHub refuses, and stays re-promptable', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    transferStatus = 422;

    await expect(
      projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx),
    ).rejects.toBeInstanceOf(RepoTransferRefusedError);

    const failed = await readRow(rowId, fx);
    expect(failed.takeover?.state).toBe('failed');
    expect(failed.takeover?.failureReason).toContain('422');

    // RE-PROMPTABLE: asking again restarts the saga rather than wedging.
    transferStatus = 202;
    const retried = await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);
    expect(retried.state).toBe('transfer_pending');
    // And the retry does not carry the previous attempt's excuse.
    expect((await readRow(rowId, fx)).takeover?.failureReason).toBeNull();
  });
});

// ── The `repository` transferred webhook ────────────────────────────────────

describe('the `repository` transferred delivery', () => {
  async function deliver(repoId: string, owner = NEW_OWNER) {
    return githubWebhookService.handleEvent('repository', {
      action: 'transferred',
      repository: {
        id: repoId,
        name: 'acme-web',
        default_branch: 'main',
        owner: { login: owner },
      },
    });
  }

  it('advances `transfer_pending → awaiting_reinstall` and re-stamps the mirror', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, repoId } = await motirOwnedRow(fx, 'acme-web');
    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    expect(await deliver(repoId)).toEqual({ event: 'repository', outcome: 'applied' });

    const row = await readRow(rowId, fx);
    expect(row.takeover?.state).toBe('awaiting_reinstall');
    expect(row.takeover?.transferredAt).not.toBeNull();
    // The mirror now says the repo is THEIRS — which is also what silently drops
    // the row out of MOTIR-1907's pause fan-out (it re-checks the owner at call
    // time), with no code in this card doing the excluding.
    const githubRepoRow = await adminDb.githubRepo.findFirstOrThrow({ where: { repoId } });
    expect(githubRepoRow).toMatchObject({
      owner: NEW_OWNER,
    });
  });

  it('is IDEMPOTENT under redelivery — a second delivery does not re-advance', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, repoId } = await motirOwnedRow(fx, 'acme-web');
    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    await deliver(repoId);
    const afterFirst = await adminDb.projectRepo.findUniqueOrThrow({ where: { id: rowId } });

    expect(await deliver(repoId)).toEqual({ event: 'repository', outcome: 'already_applied' });

    const afterSecond = await adminDb.projectRepo.findUniqueOrThrow({ where: { id: rowId } });
    expect(afterSecond.takeoverState).toBe('awaiting_reinstall');
    // The stamp did not move — a redelivery is a no-op, not a re-application.
    expect(afterSecond.takeoverTransferredAt?.getTime()).toBe(
      afterFirst.takeoverTransferredAt?.getTime(),
    );
  });

  it('updates the mirror but drives NO saga for a transfer to an owner nobody asked for', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, repoId } = await motirOwnedRow(fx, 'acme-web');
    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    expect(await deliver(repoId, 'someone-else')).toEqual({
      event: 'repository',
      outcome: 'owner_mismatch',
    });

    // The coordinates are a FACT and are recorded; the saga is not advanced by a
    // move Motir did not request.
    const githubRepoRow2 = await adminDb.githubRepo.findFirstOrThrow({ where: { repoId } });
    expect(githubRepoRow2).toMatchObject({
      owner: 'someone-else',
    });
    expect((await readRow(rowId, fx)).takeover?.state).toBe('transfer_pending');
  });

  it('acks a repository it does not know rather than 500ing GitHub into retries', async () => {
    expect(await deliver('host-nobody')).toEqual({ event: 'repository', outcome: 'unknown_repo' });
  });

  it('ignores every non-`transferred` repository action', async () => {
    const result = await githubWebhookService.handleEvent('repository', {
      action: 'created',
      repository: { id: '1', name: 'x', owner: { login: 'y' } },
    });
    expect(result).toMatchObject({ event: 'ignored' });
  });

  // A webhook body is the one input Motir does not control, so every field the
  // handler reads is asserted to degrade into a typed `malformed` no-op rather
  // than a 500 — a 500 makes GitHub retry a delivery no retry can fix.
  it.each([
    ['no repository object at all', { action: 'transferred' }],
    ['a repository that is not an object', { action: 'transferred', repository: 'nope' }],
    [
      'no repository id',
      { action: 'transferred', repository: { name: 'x', owner: { login: 'y' } } },
    ],
    ['no owner object', { action: 'transferred', repository: { id: '1', name: 'x' } }],
    [
      'a non-string owner login',
      { action: 'transferred', repository: { id: '1', name: 'x', owner: { login: 42 } } },
    ],
    [
      'a non-string repo name',
      { action: 'transferred', repository: { id: '1', name: null, owner: { login: 'y' } } },
    ],
  ])('is a typed no-op for a delivery with %s', async (_label, body) => {
    expect(await githubWebhookService.handleEvent('repository', body)).toEqual({
      event: 'repository',
      outcome: 'malformed',
    });
  });

  it('accepts a NUMERIC repository id, as GitHub actually sends it', async () => {
    // The mirror stores the id as a string; GitHub sends a JSON number. Coercing
    // is what lets the row be found at all — a bug here reads as `unknown_repo`.
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web', { repoId: '900001' });
    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    const result = await githubWebhookService.handleEvent('repository', {
      action: 'transferred',
      // A NUMBER, not a string — and no `default_branch`, which is optional.
      repository: { id: 900001, name: 'acme-web', owner: { login: NEW_OWNER } },
    });

    expect(result).toEqual({ event: 'repository', outcome: 'applied' });
    // The optional branch was absent, so the stored one is left alone.
    expect(
      await adminDb.githubRepo.findFirstOrThrow({ where: { repoId: '900001' } }),
    ).toMatchObject({
      owner: NEW_OWNER,
      defaultBranch: 'main',
      archived: false,
    });
  });
});

// ── `done` requires the loop to have SURVIVED ───────────────────────────────

describe('completing the handoff', () => {
  it('does NOT settle on the transfer alone — an uninstalled App is a broken loop', async () => {
    // The load-bearing detail of the whole card: a GitHub App installation is
    // ACCOUNT-scoped, so a transferred repo with no installation under its new
    // owner cannot be dispatched to and cannot be indexed. Calling that `done`
    // would report a broken loop as a finished handoff.
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, repoId } = await motirOwnedRow(fx, 'acme-web');
    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);
    await githubWebhookService.handleEvent('repository', {
      action: 'transferred',
      repository: { id: repoId, name: 'acme-web', owner: { login: NEW_OWNER } },
    });

    const probed = await projectRepoTakeoverService.completeIfReinstalled(rowId, fx.ctx);

    expect(probed.takeover?.state).toBe('awaiting_reinstall');
    expect(probed.takeover?.completedAt).toBeNull();
  });

  it('settles `done` once an installation exists under the new owner', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, repoId } = await motirOwnedRow(fx, 'acme-web');
    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);
    await githubWebhookService.handleEvent('repository', {
      action: 'transferred',
      repository: { id: repoId, name: 'acme-web', owner: { login: NEW_OWNER } },
    });

    // The user installs the Motir App on their own account and selects the repo.
    await adminDb.githubInstallation.create({
      data: {
        installationId: 'inst-new-owner',
        workspaceId: fx.workspaceId,
        accountLogin: NEW_OWNER,
        accountType: 'User',
      },
    });

    const done = await projectRepoTakeoverService.completeIfReinstalled(rowId, fx.ctx);

    expect(done.takeover?.state).toBe('done');
    expect(done.takeover?.completedAt).not.toBeNull();
    // Re-probing a settled row is a clean no-op, so the surface may poll freely.
    expect(
      (await projectRepoTakeoverService.completeIfReinstalled(rowId, fx.ctx)).takeover?.state,
    ).toBe('done');
  });

  it('matches the installation login case-INSENSITIVELY, as GitHub logins are', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, repoId } = await motirOwnedRow(fx, 'acme-web');
    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER.toUpperCase(), fx.ctx);
    await githubWebhookService.handleEvent('repository', {
      action: 'transferred',
      repository: { id: repoId, name: 'acme-web', owner: { login: NEW_OWNER } },
    });
    await adminDb.githubInstallation.create({
      data: {
        installationId: 'inst-new-owner',
        workspaceId: fx.workspaceId,
        accountLogin: NEW_OWNER,
        accountType: 'User',
      },
    });

    expect(
      (await projectRepoTakeoverService.completeIfReinstalled(rowId, fx.ctx)).takeover?.state,
    ).toBe('done');
  });
});

// ── Per-ROW, not per-project ────────────────────────────────────────────────

describe('a set with mixed ownership', () => {
  it('is a clean NO-OP for a connect-existing row — it is already yours', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const rowId = await connectedRow(fx, 'my-own-api');
    // The ARRANGEMENT itself now talks to GitHub — connecting a row syncs the
    // project's runner group (MOTIR-1972) — so the "nothing was called"
    // assertion below is scoped to what the ACT does, not to the whole test.
    calls.length = 0;

    const err = await projectRepoTakeoverService
      .requestTakeover(rowId, NEW_OWNER, fx.ctx)
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ProjectRepoNotTransferableError);
    // The REASON is what lets the surface render this as the calm already-yours
    // state rather than as a failure.
    expect((err as ProjectRepoNotTransferableError).reason).toBe('already_yours');
    // Nothing was called and nothing was written.
    expect(calls).toHaveLength(0);
  });

  it('leaves the OTHER rows untouched and working when one is taken over', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const first = await motirOwnedRow(fx, 'acme-web');
    const second = await motirOwnedRow(fx, 'acme-api', { repoId: 'host-acme-api' });

    await projectRepoTakeoverService.requestTakeover(first.rowId, NEW_OWNER, fx.ctx);

    const other = await readRow(second.rowId, fx);
    expect(other.takeover).toBeNull();
    expect(other).toMatchObject({ state: 'created', established: true });
    expect(other.realizedRepo).toMatchObject({ owner: MOTIR_ORG });
  });

  it('refuses a row with no repository on the host at all', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const row = await projectRepoSetService.addRow(
      fx.projectId,
      { role: 'web', name: 'not-yet' },
      fx.ctx,
    );

    const err = await projectRepoTakeoverService
      .requestTakeover(row.id, NEW_OWNER, fx.ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProjectRepoNotTransferableError);
    expect((err as ProjectRepoNotTransferableError).reason).toBe('not_realized');
  });
});

// ── The connect prompt, not a failure ───────────────────────────────────────

describe('a user with no connected GitHub identity', () => {
  it('gets the typed connect-prompt error, and nothing is called or written', async () => {
    const fx = await makeWorkItemFixture();
    const { rowId } = await motirOwnedRow(fx, 'acme-web');
    // See above: establishing the row syncs the project's runner group, so the
    // assertion is about the ACT, not the arrangement.
    calls.length = 0;

    await expect(
      projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx),
    ).rejects.toBeInstanceOf(GithubIdentityRequiredError);

    expect(calls).toHaveLength(0);
    expect((await readRow(rowId, fx)).takeover).toBeNull();
  });
});

// ── Concurrency ─────────────────────────────────────────────────────────────

describe('two simultaneous takeover requests for one row', () => {
  it('produce ONE consistent outcome and no lost update', async () => {
    // The claim is a locked read-derived write: the legality of STARTING is
    // derived from the current takeover state, so that state must not move
    // between the read and the write.
    //
    // ⚠️ THE WARM-UP IS LOAD-BEARING, not tidiness. Without it the two calls do
    // NOT overlap: each one's pre-transaction work (the identity read, the access
    // check, and Prisma opening a fresh pooled connection) takes long enough that
    // the first claim COMMITS before the second one begins, so the test passes
    // with the lock deleted — proving nothing. Mutation-checked: with the warm-up
    // in place, removing `lockById` makes this fail (both claims succeed); with
    // the warm-up removed, it passes either way.
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await motirOwnedRow(fx, 'acme-web');

    // Warm the pool AND every read the claim makes before it opens its
    // transaction, so both racers arrive at the row at the same moment.
    await Promise.all([
      projectRepoTakeoverService.completeIfReinstalled(rowId, fx.ctx),
      projectRepoTakeoverService.completeIfReinstalled(rowId, fx.ctx),
      projectRepoTakeoverService.completeIfReinstalled(rowId, fx.ctx),
      projectRepoTakeoverService.completeIfReinstalled(rowId, fx.ctx),
    ]);

    const results = await Promise.allSettled([
      projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx),
      projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx),
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    expect(
      (results.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason,
    ).toBeInstanceOf(ProjectRepoTakeoverStateError);
    // Exactly ONE transfer was issued for one repository.
    expect(hostCallSequence().filter((c) => c === 'transfer')).toHaveLength(1);
  });
});

// ── Metering stops at the transfer, with NO metering code change ────────────

describe('the CI meter', () => {
  /** Drive the SHIPPED meter with a completed run for `owner/acme-web`. */
  async function meterRun(owner: string, runId: string, repoId: string) {
    return ciMinutesMeterService.meterWorkflowRun(
      {
        providerRepoId: repoId,
        runId,
        attempt: 1,
        repoOwner: owner,
        repoName: 'acme-web',
        workflowName: 'CI',
        completedAt: new Date('2026-07-31T12:00:00.000Z'),
      },
      INSTALLATION_ID,
    );
  }

  it('meters a run under Motir\u2019s org and NONE after the owner changes \u2014 no branch here', async () => {
    // `ci-minutes-allowance.md` \u00a75.1/\u00a75.5 gate metering on the RUN's own repository
    // owner, so the transfer stops the billing with NO code in this card. This
    // asserts the property against the SHIPPED gate; if a later change moved the
    // gate onto the mirror (or onto a project column), this is what would go red.
    vi.stubEnv('MOTIR_CLOUD', 'true');
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { repoId } = await motirOwnedRow(fx, 'acme-web');

    const before = await meterRun(MOTIR_ORG, '7001', repoId);
    // The same repository, one transfer later: GitHub now reports the run under
    // the USER's login, and that is the only thing that changed.
    const after = await meterRun(NEW_OWNER, '7002', repoId);

    expect(before.outcome).toBe('metered');
    expect(after).toEqual({ outcome: 'not_metered', reason: 'foreign_owner' });
    const ciWorkflowRunUsageCount = await adminDb.ciWorkflowRunUsage.count();
    expect(ciWorkflowRunUsageCount).toBe(1);
  });
});

// ── The `repository` ARCHIVED / UNARCHIVED delivery (MOTIR-1959) ─────────────
//
// The same event the takeover saga listens on carries a second, independent
// fact: whether the repository still accepts writes. It matters here rather than
// only at establish time because archiving is something the repository's OWNER
// does, typically long after the row settled — which is precisely the MOTIR-1956
// incident, and the reason a state recorded once and never refreshed would be a
// guard in name only.
describe('the `repository` archived / unarchived delivery', () => {
  async function deliver(action: 'archived' | 'unarchived', repoId: string) {
    return githubWebhookService.handleEvent('repository', {
      action,
      repository: { id: repoId, name: 'acme-web', owner: { login: MOTIR_ORG } },
    });
  }

  const mirror = (repoId: string) => adminDb.githubRepo.findFirst({ where: { repoId } });

  it('flips the mirror row and reports it applied', async () => {
    const fx = await makeWorkItemFixture();
    const { repoId } = await motirOwnedRow(fx, 'acme-web');
    expect((await mirror(repoId))?.archived).toBe(false);

    expect(await deliver('archived', repoId)).toEqual({
      event: 'repository',
      outcome: 'archived_applied',
    });
    expect((await mirror(repoId))?.archived).toBe(true);
  });

  it('flips it BACK on `unarchived` — the recorded state follows the host both ways', async () => {
    const fx = await makeWorkItemFixture();
    const { repoId } = await motirOwnedRow(fx, 'acme-web');
    await deliver('archived', repoId);

    expect(await deliver('unarchived', repoId)).toEqual({
      event: 'repository',
      outcome: 'archived_applied',
    });
    expect((await mirror(repoId))?.archived).toBe(false);
  });

  it('is idempotent under REDELIVERY', async () => {
    // GitHub retries. A second delivery writes the same value rather than
    // throwing, so a retry can never be the thing that breaks the mirror.
    const fx = await makeWorkItemFixture();
    const { repoId } = await motirOwnedRow(fx, 'acme-web');
    await deliver('archived', repoId);
    expect(await deliver('archived', repoId)).toEqual({
      event: 'repository',
      outcome: 'archived_applied',
    });
    expect((await mirror(repoId))?.archived).toBe(true);
  });

  it('NEVER throws for a repository Motir does not mirror', async () => {
    // The shared provisioning installation sees deliveries for repositories that
    // belong to no project row; a 500 here would make GitHub retry a delivery no
    // retry can fix. Same answer the transfer path gives.
    expect(await deliver('archived', 'host-nobody')).toEqual({
      event: 'repository',
      outcome: 'unknown_repo',
    });
  });

  it('reports `malformed` for a delivery carrying no repository id', async () => {
    expect(await githubWebhookService.handleEvent('repository', { action: 'archived' })).toEqual({
      event: 'repository',
      outcome: 'malformed',
    });
  });

  it('leaves an unrelated `repository` action ignored, exactly as before', async () => {
    // The two handled actions must not swallow the rest of the event: a
    // `renamed` / `edited` delivery is still a fast 2xx no-op.
    expect(
      await githubWebhookService.handleEvent('repository', {
        action: 'renamed',
        repository: { id: 'host-acme-web' },
      }),
    ).toEqual({ event: 'ignored', reason: 'unhandled_repository_action:renamed' });
  });
});

// ── A serverless or Fly app's grace window (MOTIR-12132) ────────────────────

describe('a serverless or Fly app at takeover (MOTIR-12132)', () => {
  const DAY = 86_400_000;
  const fly = () => getHostingDeployPort('fly') as HostingDeployPort & FakeHostingControls;
  const FULL = `${MOTIR_ORG}/acme-web`;

  /** A Fly-hosted row with production switched on: its application, a live
   *  deploy token, the `production` environment and both variables. */
  async function productionRow(fx: WorkItemFixture, target: 'fly' | 'serverless' | 'aws' = 'fly') {
    vi.stubEnv('MOTIR_FLEET_ORCHESTRATOR', 'fake');
    resetHostingFakes();
    resetDatabaseFakes();
    const { rowId, repoId } = await motirOwnedRow(fx, 'acme-web');
    await projectRepoSetService.setHosting(
      rowId,
      { target, useCase: 'mvp', size: 'small' },
      fx.ctx,
    );
    const app = await fly().ensureApp({ repositoryId: rowId, environment: { kind: 'production' } });
    await fly().mintDeployCredential({ pushNamespace: app.pushNamespace });
    const at = new Date('2026-11-01T00:00:00Z');
    const application = await adminDb.hostedApplication.create({
      data: {
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        projectRepositoryId: rowId,
        target,
        slug: 'acme-web',
        productionAppName: app.appRef,
        productionEnabledAt: at,
        productionTokenMintedAt: at,
      },
    });
    environments.add(`${FULL}/production`);
    repoActions.variables(FULL).set('MOTIR_HOSTING_IMAGE_PRODUCTION', 'registry.fly.io/x');
    repoActions.variables(FULL).set('MOTIR_HOSTING_TARGET', target);
    calls.length = 0;
    return { rowId, repoId, applicationId: application.id, pushNamespace: app.pushNamespace };
  }

  const application = (id: string) =>
    adminDb.hostedApplication.findUniqueOrThrow({ where: { id } });

  /** The grace-window steps and the transfer, in the order they ran. */
  function graceSequence(): string[] {
    // The preview step before it deletes its own variables; only the deletes
    // after the production credential's revoke are this card's.
    let revoked = false;
    return calls.flatMap((c) => {
      if (c.url === 'motir:revoke') revoked = true;
      if (c.url.startsWith('motir:')) return [c.url.slice('motir:'.length)];
      if (c.url.endsWith('/environments/production') && c.method === 'DELETE') {
        return ['delete_environment'];
      }
      const variable = /\/actions\/variables\/([A-Z_]+)$/.exec(c.url);
      if (variable && c.method === 'DELETE' && revoked) return [`delete_variable:${variable[1]}`];
      if (c.url.endsWith('/transfer') && c.method === 'POST') return ['transfer'];
      return [];
    });
  }

  /** Mark the state write and the revoke in the call log. */
  function markSteps() {
    const setState = hostedApplicationRepository.setStateIfIn.bind(hostedApplicationRepository);
    vi.spyOn(hostedApplicationRepository, 'setStateIfIn').mockImplementation(async (...args) => {
      calls.push({ url: `motir:state:${args[2]}`, method: 'CALL', body: null });
      return setState(...args);
    });
    const port = fly();
    const revoke = port.revokeDeployCredentials.bind(port);
    vi.spyOn(port, 'revokeDeployCredentials').mockImplementation(async (input) => {
      calls.push({ url: 'motir:revoke', method: 'CALL', body: null });
      return revoke(input);
    });
  }

  /** Count the `transferred` notices actually sent. */
  function countNotices() {
    const send = hostedApplicationHandoverService.sendGraceNotice.bind(
      hostedApplicationHandoverService,
    );
    const sent: string[] = [];
    vi.spyOn(hostedApplicationHandoverService, 'sendGraceNotice').mockImplementation(
      async (notice) => {
        if (notice) sent.push(notice.applicationId);
        return send(notice);
      },
    );
    return sent;
  }

  async function deliver(repoId: string) {
    return githubWebhookService.handleEvent('repository', {
      action: 'transferred',
      repository: {
        id: repoId,
        name: 'acme-web',
        default_branch: 'main',
        owner: { login: NEW_OWNER },
      },
    });
  }

  it('freezes the app, then withdraws the credential, the environment and both variables, BEFORE the transfer', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, applicationId, pushNamespace } = await productionRow(fx);
    markSteps();

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    expect(graceSequence()).toEqual([
      'state:handing_over',
      'revoke',
      'delete_environment',
      'delete_variable:MOTIR_HOSTING_IMAGE_PRODUCTION',
      'delete_variable:MOTIR_HOSTING_TARGET',
      'transfer',
    ]);
    expect(fly().liveCredentials(pushNamespace)).toBe(0);
    expect(environments.size).toBe(0);
    expect(repoActions.variables(FULL).size).toBe(0);
    // A personal target awaits its accept: deploys stay frozen, nothing starts.
    expect(await application(applicationId)).toMatchObject({
      state: 'handing_over',
      stopsAt: null,
    });
  });

  it.each([
    [
      'the environment delete',
      () => {
        environmentDeleteStatus = 403;
      },
      /delete_environment/,
    ],
    ['the credential revoke', () => fly().failNext('revokeDeployCredentials'), /revoke_credential/],
    [
      'a variable delete',
      () => repoActions.failNext('DELETE', '/variables/MOTIR_HOSTING_IMAGE_PRODUCTION', 500),
      /delete_variables/,
    ],
  ])(
    'fails the saga before the transfer when %s fails, and puts the app back',
    async (_l, fail, step) => {
      const fx = await makeWorkItemFixture();
      await connectIdentity(fx);
      const { rowId, applicationId } = await productionRow(fx);
      fail();

      const refusal = projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);
      await expect(refusal).rejects.toBeInstanceOf(RepoTransferRefusedError);
      await expect(refusal).rejects.toThrow(step);
      expect(calls.some((c) => c.url.endsWith('/transfer'))).toBe(false);
      expect((await readRow(rowId, fx)).takeover?.state).toBe('failed');
      expect(await application(applicationId)).toMatchObject({
        state: 'live',
        stopsAt: null,
        productionEnabledAt: null,
        productionTokenMintedAt: null,
      });
    },
  );

  it('puts the app back to live when the transfer itself is refused', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, applicationId } = await productionRow(fx);
    transferStatus = 422;

    await expect(
      projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx),
    ).rejects.toBeInstanceOf(RepoTransferRefusedError);
    expect(await application(applicationId)).toMatchObject({ state: 'live', stopsAt: null });
  });

  it('still reports the refused transfer when putting the app back fails too', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId } = await productionRow(fx);
    transferStatus = 422;
    vi.spyOn(hostedApplicationHandoverService, 'cancelPreparation').mockRejectedValue(
      new Error('db down'),
    );
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(
      projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx),
    ).rejects.toBeInstanceOf(RepoTransferRefusedError);
    expect(logged).toHaveBeenCalled();
  });

  it('starts grace when the delivery records the transfer, 30 days out, with one notice across redeliveries', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, repoId, applicationId } = await productionRow(fx);
    const sent = countNotices();
    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    expect(await deliver(repoId)).toEqual({ event: 'repository', outcome: 'applied' });
    const { takeoverTransferredAt } = await adminDb.projectRepo.findUniqueOrThrow({
      where: { id: rowId },
    });
    const app = await application(applicationId);
    expect(app.state).toBe('grace');
    expect(app.stopsAt!.getTime()).toBe(takeoverTransferredAt!.getTime() + 30 * DAY);

    expect(await deliver(repoId)).toEqual({ event: 'repository', outcome: 'already_applied' });
    expect((await application(applicationId)).stopsAt).toEqual(app.stopsAt);
    expect(sent).toEqual([applicationId]);
  });

  it('starts grace at once when GitHub reports an organisation target already moved', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, repoId, applicationId } = await productionRow(fx, 'serverless');
    const sent = countNotices();
    transferCompletes = true;

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);
    const { takeoverTransferredAt } = await adminDb.projectRepo.findUniqueOrThrow({
      where: { id: rowId },
    });
    const app = await application(applicationId);
    expect(app.state).toBe('grace');
    expect(app.stopsAt!.getTime()).toBe(takeoverTransferredAt!.getTime() + 30 * DAY);

    expect(await deliver(repoId)).toEqual({ event: 'repository', outcome: 'already_applied' });
    expect(await application(applicationId)).toMatchObject({
      state: 'grace',
      stopsAt: app.stopsAt,
    });
    expect(sent).toEqual([applicationId]);
  });

  it('leaves an AWS repository’s application and repository configuration alone', async () => {
    const fx = await makeWorkItemFixture();
    await connectIdentity(fx);
    const { rowId, applicationId } = await productionRow(fx, 'aws');
    markSteps();
    transferCompletes = true;

    await projectRepoTakeoverService.requestTakeover(rowId, NEW_OWNER, fx.ctx);

    expect(graceSequence()).toEqual(['transfer']);
    expect(environments.size).toBe(1);
    expect(await application(applicationId)).toMatchObject({ state: 'live', stopsAt: null });
  });
});
