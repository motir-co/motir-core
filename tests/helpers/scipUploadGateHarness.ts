import { generateKeyPairSync } from 'node:crypto';
import { vi } from 'vitest';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { encryptToken } from '@/lib/github/tokenCrypto';
import { projectRepoSetService } from '@/lib/services/projectRepoSetService';
import type { WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from './adminDb';
import { createActionsVariableFake, type ActionsVariableFake } from './actionsVariableFake';
import {
  createRepositoryActionsConfigFake,
  type RepositoryActionsConfigFake,
} from './repositoryActionsConfigFake';
import { createRunnerGroupFake, type RunnerGroupFake } from './runnerGroupFake';
import { startCodeGraphReplay, type CodeGraphReplay } from './scipUploadCodeGraphReplay';

// The harness Story MOTIR-12262's integration gate (MOTIR-12344) runs on. Every boundary
// outside motir-core is named here with its stand-in:
//
//   - motir-ai and the code graph: the loopback replay + stand-in
//     (`scipUploadCodeGraphReplay.ts`), reached over REAL HTTP — core's motir-ai client
//     through `MOTIR_AI_URL`, and the shell form as a child process;
//   - GitHub: the `fetch` fake below, which chains the shared repository-Actions fake
//     (a real libsodium key pair per repository, so every sealed secret is opened), the
//     runner-group and org-variable fakes the row machine syncs, the provisioning App's
//     installation token, and the takeover's Actions re-enable and transfer.
//
// Rows are reached through the REAL machine (`proposed → creating → created` for a
// Motir-hosted row, `proposed → connected` for an imported one), never by writing the
// state column, so a fixture cannot manufacture an ownership the product could not.

export const MOTIR_ORG = 'motir-projects';
export const INSTALLATION_ID = '556677';
export const NEW_OWNER = 'yue-personal';

export interface GitHubCall {
  url: string;
  method: string;
  rawBody: string | null;
}

export interface ScipUploadGate {
  replay: CodeGraphReplay;
  repoActions: RepositoryActionsConfigFake;
  /** Every GitHub call, in order. */
  github: GitHubCall[];
  /** Every console line any level printed. */
  consoleLines: string[];
  /** Status the takeover's transfer answers; 202 is GitHub's success. */
  transferStatus: number;
  close(): Promise<void>;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Start the replay, stub the environment and `fetch`, and capture the console. */
export async function startScipUploadGate(): Promise<ScipUploadGate> {
  const replay = await startCodeGraphReplay();
  const repoActions = createRepositoryActionsConfigFake();
  const runnerGroups: RunnerGroupFake = createRunnerGroupFake(MOTIR_ORG);
  const orgVariables: ActionsVariableFake = createActionsVariableFake(MOTIR_ORG);
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  vi.stubEnv('GITHUB_FALLBACK_ORG', MOTIR_ORG);
  vi.stubEnv('GITHUB_STUDIO_APP_ID', '4242');
  vi.stubEnv('GITHUB_STUDIO_APP_PRIVATE_KEY', privateKey);
  vi.stubEnv('GITHUB_APP_ID', '999');
  vi.stubEnv('GITHUB_APP_PRIVATE_KEY', privateKey);
  vi.stubEnv('MOTIR_AI_URL', replay.url);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
  _resetInstallationTokenCache();

  const gate: ScipUploadGate = {
    replay,
    repoActions,
    github: [],
    consoleLines: [],
    transferStatus: 202,
    close: () => replay.close(),
  };
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      gate.consoleLines.push(
        args.map((a) => (a instanceof Error ? (a.stack ?? a.message) : String(a))).join(' '),
      );
    });
  }

  const realFetch = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      // motir-ai's routes: real HTTP to the loopback replay.
      if (url.startsWith(replay.url)) return realFetch(input, init);

      const method = init?.method ?? 'GET';
      const rawBody = typeof init?.body === 'string' ? init.body : null;
      gate.github.push({ url, method, rawBody });
      const body = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : null;
      if (url.includes('/access_tokens')) {
        const id = decodeURIComponent(
          /\/app\/installations\/([^/]+)\/access_tokens/.exec(url)?.[1] ?? '',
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
      const group = await runnerGroups.handle(url, method, body);
      if (group) return group;
      const config = await repoActions.handle(url, method, rawBody);
      if (config) return config;
      const orgVariable = orgVariables.handle(url, method, body);
      if (orgVariable) return orgVariable;
      if (url.endsWith('/actions/permissions') && method === 'PUT') {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith(`/orgs/${MOTIR_ORG}/installation`)) {
        return json(200, { id: Number(INSTALLATION_ID) });
      }
      if (url.includes('/collaborators/')) {
        return json(201, { id: 1, html_url: 'https://github.com/invitation/1' });
      }
      const transfer = /\/repos\/[^/]+\/([^/]+)\/transfer$/.exec(url);
      if (transfer && method === 'POST') {
        if (gate.transferStatus !== 202) return json(gate.transferStatus, { message: 'refused' });
        return json(202, { id: 900_001, name: transfer[1], owner: { login: MOTIR_ORG } });
      }
      throw new Error(`unexpected GitHub call: ${method} ${url}`);
    }),
  );
  return gate;
}

/** A Motir-CREATED row on the shared provisioning installation: Motir-hosted. */
export async function hostedRow(
  fx: WorkItemFixture,
  name: string,
): Promise<{ rowId: string; repoRef: string }> {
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
  const mirror = await adminDb.githubRepo.create({
    data: {
      installationId: inst.id,
      workspaceId: fx.workspaceId,
      organizationId: fx.workspace.organizationId,
      repoId: `host-${name}`,
      owner: MOTIR_ORG,
      name,
      defaultBranch: 'main',
      archived: false,
    },
  });
  const row = await projectRepoSetService.addRow(fx.projectId, { role: 'web', name }, fx.ctx);
  await projectRepoSetService.markCreating(row.id, fx.ctx);
  await projectRepoSetService.attachRealizedRepo(row.id, mirror.id, fx.ctx);
  return { rowId: row.id, repoRef: `${MOTIR_ORG}/${name}` };
}

/** A row realized by CONNECTING a repository the organisation already owned: imported. */
export async function importedRow(
  fx: WorkItemFixture,
  name: string,
): Promise<{ rowId: string; repoRef: string }> {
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
  return { rowId: row.id, repoRef: `${NEW_OWNER}/${name}` };
}

/** The acting user's connected GitHub identity — a takeover's precondition. */
export async function connectIdentity(fx: WorkItemFixture): Promise<void> {
  await adminDb.githubIdentity.create({
    data: {
      userId: fx.ownerId,
      githubUserId: `gh-${fx.ownerId}`,
      githubLogin: NEW_OWNER,
      accessTokenEncrypted: encryptToken('gho_user'),
    },
  });
}

/** A workspace viewer: a member who does NOT hold `repository:manage`. */
export async function viewerCtx(fx: WorkItemFixture) {
  const viewer = await adminDb.user.create({
    data: { email: 'scip-gate-viewer@example.com', name: 'Viewer', emailVerified: true },
  });
  await adminDb.workspaceMembership.create({
    data: { userId: viewer.id, workspaceId: fx.workspaceId, workspaceRole: 'viewer' },
  });
  return { userId: viewer.id, workspaceId: fx.workspaceId };
}

/**
 * Every row of every table in the public schema whose text holds `needle`, as
 * `table: count`. The leak criterion reads the WHOLE database, so a token written into
 * a column nobody thought to check (a job run's output, an audit row) is found too.
 */
export async function tablesHolding(needle: string): Promise<string[]> {
  const tables = await adminDb.$queryRaw<Array<{ table_name: string }>>`
    SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`;
  const hits: string[] = [];
  for (const { table_name } of tables) {
    const quoted = `"${table_name.replace(/"/g, '""')}"`;
    const rows = await adminDb.$queryRawUnsafe<Array<{ n: number }>>(
      `SELECT count(*)::int AS n FROM ${quoted} t WHERE position($1 in t::text) > 0`,
      needle,
    );
    const n = rows[0]?.n ?? 0;
    if (n > 0) hits.push(`${table_name}: ${n}`);
  }
  return hits;
}
