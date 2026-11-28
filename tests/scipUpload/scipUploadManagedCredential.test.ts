import { generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import {
  MANAGED_CREDENTIAL_NAME,
  scipUploadManagedCredentialService as svc,
} from '@/lib/services/scipUploadManagedCredentialService';
import { projectRepoRepository } from '@/lib/repositories/projectRepoRepository';
import { SEED_SOURCE_FLY_STARTER, SEED_SOURCE_ORGANIZATION } from '@/lib/projectRepos/vocabulary';
import {
  CODEGRAPH_REPOSITORY_ID_VARIABLE,
  CODEGRAPH_UPLOAD_URL_VARIABLE,
  SCIP_UPLOAD_TOKEN_SECRET,
} from '@/lib/codeGraph/scipUploadActionsNames';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  createRepositoryActionsConfigFake,
  type RepositoryActionsConfigFake,
} from '../helpers/repositoryActionsConfigFake';

// Motir maintains a Motir-hosted repository's SCIP upload credential itself (Story
// MOTIR-12262 · MOTIR-12357), over the real Postgres, with motir-ai and GitHub faked
// at their HTTP edges. What is pinned, each by running it:
//   1. a first pass installs: one mint, the secret holding that credential's token,
//      both variables, and the row recording the installed id, repository id and
//      upload host — with no token in any row column or console line;
//   2. not registered (on the list or the mint) mints nothing and writes nothing to
//      GitHub, and the row waits; the pass after registration installs;
//   3. a deleted secret rotates — new credential installed, old one revoked — and a
//      count of live credentials taken at EVERY motir-ai call never exceeds two;
//   4. a deleted or drifted variable is written back with no mint and no revoke;
//   5. a failure at any step leaves `repairing` with that step, and the next pass
//      completes the install, revoking whatever a dead pass left live;
//   6. an imported row is never touched; a takeover or a hosted delete is skipped,
//      also when it starts after the pass began; a claimed row is skipped;
//   7. the sweep and the post-index entry run the pass and never throw.

const MOTIR_ORG = 'motir-projects';
const INSTALLATION_ID = '556677';
const AI = 'http://motir-ai.test';
const UPLOAD_URL = 'https://codegraph.motir.co';
const HOSTED = `${MOTIR_ORG}/acme-shop-web`;

interface FakeCredential {
  credentialId: string;
  name: string;
  displayPrefix: string;
  createdAt: string;
  revokedAt: string | null;
}

let fx: WorkItemFixture;
let repoActions: RepositoryActionsConfigFake;
let outbound: string[];
let consoleLines: string[];
let held: Map<string, FakeCredential[]>;
let registered: Set<string>;
let tokenOf: Map<string, string>;
let issued: number;
/** The most live credentials any one repository held at any motir-ai call. */
let maxLive: number;
/** Problems queued for the next matching motir-ai call: `METHOD suffix`. */
let aiFailures: Array<{ match: string; code: string; status: number }>;
/** The next mint stores its credential and then answers 503: the lost answer. */
let loseNextMint: boolean;
let onMint: (() => Promise<void>) | null;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}
function problem(code: string, status: number): Response {
  return json(status, { type: `https://motir.co/errors/${code}`, title: code, status, code });
}
function live(repoRef: string): FakeCredential[] {
  return (held.get(repoRef) ?? []).filter((c) => c.revokedAt === null);
}

async function motirAi(url: URL, method: string, body: Record<string, unknown>) {
  outbound.push(`ai:${method} ${url.pathname}`);
  for (const list of held.values()) {
    maxLive = Math.max(maxLive, list.filter((c) => c.revokedAt === null).length);
  }
  const failure = aiFailures.findIndex((f) => `${method} ${url.pathname}`.endsWith(f.match));
  if (failure >= 0) {
    const [f] = aiFailures.splice(failure, 1);
    return problem(f!.code, f!.status);
  }
  const repoRef = String(
    method === 'GET' ? url.searchParams.get('repoRef') : (body['repoRef'] ?? ''),
  );
  if (!registered.has(repoRef)) return problem('codegraph_repository_not_registered', 409);
  const list = held.get(repoRef) ?? [];
  held.set(repoRef, list);
  if (url.pathname === '/v1/code-graph/upload-credentials' && method === 'POST') {
    if (live(repoRef).length >= 5) return problem('upload_credential_limit_reached', 409);
    issued += 1;
    const token = `cgk_managed_token_${issued}_${'y'.repeat(30)}`;
    const credential: FakeCredential = {
      credentialId: `00000000-0000-4000-8000-0000000000${String(issued).padStart(2, '0')}`,
      name: String(body['name']),
      displayPrefix: token.slice(0, 12),
      createdAt: new Date(Date.UTC(2026, 10, 20, issued)).toISOString(),
      revokedAt: null,
    };
    if (onMint) await onMint();
    list.push(credential);
    tokenOf.set(credential.credentialId, token);
    maxLive = Math.max(maxLive, live(repoRef).length);
    if (loseNextMint) {
      loseNextMint = false;
      return problem('codegraph_unavailable', 503);
    }
    return json(201, {
      credentialId: credential.credentialId,
      name: credential.name,
      displayPrefix: credential.displayPrefix,
      token,
      repositoryId: 'cgr_repo_1',
      uploadUrl: UPLOAD_URL,
    });
  }
  if (url.pathname === '/v1/code-graph/upload-credentials' && method === 'GET') {
    return json(200, { repositoryId: 'cgr_repo_1', credentials: list });
  }
  const revoke = /^\/v1\/code-graph\/upload-credentials\/([^/]+)\/revoke$/.exec(url.pathname);
  if (revoke && method === 'POST') {
    const credential = list.find((c) => c.credentialId === decodeURIComponent(revoke[1]!));
    const revoked = credential !== undefined && credential.revokedAt === null;
    if (credential && revoked) credential.revokedAt = new Date().toISOString();
    return json(200, { credentialId: decodeURIComponent(revoke[1]!), revoked });
  }
  throw new Error(`unexpected motir-ai call: ${method} ${url.pathname}`);
}

function installFetch(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const raw = typeof init?.body === 'string' ? init.body : null;
      if (new URL(url).origin === AI) {
        return motirAi(
          new URL(url),
          method,
          raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
        );
      }
      outbound.push(`github:${method} ${url}`);
      if (url.includes('/access_tokens')) {
        return json(200, {
          token: 'ghs_provisioning',
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        });
      }
      const handled = await repoActions.handle(url, method, raw);
      if (handled) return handled;
      throw new Error(`unexpected GitHub call: ${method} ${url}`);
    }),
  );
}

async function row(opts: { hosted?: boolean; name?: string; register?: boolean } = {}) {
  const hosted = opts.hosted ?? true;
  const name = opts.name ?? (hosted ? 'acme-shop-web' : 'billing-service');
  const owner = hosted ? MOTIR_ORG : 'acme';
  const inst = await adminDb.githubInstallation.upsert({
    where: { installationId: hosted ? INSTALLATION_ID : 'inst-acme' },
    create: {
      installationId: hosted ? INSTALLATION_ID : 'inst-acme',
      workspaceId: hosted ? null : fx.workspaceId,
      accountLogin: owner,
      accountType: 'Organization',
    },
    update: {},
  });
  const mirror = await adminDb.githubRepo.create({
    data: {
      installationId: inst.id,
      workspaceId: fx.workspaceId,
      organizationId: fx.workspace.organizationId,
      repoId: `host-${name}`,
      owner,
      name,
      defaultBranch: 'main',
      archived: false,
    },
  });
  if (opts.register ?? true) registered.add(`${owner}/${name}`);
  return adminDb.projectRepo.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      role: 'web',
      name,
      seedSource: hosted ? SEED_SOURCE_FLY_STARTER : SEED_SOURCE_ORGANIZATION,
      state: hosted ? 'created' : 'connected',
      githubRepoId: mirror.id,
      position: 'a0',
    },
  });
}

const read = (id: string) => adminDb.projectRepo.findUniqueOrThrow({ where: { id } });
const secret = (repo = HOSTED) => repoActions.secrets(repo).get(SCIP_UPLOAD_TOKEN_SECRET);
const variables = (repo = HOSTED) => Object.fromEntries(repoActions.variables(repo));
const mints = () => outbound.filter((e) => e === 'ai:POST /v1/code-graph/upload-credentials');
const revokes = () => outbound.filter((e) => e.startsWith('ai:POST') && e.endsWith('/revoke'));

/** The row and the repository agree: the secret holds the installed credential's
 *  token, that credential is the only live one, and both variables are right. */
async function expectInstalled(rowId: string) {
  const r = await read(rowId);
  expect(r.scipUploadManagedState).toBe('installed');
  expect(r.scipUploadRepairStep).toBeNull();
  expect(r.scipUploadPendingCredentialId).toBeNull();
  expect(r.scipUploadMaintenanceClaimedUntil).toBeNull();
  expect(r.scipUploadCodegraphRepositoryId).toBe('cgr_repo_1');
  expect(r.scipUploadUrl).toBe(UPLOAD_URL);
  expect(live(HOSTED).map((c) => c.credentialId)).toEqual([r.scipUploadInstalledCredentialId]);
  expect(secret()).toBe(tokenOf.get(r.scipUploadInstalledCredentialId!));
  expect(variables()).toEqual({
    [CODEGRAPH_REPOSITORY_ID_VARIABLE]: 'cgr_repo_1',
    [CODEGRAPH_UPLOAD_URL_VARIABLE]: UPLOAD_URL,
  });
  return r;
}

beforeEach(async () => {
  await truncateAuthTables();
  fx = await makeWorkItemFixture();
  held = new Map();
  registered = new Set();
  tokenOf = new Map();
  issued = 0;
  maxLive = 0;
  aiFailures = [];
  loseNextMint = false;
  onMint = null;
  outbound = [];
  consoleLines = [];
  repoActions = createRepositoryActionsConfigFake();
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  vi.stubEnv('GITHUB_FALLBACK_ORG', MOTIR_ORG);
  vi.stubEnv('GITHUB_STUDIO_APP_ID', '4242');
  vi.stubEnv('GITHUB_STUDIO_APP_PRIVATE_KEY', privateKey);
  vi.stubEnv('MOTIR_AI_URL', AI);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
  _resetInstallationTokenCache();
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map((a) => (a instanceof Error ? a.stack : String(a))).join(' '));
    });
  }
  installFetch();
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

// ── 1 · The first install ───────────────────────────────────────────────────

describe('a first pass installs, with no person step', () => {
  it('mints one credential named for Motir, writes the secret and both variables, and records it — no token anywhere', async () => {
    const r = await row();
    expect(await svc.maintainRow(r.id)).toEqual({
      rowId: r.id,
      outcome: 'installed',
      action: 'installed',
    });
    expect(mints()).toHaveLength(1);
    expect(held.get(HOSTED)![0]!.name).toBe(MANAGED_CREDENTIAL_NAME);
    const after = await expectInstalled(r.id);
    const token = tokenOf.get(after.scipUploadInstalledCredentialId!)!;
    expect(JSON.stringify(after)).not.toContain(token);
    expect(consoleLines.join('\n')).not.toContain(token);

    // A second pass finds everything right and changes nothing.
    outbound.length = 0;
    expect(await svc.maintainRow(r.id)).toMatchObject({
      outcome: 'installed',
      action: 'unchanged',
    });
    expect(mints()).toEqual([]);
    expect(revokes()).toEqual([]);
  });
});

// ── 2 · Waiting for the code graph ──────────────────────────────────────────

describe('a repository the code graph has not registered', () => {
  it('mints nothing, writes nothing to GitHub, waits — and the pass after registration installs', async () => {
    const r = await row({ register: false });
    expect(await svc.maintainRow(r.id)).toEqual({ rowId: r.id, outcome: 'waiting' });
    expect(mints()).toEqual([]);
    expect(outbound.filter((e) => e.startsWith('github:'))).toEqual([]);
    expect((await read(r.id)).scipUploadManagedState).toBe('waiting_for_code_graph');

    registered.add(HOSTED);
    expect(await svc.maintainRow(r.id)).toMatchObject({
      outcome: 'installed',
      action: 'installed',
    });
    await expectInstalled(r.id);
  });

  it('waits when the mint itself is refused as not registered', async () => {
    const r = await row();
    aiFailures.push({
      match: 'POST /v1/code-graph/upload-credentials',
      code: 'codegraph_repository_not_registered',
      status: 409,
    });
    expect(await svc.maintainRow(r.id)).toEqual({ rowId: r.id, outcome: 'waiting' });
    expect(secret()).toBeUndefined();
    expect((await read(r.id)).scipUploadManagedState).toBe('waiting_for_code_graph');
  });
});

// ── 3 · Rotation on a missing secret ────────────────────────────────────────

describe('a secret deleted on GitHub', () => {
  it('rotates: a new credential installed and recorded, the old one revoked, never more than two live', async () => {
    const r = await row();
    await svc.maintainRow(r.id);
    const first = (await read(r.id)).scipUploadInstalledCredentialId!;
    repoActions.secrets(HOSTED).delete(SCIP_UPLOAD_TOKEN_SECRET);

    outbound.length = 0;
    expect(await svc.maintainRow(r.id)).toMatchObject({ outcome: 'installed', action: 'rotated' });
    const after = await expectInstalled(r.id);
    expect(after.scipUploadInstalledCredentialId).not.toBe(first);
    expect(held.get(HOSTED)!.find((c) => c.credentialId === first)!.revokedAt).not.toBeNull();
    expect(mints()).toHaveLength(1);
    expect(revokes()).toHaveLength(1);
    expect(maxLive).toBeLessThanOrEqual(2);
  });
});

// ── 4 · Variable repair ─────────────────────────────────────────────────────

describe('a variable deleted or changed on GitHub', () => {
  it('is written back to the recorded value with no mint and no revoke', async () => {
    const r = await row();
    await svc.maintainRow(r.id);
    repoActions.variables(HOSTED).delete(CODEGRAPH_REPOSITORY_ID_VARIABLE);
    repoActions.variables(HOSTED).set(CODEGRAPH_UPLOAD_URL_VARIABLE, 'https://elsewhere.test');

    outbound.length = 0;
    expect(await svc.maintainRow(r.id)).toMatchObject({ outcome: 'installed', action: 'repaired' });
    await expectInstalled(r.id);
    expect(mints()).toEqual([]);
    expect(revokes()).toEqual([]);
  });
});

// ── 5 · Failures, and the next pass finishing ───────────────────────────────

describe('a failure at any step leaves the row repairing, and the next pass completes it', () => {
  it('code graph unavailable on the list', async () => {
    const r = await row();
    aiFailures.push({
      match: 'GET /v1/code-graph/upload-credentials',
      code: 'codegraph_unavailable',
      status: 503,
    });
    expect(await svc.maintainRow(r.id)).toEqual({
      rowId: r.id,
      outcome: 'repairing',
      step: 'mint',
    });
    expect((await read(r.id)).scipUploadManagedState).toBe('repairing');
    expect(await svc.maintainRow(r.id)).toMatchObject({ outcome: 'installed' });
    await expectInstalled(r.id);
  });

  it('a mint whose answer was lost is revoked by the next pass, so none is left live and unrecorded', async () => {
    const r = await row();
    loseNextMint = true;
    expect(await svc.maintainRow(r.id)).toEqual({
      rowId: r.id,
      outcome: 'repairing',
      step: 'mint',
    });
    const lost = held.get(HOSTED)![0]!;
    expect(lost.revokedAt).toBeNull();
    expect((await read(r.id)).scipUploadRepairStep).toBe('mint');

    expect(await svc.maintainRow(r.id)).toMatchObject({ outcome: 'installed' });
    expect(lost.revokedAt).not.toBeNull();
    await expectInstalled(r.id);
    expect(maxLive).toBeLessThanOrEqual(2);
  });

  it('a refused secret write records the pending credential, and the next pass revokes it and installs a fresh one', async () => {
    const r = await row();
    repoActions.failNext('PUT', `/secrets/${SCIP_UPLOAD_TOKEN_SECRET}`, 500);
    expect(await svc.maintainRow(r.id)).toEqual({
      rowId: r.id,
      outcome: 'repairing',
      step: 'secret',
    });
    const stuck = await read(r.id);
    expect(stuck.scipUploadRepairStep).toBe('secret');
    expect(stuck.scipUploadPendingCredentialId).not.toBeNull();
    expect(stuck.scipUploadInstalledCredentialId).toBeNull();

    expect(await svc.maintainRow(r.id)).toMatchObject({
      outcome: 'installed',
      action: 'installed',
    });
    const pending = held
      .get(HOSTED)!
      .find((c) => c.credentialId === stuck.scipUploadPendingCredentialId)!;
    expect(pending.revokedAt).not.toBeNull();
    await expectInstalled(r.id);
  });

  it('a pass that died after the secret write but before the row recorded it is rotated, never trusted', async () => {
    const r = await row();
    await svc.maintainRow(r.id);
    // The state a crash between the PUT and the commit leaves: a pending id, and a
    // secret that may hold either token.
    const orphan = held.get(HOSTED)![0]!;
    await adminDb.projectRepo.update({
      where: { id: r.id },
      data: { scipUploadPendingCredentialId: 'unknown-pending' },
    });
    expect(await svc.maintainRow(r.id)).toMatchObject({ outcome: 'installed', action: 'rotated' });
    expect(orphan.revokedAt).not.toBeNull();
    await expectInstalled(r.id);
  });

  it('a refused variable write records the variables step, and the next pass writes them', async () => {
    const r = await row();
    repoActions.failNext('POST', '/variables', 500);
    expect(await svc.maintainRow(r.id)).toEqual({
      rowId: r.id,
      outcome: 'repairing',
      step: 'variables',
    });
    expect(await svc.maintainRow(r.id)).toMatchObject({ outcome: 'installed', action: 'repaired' });
    await expectInstalled(r.id);
  });

  it('a refused revoke of the replaced credential is finished by the next pass', async () => {
    const r = await row();
    await svc.maintainRow(r.id);
    const first = (await read(r.id)).scipUploadInstalledCredentialId!;
    repoActions.secrets(HOSTED).delete(SCIP_UPLOAD_TOKEN_SECRET);
    aiFailures.push({ match: `${first}/revoke`, code: 'codegraph_unavailable', status: 503 });
    expect(await svc.maintainRow(r.id)).toEqual({
      rowId: r.id,
      outcome: 'repairing',
      step: 'revoke_old',
    });
    expect(await svc.maintainRow(r.id)).toMatchObject({
      outcome: 'installed',
      action: 'unchanged',
    });
    await expectInstalled(r.id);
  });

  it('the row still releases its claim when recording the failure fails too', async () => {
    const r = await row();
    aiFailures.push({
      match: 'GET /v1/code-graph/upload-credentials',
      code: 'codegraph_unavailable',
      status: 503,
    });
    const real = projectRepoRepository.setScipUploadManagedState.bind(projectRepoRepository);
    vi.spyOn(projectRepoRepository, 'setScipUploadManagedState').mockImplementation(
      async (id, patch, tx) => {
        if (patch.state === 'repairing') throw new Error('db blip');
        return real(id, patch, tx);
      },
    );
    expect(await svc.maintainRow(r.id)).toEqual({
      rowId: r.id,
      outcome: 'repairing',
      step: 'mint',
    });
    expect(consoleLines.join('\n')).toMatch(/could not record repairing/);
    expect((await read(r.id)).scipUploadMaintenanceClaimedUntil).toBeNull();
  });
});

// ── 6 · Rows the pass leaves alone ──────────────────────────────────────────

describe('rows the pass never touches', () => {
  it('an imported row is never read from GitHub or motir-ai, and holds no managed state', async () => {
    const r = await row({ hosted: false });
    expect(await svc.maintainRow(r.id)).toEqual({
      rowId: r.id,
      outcome: 'skipped',
      reason: 'not_hosted',
    });
    expect(outbound).toEqual([]);
    expect((await read(r.id)).scipUploadManagedState).toBeNull();
  });

  it('a row with a takeover requested, a hosted delete started, no repository, or none at all', async () => {
    const taken = await row({ name: 'taken' });
    await adminDb.projectRepo.update({
      where: { id: taken.id },
      data: { takeoverState: 'requested' },
    });
    const deleting = await row({ name: 'deleting' });
    await adminDb.projectRepo.update({
      where: { id: deleting.id },
      data: { hostedDeletionStartedAt: new Date() },
    });
    const bare = await adminDb.projectRepo.create({
      data: {
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
        role: 'api',
        name: 'not-yet',
        seedSource: SEED_SOURCE_FLY_STARTER,
        state: 'proposed',
        position: 'a1',
      },
    });
    expect(await svc.maintainRow(taken.id)).toMatchObject({ reason: 'takeover' });
    expect(await svc.maintainRow(deleting.id)).toMatchObject({ reason: 'deleting' });
    expect(await svc.maintainRow(bare.id)).toMatchObject({ reason: 'no_repository' });
    expect(await svc.maintainRow('no-such-row')).toMatchObject({ reason: 'gone' });
    expect(outbound).toEqual([]);
  });

  it.each([
    ['takeover', { takeoverState: 'requested' as const }],
    ['deleting', { hostedDeletionStartedAt: new Date() }],
  ])(
    'a %s that starts after the pass began writes no secret and revokes the minted credential',
    async (reason, data) => {
      const r = await row();
      onMint = async () => {
        await adminDb.projectRepo.update({ where: { id: r.id }, data });
      };
      expect(await svc.maintainRow(r.id)).toEqual({ rowId: r.id, outcome: 'skipped', reason });
      expect(secret()).toBeUndefined();
      expect(live(HOSTED)).toEqual([]);
      const after = await read(r.id);
      expect(after.scipUploadInstalledCredentialId).toBeNull();
      expect(after.scipUploadPendingCredentialId).toBeNull();
    },
  );

  it('a takeover after the mint is still skipped when the revoke of the minted credential fails, and a failed claim release does not throw', async () => {
    const r = await row();
    onMint = async () => {
      await adminDb.projectRepo.update({
        where: { id: r.id },
        data: { takeoverState: 'requested' },
      });
      aiFailures.push({ match: '/revoke', code: 'codegraph_unavailable', status: 503 });
    };
    const real = projectRepoRepository.setScipUploadManagedState.bind(projectRepoRepository);
    vi.spyOn(projectRepoRepository, 'setScipUploadManagedState').mockImplementation(
      async (id, patch, tx) => {
        if (patch.claimedUntil === null) throw new Error('db blip');
        return real(id, patch, tx);
      },
    );
    expect(await svc.maintainRow(r.id)).toEqual({
      rowId: r.id,
      outcome: 'skipped',
      reason: 'takeover',
    });
    expect(secret()).toBeUndefined();
    // The takeover's own step revokes every live credential, so this one is its.
    expect(live(HOSTED)).toHaveLength(1);
  });

  it('a row another pass holds is skipped until its claim lapses', async () => {
    const r = await row();
    const now = new Date('2026-11-28T12:00:00Z');
    await adminDb.projectRepo.update({
      where: { id: r.id },
      data: { scipUploadMaintenanceClaimedUntil: new Date(now.getTime() + 60_000) },
    });
    expect(await svc.maintainRow(r.id, now)).toEqual({
      rowId: r.id,
      outcome: 'skipped',
      reason: 'claimed',
    });
    expect(outbound).toEqual([]);
    expect(await svc.maintainRow(r.id, new Date(now.getTime() + 120_000))).toMatchObject({
      outcome: 'installed',
    });
  });
});

// ── 7 · The sweep and the post-index entry ──────────────────────────────────

describe('the sweep and the post-index pass', () => {
  it('the sweep passes every hosted row, counts the outcomes, and leaves imported rows out of the count', async () => {
    const a = await row();
    await row({ name: 'acme-shop-api', register: false });
    await row({ hosted: false });
    expect(await svc.sweep()).toEqual({
      scanned: 2,
      installed: 1,
      waiting: 1,
      repairing: 0,
      skipped: 0,
    });
    await expectInstalled(a.id);
  });

  it('a row whose pass throws is counted repairing and the sweep goes on', async () => {
    const a = await row();
    const b = await row({ name: 'acme-shop-api' });
    const real = svc.maintainRow.bind(svc);
    vi.spyOn(svc, 'maintainRow').mockImplementation(async (id, now) => {
      if (id === a.id) throw new Error('boom');
      return real(id, now);
    });
    expect(await svc.sweep()).toMatchObject({ scanned: 2, installed: 1, repairing: 1 });
    expect((await read(b.id)).scipUploadManagedState).toBe('installed');
  });

  it('after an index, the pass runs over that repository’s rows and never throws', async () => {
    const r = await row();
    expect(await svc.maintainAfterIndex({ workspaceId: fx.workspaceId, repoRef: HOSTED })).toEqual({
      repoRef: HOSTED,
      scanned: 1,
      installed: 1,
      waiting: 0,
      repairing: 0,
      skipped: 0,
    });
    await expectInstalled(r.id);

    vi.spyOn(svc, 'maintainRow').mockRejectedValueOnce(new Error('boom'));
    expect(
      await svc.maintainAfterIndex({ workspaceId: fx.workspaceId, repoRef: HOSTED }),
    ).toMatchObject({
      repairing: 1,
    });

    vi.spyOn(
      projectRepoRepository,
      'findScipUploadManagedRowIdsForRepository',
    ).mockRejectedValueOnce(new Error('db down'));
    expect(
      await svc.maintainAfterIndex({ workspaceId: fx.workspaceId, repoRef: 'bare' }),
    ).toMatchObject({ repoRef: 'bare', lookupFailed: true, scanned: 0 });
  });
});
