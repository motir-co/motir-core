// MOTIR-13358 — the Apps room's read, against real Postgres. Nothing outside this process is
// involved, so nothing is stubbed. The fixture holds a sibling project in the same workspace
// and a second workspace, each with its own running app, so a read that forgot the project or
// the workspace would answer the wrong apps rather than none.
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { db } from '@/lib/db';
import { decodeAppsCursor, encodeAppsCursor } from '@/lib/hosting/appsRoomCursor';
import { builtAppPageHref } from '@/lib/hosting/builtAppPage';
import { InvalidAppsCursorError } from '@/lib/hosting/errors';
import { ProjectNotFoundError } from '@/lib/projects/errors';
import { APPS_ROOM_PAGE_SIZE, appsRoomService } from '@/lib/services/appsRoomService';
import {
  countRows,
  seedBuild,
  seedJob,
  seedRepository,
  type BuildOwner,
} from '../buildDirectly/buildProgressFixtures';
import { createTestProject } from '../fixtures/projectFixtures';
import { makeWorkItemFixture, type WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

let mine: WorkItemFixture;
let sibling: BuildOwner;
let foreign: WorkItemFixture;

const actorOf = (o: BuildOwner) => ({ userId: o.ownerId, workspaceId: o.workspaceId });
const firstPage = (o: BuildOwner = mine) =>
  appsRoomService.listRunningApps(o.projectId, actorOf(o));
const pageAfter = (cursor: string | null, key = 'ALP', o: BuildOwner = mine) =>
  appsRoomService.listRunningAppsPage(key, cursor, actorOf(o));

/** A running app: a launched record whose generation job succeeded. */
async function runningApp(
  o: BuildOwner,
  input: { createdAt?: Date; id?: string; repositoryId?: string | null } = {},
): Promise<string> {
  const repositoryId =
    input.repositoryId === undefined ? await seedRepository(o) : input.repositoryId;
  const generationJobId = await seedJob(o, {
    status: 'succeeded',
    ...(repositoryId ? { repositoryId } : {}),
  });
  return seedBuild(o, {
    generationJobId,
    repositoryId,
    outcome: 'launched',
    ...(input.createdAt ? { createdAt: input.createdAt } : {}),
    ...(input.id ? { id: input.id } : {}),
  });
}

const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 10, minute));

beforeEach(async () => {
  await truncateAuthTables();
  mine = await makeWorkItemFixture({ name: 'Alpha', identifier: 'ALP' });
  const other = await createTestProject({
    workspaceId: mine.workspaceId,
    actorUserId: mine.ownerId,
    identifier: 'SIB',
  });
  sibling = { ...mine, projectId: other.id };
  foreign = await makeWorkItemFixture({ name: 'Beta', identifier: 'BET' });
});
afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('which apps are running', () => {
  it('lists a launched record whose job succeeded, with its repository name and page address', async () => {
    const repositoryId = await seedRepository(mine);
    const id = await runningApp(mine, { repositoryId });
    const repository = await adminDb.projectRepo.findUniqueOrThrow({ where: { id: repositoryId } });

    expect(await firstPage()).toEqual({
      apps: [{ id, name: repository.name, href: builtAppPageHref(id) }],
      nextCursor: null,
    });
  });

  it('names an app with no repository after its project', async () => {
    const id = await runningApp(mine, { repositoryId: null });
    const { apps } = await firstPage();
    expect(apps).toEqual([{ id, name: mine.project.name, href: builtAppPageHref(id) }]);
    expect((await pageAfter(null)).apps).toEqual(apps);
  });

  it('leaves out every record that is not a running app', async () => {
    const running = await runningApp(mine);
    // Still being built, or a build that did not end in a running app.
    for (const status of ['queued', 'running', 'failed', 'stopped_for_no_credit'] as const) {
      await seedBuild(mine, {
        generationJobId: await seedJob(mine, { status }),
        outcome: 'launched',
      });
    }
    // A record whose own outcome is not a launch, and one with no job at all.
    await seedBuild(mine, {
      generationJobId: await seedJob(mine, { status: 'succeeded' }),
      outcome: 'failed',
    });
    await seedBuild(mine, { generationJobId: null, outcome: 'launched' });
    // An app that was taken down, and one whose release has begun.
    const expired = await runningApp(mine);
    await adminDb.buildRecord.update({
      where: { id: expired },
      data: { expiresAt: at(0), releaseStartedAt: at(1), expiredAt: at(2) },
    });
    const releasing = await runningApp(mine);
    await adminDb.buildRecord.update({
      where: { id: releasing },
      data: { expiresAt: at(0), releaseStartedAt: at(1) },
    });
    // An app with an expiry date that has not been reached is still running.
    const dated = await runningApp(mine);
    await adminDb.buildRecord.update({
      where: { id: dated },
      data: { expiresAt: new Date('2099-01-01T00:00:00.000Z') },
    });

    const ids = (await firstPage()).apps.map((app) => app.id).sort();
    expect(ids).toEqual([running, dated].sort());
  });

  it('lists only the project’s own apps, not a sibling project’s or another workspace’s', async () => {
    const own = await runningApp(mine);
    const siblings = await runningApp(sibling);
    const theirs = await runningApp(foreign);

    expect((await firstPage()).apps.map((app) => app.id)).toEqual([own]);
    expect((await pageAfter(null)).apps.map((app) => app.id)).toEqual([own]);
    expect((await firstPage(sibling)).apps.map((app) => app.id)).toEqual([siblings]);
    expect((await firstPage(foreign)).apps.map((app) => app.id)).toEqual([theirs]);
  });

  it('answers an empty page for a project with no running app', async () => {
    expect(await firstPage()).toEqual({ apps: [], nextCursor: null });
    expect(await pageAfter(null)).toEqual({ apps: [], nextCursor: null });
  });
});

describe('paging', () => {
  it('walks every app once, newest first, across records that share a creation time', async () => {
    const total = APPS_ROOM_PAGE_SIZE * 2 + 3;
    const expected: string[] = [];
    for (let i = 0; i < total; i++) {
      // Pairs share one creation time, and one pair straddles each page boundary.
      const id = `app-${String(i).padStart(3, '0')}`;
      await runningApp(mine, { id, createdAt: at(Math.floor((i + 1) / 2)) });
      expected.push(id);
    }
    // Newest first; within one creation time, the greater id first.
    expected.reverse();

    const first = await firstPage();
    expect(first.apps).toHaveLength(APPS_ROOM_PAGE_SIZE);
    expect(first.nextCursor).not.toBeNull();
    expect(await pageAfter(null)).toEqual(first);

    const second = await pageAfter(first.nextCursor);
    expect(second.apps).toHaveLength(APPS_ROOM_PAGE_SIZE);
    const third = await pageAfter(second.nextCursor);
    expect(third.apps).toHaveLength(3);
    expect(third.nextCursor).toBeNull();

    const walked = [...first.apps, ...second.apps, ...third.apps].map((app) => app.id);
    expect(walked).toEqual(expected);
    // The cursor names the last app kept, not the extra row read to learn there is more.
    expect(decodeAppsCursor(first.nextCursor!).id).toBe(first.apps.at(-1)!.id);
  });

  it('names no next page when the apps fill exactly one page', async () => {
    for (let i = 0; i < APPS_ROOM_PAGE_SIZE; i++) await runningApp(mine, { createdAt: at(i) });
    const page = await firstPage();
    expect(page.apps).toHaveLength(APPS_ROOM_PAGE_SIZE);
    expect(page.nextCursor).toBeNull();
  });

  it('answers an empty page for a cursor past the last running app', async () => {
    const id = await runningApp(mine, { createdAt: at(5) });
    const past = encodeAppsCursor({ createdAt: at(5).toISOString(), id });
    expect(await pageAfter(past)).toEqual({ apps: [], nextCursor: null });
  });

  it('refuses an unreadable cursor before it resolves the project', async () => {
    await expect(pageAfter('not-a-cursor')).rejects.toBeInstanceOf(InvalidAppsCursorError);
    await expect(pageAfter('not-a-cursor', 'NOPE')).rejects.toBeInstanceOf(InvalidAppsCursorError);
  });
});

describe('who may read', () => {
  it('refuses a person who cannot browse the project as if it did not exist', async () => {
    await runningApp(mine);
    const stranger = { userId: foreign.ownerId, workspaceId: mine.workspaceId };
    await expect(appsRoomService.listRunningApps(mine.projectId, stranger)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
    await expect(appsRoomService.listRunningAppsPage('ALP', null, stranger)).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
    // Another workspace's key reads the same from the caller's own workspace.
    await expect(pageAfter(null, 'BET')).rejects.toBeInstanceOf(ProjectNotFoundError);
  });

  it('refuses a project that does not exist', async () => {
    await expect(pageAfter(null, 'NOPE')).rejects.toBeInstanceOf(ProjectNotFoundError);
    await expect(
      appsRoomService.listRunningApps('no-such-project', actorOf(mine)),
    ).rejects.toBeInstanceOf(ProjectNotFoundError);
  });

  it('refuses when the project is gone by the time the read loads it', async () => {
    const { projectRepository } = await import('@/lib/repositories/projectRepository');
    const stored = projectRepository.findById.bind(projectRepository);
    // The gate loads the project first; the read's own load comes second.
    let reads = 0;
    const gone = vi
      .spyOn(projectRepository, 'findById')
      .mockImplementation(async (projectId, tx) => (++reads === 1 ? stored(projectId, tx) : null));
    try {
      await expect(firstPage()).rejects.toBeInstanceOf(ProjectNotFoundError);
    } finally {
      gone.mockRestore();
    }
  });
});

it('writes nothing', async () => {
  for (let i = 0; i < APPS_ROOM_PAGE_SIZE + 1; i++) await runningApp(mine, { createdAt: at(i) });
  const before = await countRows();
  const rows = await adminDb.buildRecord.findMany({ orderBy: { id: 'asc' } });
  const first = await firstPage();
  await pageAfter(first.nextCursor);
  expect(await countRows()).toEqual(before);
  expect(await adminDb.buildRecord.findMany({ orderBy: { id: 'asc' } })).toEqual(rows);
});
