import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { scipUploadManagedCredentialService as maintenance } from '@/lib/services/scipUploadManagedCredentialService';
import {
  CODEGRAPH_REPOSITORY_ID_VARIABLE,
  CODEGRAPH_UPLOAD_URL_VARIABLE,
  SCIP_UPLOAD_TOKEN_SECRET,
} from '@/lib/codeGraph/scipUploadActionsNames';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  hostedRow,
  importedRow,
  startScipUploadGate,
  type ScipUploadGate,
} from '../helpers/scipUploadGateHarness';

// STORY MOTIR-12262's INTEGRATION GATE, the SEAM (MOTIR-12344): the SHIPPED shell form
// (`scripts/scip-upload/scip-upload.sh`, the script the reusable workflow runs) uploading
// with a token motir-core put in place — the one the maintenance pass sealed into a
// hosted repository's Actions, or the one a person minted through core's route — to the
// code graph stand-in, which accepts only a token the motir-ai replay holds live. So a
// token a rotation or a revoke retired is refused 401 by the same store that issued it.
//
// The script runs as an awaited async child process, never `execFileSync`: a blocking
// child would stall this process's event loop and with it the stand-in it talks to.
// Every assertion waits on the child's exit or a committed read; nothing sleeps.

const { requireCompliantWorkspaceContext } = vi.hoisted(() => ({
  requireCompliantWorkspaceContext: vi.fn(),
}));
vi.mock('@/lib/auth/requireCompliantSession', () => ({ requireCompliantWorkspaceContext }));

const collection =
  await import('@/app/api/projects/[key]/repositories/[rowId]/scip-upload-credentials/route');
const revokeRoute =
  await import('@/app/api/projects/[key]/repositories/[rowId]/scip-upload-credentials/[credentialId]/revoke/route');

const SCRIPT = join(process.cwd(), 'scripts/scip-upload/scip-upload.sh');
const COMMIT = 'a1b2c3d4'.repeat(5);
/**
 * The index is built in the code graph's own image (MOTIR-12850): the script reads the
 * indexer from the stand-in host and runs its steps through `docker`. The docker here
 * is a stand-in on MOTIR_SCIP_DOCKER that answers `pull` and `chown`, and runs a `run`
 * step's command locally at the mapped working directory, as a container would.
 */
const FAKE_DOCKER = [
  '#!/usr/bin/env bash',
  'case "$1" in run) shift ;; *) exit 0 ;; esac',
  'envs=("PATH=$PATH") workdir=/src volume= entry=',
  'while [ $# -gt 0 ]; do',
  '  case "$1" in',
  '    --rm) shift ;;',
  '    --platform | --user) shift 2 ;;',
  '    --env) if [[ "$2" == *=* ]]; then envs+=("$2"); else envs+=("$2=${!2-}"); fi; shift 2 ;;',
  '    --volume) volume="$2"; shift 2 ;;',
  '    --workdir) workdir="$2"; shift 2 ;;',
  '    --entrypoint) entry="$2"; shift 2 ;;',
  '    *) break ;;',
  '  esac',
  'done',
  'shift',
  '[ "$entry" = chown ] && exit 0',
  'cd "${volume%:/src}${workdir#/src}" || exit 125',
  'exec env -i "${envs[@]}" "$entry" "$@"',
  '',
].join('\n');

let fx: WorkItemFixture;
let gate: ScipUploadGate;
let dir: string;

interface Run {
  code: number;
  out: string;
}

/** The documented settings, as the workflow or a CI job sets them. */
async function upload(settings: {
  token: string;
  repositoryId: string;
  uploadUrl: string;
}): Promise<Run> {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    PATH: process.env['PATH'] ?? '',
    HOME: dir,
    MOTIR_SCIP_UPLOAD_TOKEN: settings.token,
    MOTIR_CODEGRAPH_REPOSITORY_ID: settings.repositoryId,
    MOTIR_CODEGRAPH_UPLOAD_URL: settings.uploadUrl,
    MOTIR_SCIP_COMMIT: COMMIT,
    MOTIR_SCIP_BRANCH: 'main',
    MOTIR_SCIP_DEFAULT_BRANCH: 'main',
    MOTIR_SCIP_EVENT: 'push',
    MOTIR_SCIP_INDEXER: 'scip-typescript',
    MOTIR_SCIP_DOCKER: join(dir, 'docker'),
    MOTIR_SCIP_WORKSPACE: dir,
    MOTIR_SCIP_ROOT: dir,
    MOTIR_SCIP_POLL_SECONDS: '0',
    MOTIR_SCIP_RETRY_SECONDS: '0',
  };
  return new Promise((resolve, reject) => {
    const child = spawn('bash', [SCRIPT], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, out }));
  });
}

/** What the maintenance pass left in a hosted repository's Actions. */
function installed(repoRef: string) {
  const variables = gate.repoActions.variables(repoRef);
  return {
    token: gate.repoActions.secrets(repoRef).get(SCIP_UPLOAD_TOKEN_SECRET)!,
    repositoryId: variables.get(CODEGRAPH_REPOSITORY_ID_VARIABLE)!,
    uploadUrl: variables.get(CODEGRAPH_UPLOAD_URL_VARIABLE)!,
  };
}

const lastLine = (r: Run) => r.out.trim().split('\n').at(-1);
const REFUSED_401 =
  'refused: the indexer read answered HTTP 401 unauthenticated: the credential is not valid';

beforeEach(async () => {
  await truncateAuthTables();
  fx = await makeWorkItemFixture();
  requireCompliantWorkspaceContext.mockResolvedValue({ ok: true, ctx: fx.ctx });
  gate = await startScipUploadGate();
  dir = mkdtempSync(join(tmpdir(), 'scip-gate-'));
  writeFileSync(join(dir, 'docker'), FAKE_DOCKER);
  chmodSync(join(dir, 'docker'), 0o755);
});

afterEach(async () => {
  await gate.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('a hosted repository: the shell form uploads with what Motir installed', () => {
  it('is ingested with the installed token, and after a rotation the old token is refused 401 and the new one ingested', async () => {
    const { rowId, repoRef } = await hostedRow(fx, 'acme-web');
    gate.replay.registered.add(repoRef);
    expect(await maintenance.maintainRow(rowId)).toMatchObject({ outcome: 'installed' });

    const first = installed(repoRef);
    const ran = await upload(first);
    expect(ran.code).toBe(0);
    expect(lastLine(ran)).toMatch(new RegExp(`^ingested: upload \\S+ is ingested for ${COMMIT}$`));
    expect(ran.out).not.toContain(first.token);
    const uploads = gate.replay.calls.filter((c) => c.method === 'POST' && c.authorization);
    expect(uploads).toEqual([
      {
        method: 'POST',
        path: `/v1/repositories/${first.repositoryId}/scip-uploads`,
        authorization: `Bearer ${first.token}`,
      },
    ]);

    // The secret is deleted by hand; the next pass rotates.
    gate.repoActions.secrets(repoRef).delete(SCIP_UPLOAD_TOKEN_SECRET);
    expect(await maintenance.maintainRow(rowId)).toMatchObject({ action: 'rotated' });
    const second = installed(repoRef);
    expect(second.token).not.toBe(first.token);
    expect(second.repositoryId).toBe(first.repositoryId);

    const stale = await upload(first);
    expect(stale.code).toBe(1);
    expect(lastLine(stale)).toBe(REFUSED_401);

    const fresh = await upload(second);
    expect(fresh.code).toBe(0);
    expect(lastLine(fresh)).toMatch(/^ingested: /);
  });
});

describe('an imported repository: the shell form uploads with what a person minted', () => {
  it('is ingested with the minted token, and refused 401 after the revoke through core', async () => {
    const { rowId, repoRef } = await importedRow(fx, 'billing');
    gate.replay.registered.add(repoRef);
    const params = { params: Promise.resolve({ key: 'PROD', rowId }) };

    const res = await collection.POST(
      new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ name: 'ci' }) }),
      params,
    );
    expect(res.status).toBe(201);
    const minted = (await res.json()) as {
      credentialId: string;
      token: string;
      repositoryId: string;
      uploadUrl: string;
    };

    const ran = await upload(minted);
    expect(ran.code).toBe(0);
    expect(lastLine(ran)).toMatch(/^ingested: /);

    const revoked = await revokeRoute.POST(new Request('http://localhost/x', { method: 'POST' }), {
      params: Promise.resolve({ key: 'PROD', rowId, credentialId: minted.credentialId }),
    });
    expect(await revoked.json()).toEqual({ credentialId: minted.credentialId, revoked: true });

    const after = await upload(minted);
    expect(after.code).toBe(1);
    expect(lastLine(after)).toBe(REFUSED_401);
  });

  it('a token from another repository is refused 401 by the stand-in', async () => {
    const hosted = await hostedRow(fx, 'acme-web');
    const imported = await importedRow(fx, 'billing');
    gate.replay.registered.add(hosted.repoRef);
    gate.replay.registered.add(imported.repoRef);
    await maintenance.maintainRow(hosted.rowId);

    const run = await upload({
      ...installed(hosted.repoRef),
      repositoryId: gate.replay.repositoryIdOf(imported.repoRef),
    });
    expect(run.code).toBe(1);
    expect(lastLine(run)).toBe(REFUSED_401);
  });
});
