import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { deriveCodeGraphIndexState } from '@/lib/codeGraph/indexState';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { githubRepoRepository } from '@/lib/repositories/githubRepoRepository';
import { githubCodeGraphForwardService } from '@/lib/services/githubCodeGraphForwardService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { githubWebhookService } from '@/lib/services/githubWebhookService';
import { usersService } from '@/lib/services/usersService';
import { workspacesService } from '@/lib/services/workspacesService';
import { withSystemContext } from '@/lib/workspaces/context';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { spyOnJobDispatch } from '../helpers/jobs';

// THE DEFAULT-BRANCH HEAD IS WRITTEN IN PUSH ORDER, NOT DELIVERY ORDER — Bug
// MOTIR-12387, through `githubWebhookService.handleEvent('push', …)` over a real
// Postgres.
//
// Observed in production on motir-co/motir-meta: `83b7d4a` pushed 13:14:26Z, then
// its child `b6f36d0` pushed 13:15:04Z. The index ran at `b6f36d0`, and the OLDER
// delivery, processed last, set the stored head back to `83b7d4a` — so a graph that
// was current read `stale`, "0 commits behind". The cases below deliver the same
// pair (A = the parent at T, B = the child at T+38s) in both orders.

const INSTALLATION_ID = 'inst-order';
const REPO_ID = 4242;
const A = '83b7d4a'.padEnd(40, '0');
const B = 'b6f36d0'.padEnd(40, '0');
const T = Math.floor(Date.parse('2026-11-28T13:14:26Z') / 1000);

let repoRowId: string;

beforeEach(async () => {
  await truncateAuthTables();
  spyOnJobDispatch();
  // The forward is its own story's behaviour (MOTIR-12056); it is not what this
  // file measures, and switching it off keeps the delivery to the head write.
  vi.spyOn(githubCodeGraphForwardService, 'onPush').mockResolvedValue('ignored_ref');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const user = await usersService.createUser({
    email: 'order@example.com',
    password: 'hunter2hunter2',
    name: 'Owner',
  });
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Order',
    ownerUserId: user.id,
  });
  await githubInstallationService.persistInstallation({
    workspaceId: workspace.id,
    installation: {
      installationId: INSTALLATION_ID,
      accountLogin: 'motir-co',
      accountType: 'Organization',
    },
    repos: [
      {
        providerRepoId: String(REPO_ID),
        owner: 'motir-co',
        name: 'motir-meta',
        defaultBranch: 'main',
        archived: false,
      },
    ],
  });
  const row = await adminDb.githubRepo.findFirstOrThrow({ where: { repoId: String(REPO_ID) } });
  repoRowId = row.id;
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetInstallationTokenCache();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

function push(after: string, pushedAt?: unknown, ref = 'refs/heads/main') {
  const repository: Record<string, unknown> = { id: REPO_ID, full_name: 'motir-co/motir-meta' };
  if (pushedAt !== undefined) repository['pushed_at'] = pushedAt;
  return githubWebhookService.handleEvent('push', {
    ref,
    after,
    repository,
    installation: { id: INSTALLATION_ID },
  });
}

async function stored() {
  return adminDb.githubRepo.findUniqueOrThrow({
    where: { id: repoRowId },
    select: { defaultBranchHeadSha: true, defaultBranchHeadPushedAt: true },
  });
}

describe('two default-branch pushes, delivered out of order', () => {
  it('REPRODUCTION: newer-first leaves the head on the NEWER sha', async () => {
    await push(B, T + 38);
    await push(A, T); // the late delivery of the older push

    expect(await stored()).toEqual({
      defaultBranchHeadSha: B,
      defaultBranchHeadPushedAt: new Date((T + 38) * 1000),
    });
  });

  it('in order, it ends on the newer sha too', async () => {
    await push(A, T);
    expect((await stored()).defaultBranchHeadSha).toBe(A);
    await push(B, T + 38);

    expect(await stored()).toEqual({
      defaultBranchHeadSha: B,
      defaultBranchHeadPushedAt: new Date((T + 38) * 1000),
    });
  });

  it('a graph indexed at the newer head reads `indexed`, not `stale`, after the late delivery', async () => {
    await adminDb.githubRepo.update({ where: { id: repoRowId }, data: { indexedHeadSha: B } });
    await push(B, T + 38);
    await push(A, T);

    const row = await adminDb.githubRepo.findUniqueOrThrow({ where: { id: repoRowId } });
    expect(
      deriveCodeGraphIndexState({
        hasSucceededIndex: true,
        hasRunningIndex: false,
        indexedHeadSha: row.indexedHeadSha,
        defaultBranchHeadSha: row.defaultBranchHeadSha,
      }),
    ).toBe('indexed');
  });

  it('a push in the SAME second as the stored one still writes (ties go to the later delivery)', async () => {
    await push(A, T);
    await push(B, T);
    expect((await stored()).defaultBranchHeadSha).toBe(B);
  });

  it('a push to another branch, however new, never touches the head', async () => {
    await push(A, T);
    await push(B, T + 60, 'refs/heads/feature-x');
    expect(await stored()).toEqual({
      defaultBranchHeadSha: A,
      defaultBranchHeadPushedAt: new Date(T * 1000),
    });
  });
});

describe('a push that cannot be ordered still records its head', () => {
  it('a row with NO stored push time (every row before this change) takes a timed delivery', async () => {
    await adminDb.githubRepo.update({
      where: { id: repoRowId },
      data: { defaultBranchHeadSha: A, defaultBranchHeadPushedAt: null },
    });
    await push(B, T + 38);
    expect(await stored()).toEqual({
      defaultBranchHeadSha: B,
      defaultBranchHeadPushedAt: new Date((T + 38) * 1000),
    });
  });

  it('a delivery with NO `pushed_at` writes its head and leaves the stored time alone', async () => {
    await push(A, T);
    await push(B); // no pushed_at at all
    expect(await stored()).toEqual({
      defaultBranchHeadSha: B,
      defaultBranchHeadPushedAt: new Date(T * 1000),
    });
  });

  it('and a delivery whose `pushed_at` is unusable is treated the same way', async () => {
    await push(A, 'garbage');
    expect(await stored()).toEqual({ defaultBranchHeadSha: A, defaultBranchHeadPushedAt: null });
  });
});

describe('`setDefaultBranchHeadSha` — the conditional write itself', () => {
  const write = (sha: string, at: Date | null) =>
    withSystemContext((tx) => githubRepoRepository.setDefaultBranchHeadSha(repoRowId, sha, at, tx));

  it('answers 1 for a write that lands and 0 for an older push it refuses', async () => {
    expect(await write(B, new Date((T + 38) * 1000))).toBe(1);
    expect(await write(A, new Date(T * 1000))).toBe(0);
    expect((await stored()).defaultBranchHeadSha).toBe(B);
  });

  it('answers 0 for a row that is gone, timed or not', async () => {
    await adminDb.githubRepo.delete({ where: { id: repoRowId } });
    expect(await write(B, new Date(T * 1000))).toBe(0);
    expect(await write(B, null)).toBe(0);
  });
});
