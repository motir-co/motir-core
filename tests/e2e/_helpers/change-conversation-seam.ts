import { writeFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import type { AppChangeTurnResult } from '@/lib/ai/appChangeTurn';
import { EXTENSION_POINTS_FILE } from '@/lib/buildDirectly/extensionPointsContract';
import type { GithubMergeControl } from '@/lib/test-github-merge-mock';
import { adminDb } from './db-reset';
import { readFixture } from './mid-run-seam';

// WHAT A CHANGE CONVERSATION SPEC STEERS OUTSIDE THE PRODUCT (Story MOTIR-9816 ·
// MOTIR-13589): Motir's replies, the app's own extension contract, and a history read that
// is slow or cut off. Every one stands behind the server, so what a page shows was stored
// first and a reload reads it again.

function envPath(name: string): string {
  const path = process.env[name];
  if (!path) throw new Error(`${name} is not set: this is not the acceptance lane`);
  return path;
}

const writeMergeControl = (control: GithubMergeControl) =>
  writeFileSync(envPath('MOTIR_GITHUB_MERGE_CONTROL_PATH'), JSON.stringify(control));

const writeReplies = (change: ReturnType<typeof readFixture>['change']) =>
  writeFileSync(
    envPath('MOTIR_AI_JOBS_FIXTURE_PATH'),
    JSON.stringify({ ...readFixture(), change }, null, 2),
  );

/** Forget every scripted reply, every submit of an earlier spec and every contract. */
export function resetChangeConversationSeam(): void {
  writeFileSync(envPath('MOTIR_AI_JOBS_FIXTURE_PATH'), JSON.stringify({ change: [] }));
  writeMergeControl({});
}

/** Motir takes the next turn and thinks until `answerChangeTurn`. One call per sent turn. */
export function thinkOnNextTurn(): void {
  writeReplies([...(readFixture().change ?? []), { status: 'running' }]);
}

/** Motir's reply to the turn it is thinking about. */
export function answerChangeTurn(appChangeTurn: AppChangeTurnResult): void {
  const earlier = (readFixture().change ?? []).slice(0, -1);
  writeReplies([...earlier, { status: 'succeeded', appChangeTurn }]);
}

const CONTRACT = `# Extension points

## Allowed

\`\`\`text
prisma/schema/domain.prisma
app/(authed)/**
features/**
\`\`\`

## Off limits

\`\`\`text
lib/auth/**
\`\`\`
`;

/** Put the starter's extension contract in the app's repository, where a send reads it. */
export async function giveExtensionContract(repositoryId: string): Promise<void> {
  const { githubRepo } = await adminDb.projectRepo.findUniqueOrThrow({
    where: { id: repositoryId },
    include: { githubRepo: true },
  });
  const repository = `${githubRepo!.owner}/${githubRepo!.name}`;
  writeMergeControl({
    repositories: [repository],
    fileContents: { [`${repository}:${EXTENSION_POINTS_FILE}`]: CONTRACT },
  });
}

/**
 * Make every read of the change records wait, as a slow datastore does. The page reads the
 * history on the server, so nothing in the browser can stand in its way.
 *
 *  - `cutOff` ends the read that is waiting now, which the page is answered as a failure;
 *  - `release` lets every waiting and later read through.
 */
export async function holdChangeRecordReads() {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  const standing = new Promise<void>((resolve) => (locked = resolve));
  const held = adminDb.$transaction(
    async (tx) => {
      await tx.$executeRaw`LOCK TABLE "direct_change" IN ACCESS EXCLUSIVE MODE`;
      locked();
      await gate;
    },
    { timeout: 120_000 },
  );
  await Promise.race([standing, held]);
  return {
    cutOff: () =>
      expect
        .poll(
          async () => {
            const ended = await adminDb.$queryRaw<{ cancelled: boolean }[]>`
              SELECT pg_cancel_backend(pid) AS cancelled FROM pg_locks
              WHERE NOT granted AND relation = 'direct_change'::regclass`;
            return ended.length;
          },
          { timeout: 30_000 },
        )
        .toBeGreaterThan(0),
    release: async () => {
      release();
      await held;
    },
  };
}
