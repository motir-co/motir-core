import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkItem } from '@/generated/prisma/client';
import { GET, PATCH } from '@/app/api/v1/work-items/[key]/route';
import { GET as LIST } from '@/app/api/v1/projects/[projectKey]/work-items/route';
import { GET as CONTAINERS } from '@/app/api/v1/projects/[projectKey]/ready/containers/route';
import { GET as LEAVES } from '@/app/api/v1/projects/[projectKey]/ready/leaves/route';
import { resetRateLimitStore } from '@/lib/api/v1/rateLimit';
import {
  releaseCardDoneSchema,
  releaseMoveUnconfirmedSchema,
  releaseNotOpenSchema,
  updatedWorkItemSchema,
} from '@/lib/api/v1/workItems/schema';
import { runArchiveWorkItem } from '@/lib/mcp/tools/archiveWorkItem';
import { runGetWorkItem } from '@/lib/mcp/tools/getWorkItem';
import { runListReady } from '@/lib/mcp/tools/listReady';
import { runSearchWorkItems } from '@/lib/mcp/tools/searchWorkItems';
import { runUpdateWorkItem } from '@/lib/mcp/tools/updateWorkItem';
import { workspacesService } from '@/lib/services/workspacesService';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { withTokenFor } from '../fixtures/apiV1Fixtures';
import { createTestUser } from '../fixtures/userFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import {
  aCard,
  aGate,
  aRelease,
  cardRow,
  liveProject,
  putInto,
  SOON,
  type LiveProject,
} from '../helpers/releaseCardFixtures';

// A card's release, set, changed, cleared and read through MCP and REST (Story MOTIR-7139 ·
// MOTIR-13919). Every write case runs on both doors and compares what each answers.

beforeEach(async () => {
  await truncateAuthTables();
  resetRateLimitStore();
});
afterAll(async () => {
  await adminDb.$disconnect();
});

interface Answer {
  ok: boolean;
  status: number | null;
  /** The card of a success, or the fields of a refusal. */
  body: Record<string, unknown>;
  /** Everything a caller that reads only text is given. */
  text: string;
}
type Fields = Record<string, unknown>;

/** The two doors, each answering in the same terms. */
const DOORS = {
  MCP: async (p: LiveProject, key: string, fields: Fields, ctx = p.ctx): Promise<Answer> => {
    const answer = await runUpdateWorkItem({ key, ...fields }, ctx);
    return {
      ok: !answer.isError,
      status: null,
      body: (answer.structuredContent ?? {}) as Record<string, unknown>,
      text: (answer.content[0] as { text: string }).text,
    };
  },
  REST: async (
    p: LiveProject,
    key: string,
    fields: Fields,
    ctx = p.ctx,
    more: Record<string, string> = {},
  ): Promise<Answer> => {
    const res = await PATCH(
      new Request(`http://localhost:3000/api/v1/work-items/${key}`, {
        method: 'PATCH',
        headers: { ...(await headersFor(p, ctx)), 'content-type': 'application/json', ...more },
        body: JSON.stringify(fields),
      }),
      { params: Promise.resolve({ key }) },
    );
    const { error = '', ...body } = (await res.json()) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, body, text: `${body['code']}: ${error}` };
  },
};
type Door = (typeof DOORS)[keyof typeof DOORS];

async function headersFor(p: LiveProject, ctx: ServiceContext = p.ctx) {
  const user = await adminDb.user.findUniqueOrThrow({ where: { id: ctx.userId } });
  const { headers } = await withTokenFor(user, p.workspace, {
    projectId: p.projectId,
    // A token can carry no more than its owner may do.
    scopes: ctx.userId === p.ownerId ? ['read', 'work_items:write'] : ['read'],
  });
  return headers;
}

const lists = (over: Fields = {}) => ({
  added: [],
  skippedDone: [],
  leaving: [],
  keepsStatus: [],
  movesToToDo: [],
  parentsToToDo: [],
  unchanged: [],
  cleared: [],
  ...over,
});
const named = (card: WorkItem) => ({ key: card.identifier, title: card.title });
const ONE = { version: '1.0', releaseDate: SOON, stage: 'planned' };
const TWO = { ...ONE, version: '2.0' };

/** Everything a refused write must leave alone. */
const stored = async () => ({
  cards: await adminDb.workItem.findMany({ orderBy: { id: 'asc' } }),
  entries: await adminDb.workItemRevision.count(),
  gates: await adminDb.approvalGate.findMany({ orderBy: { id: 'asc' } }),
});

describe.each(Object.entries(DOORS))('a release written through %s', (_name, door: Door) => {
  it('is set, moved and cleared for every kind of card, and left alone when left out', async () => {
    const p = await liveProject();
    await aRelease(p);
    await aRelease(p, '2.0');
    for (const kind of ['epic', 'story', 'task', 'bug'] as const) {
      const card = await aCard(p, kind, `A ${kind}`);
      const write = (fields: Fields) => door(p, card.identifier, fields);

      const set = await write({ releaseVersion: ' 1.0 ' });
      expect(set).toMatchObject({ ok: true, body: { key: card.identifier, release: ONE } });
      expect(set.body['releaseChange']).toEqual(lists({ added: [named(card)] }));

      const moved = await write({ releaseVersion: '2.0' });
      expect(moved.body['release']).toEqual(TWO);
      expect(moved.body['releaseChange']).toEqual(
        lists({ added: [named(card)], leaving: [{ ...named(card), release: ONE }] }),
      );

      const entries = await adminDb.workItemRevision.count();
      const again = await write({ releaseVersion: '2.0' });
      expect(again.body['releaseChange']).toEqual(lists({ unchanged: [named(card)] }));
      expect(await adminDb.workItemRevision.count()).toBe(entries);

      const other = await write({ title: 'Renamed' });
      expect(other.body).toMatchObject({ title: 'Renamed', release: TWO });
      expect(other.body).not.toHaveProperty('releaseChange');

      const cleared = await write({ releaseVersion: null });
      expect(cleared.body['release']).toBeNull();
      expect(cleared.body['releaseChange']).toEqual(
        lists({ cleared: [{ ...named(card), title: 'Renamed' }] }),
      );
      expect(await cardRow(card.id)).toMatchObject({
        releaseId: null,
        releaseAddedByPerson: false,
      });
    }
  });

  it('warns before started work goes back to To Do, and saves once each card is confirmed', async () => {
    const p = await liveProject();
    await aRelease(p);
    await adminDb.project.update({
      where: { id: p.projectId },
      data: { autoRollupParentStatus: true },
    });
    const epic = await aCard(p, 'epic', 'Epic', { status: 'in_progress' });
    const story = await aCard(p, 'story', 'Story', { parentId: epic.id, status: 'in_progress' });
    const [started, planning, done, late] = await Promise.all(
      (['in_review', 'planning', 'done', 'todo'] as const).map((status) =>
        aCard(p, 'subtask', `At ${status}`, { parentId: story.id, status }),
      ),
    );
    await adminDb.workItem.update({ where: { id: done!.id }, data: { status: 'done' } });
    await aGate(p, started!.id, 'pull_request_approval');
    const before = await stored();

    const refused = await door(p, story.identifier, { releaseVersion: '1.0', title: 'New' });
    expect(refused.ok).toBe(false);
    expect(refused.body['code']).toBe('RELEASE_MOVE_UNCONFIRMED');
    const change = refused.body['releaseChange'] as Record<string, unknown[]>;
    expect(change['movesToToDo']).toEqual([named(started!)]);
    expect(change['skippedDone']).toEqual([named(done!)]);
    expect(change['keepsStatus']).toEqual([named(planning!)]);
    expect(refused.text).toContain(`${started!.identifier} "At in_review"`);
    expect(refused.text).toContain('has to be run again');
    expect(refused.text).toContain(`\`confirmToDoKeys\`: ["${started!.identifier}"]`);
    for (const parent of change['parentsToToDo'] as { key: string }[])
      expect(refused.text).toContain(parent.key);
    expect(await stored()).toEqual(before);

    // Another card starts before the second call: it is named now.
    await adminDb.workItem.update({ where: { id: late!.id }, data: { status: 'in_progress' } });
    const confirm = [started!.identifier.toLowerCase(), 'ACME-999'];
    const again = await door(p, story.identifier, {
      releaseVersion: '1.0',
      title: 'New',
      confirmToDoKeys: confirm,
    });
    expect(again.body).toMatchObject({
      code: 'RELEASE_MOVE_UNCONFIRMED',
      releaseChange: { movesToToDo: [named(started!), named(late!)] },
    });

    const saved = await door(p, story.identifier, {
      releaseVersion: '1.0',
      title: 'New',
      confirmToDoKeys: [...confirm, late!.identifier],
    });
    expect(saved).toMatchObject({ ok: true, body: { title: 'New', release: ONE } });
    expect(saved.body['releaseChange']).toMatchObject({
      movesToToDo: [named(started!), named(late!)],
      skippedDone: [named(done!)],
    });
    expect((await cardRow(started!.id)).status).toBe('todo');
    expect((await cardRow(done!.id)).releaseId).toBeNull();
  });

  it('refuses a release that takes no cards, and names the next open one', async () => {
    const p = await liveProject();
    const past = await aRelease(p, '0.9');
    await adminDb.release.update({
      where: { id: past.id },
      data: { releaseDate: new Date('2020-01-01') },
    });
    const card = await aCard(p, 'task', 'Card');
    const write = () => door(p, card.identifier, { releaseVersion: '0.9', title: 'New' });
    const before = await stored();
    const none = await write();
    expect(none.body).toEqual({ code: 'RELEASE_NOT_OPEN', nextOpenRelease: null });
    expect(none.text).toContain('no open release');
    await aRelease(p);
    const next = await write();
    expect(next.body).toEqual({ code: 'RELEASE_NOT_OPEN', nextOpenRelease: ONE });
    expect(next.text).toContain(`"1.0", on ${SOON}`);
    expect(await stored()).toEqual(before);
  });

  it('refuses a done card, whose release can still be cleared', async () => {
    const p = await liveProject();
    const release = await aRelease(p);
    const card = await aCard(p, 'task', 'Card', { status: 'cancelled', releaseId: release.id });
    await aRelease(p, '2.0');
    const refused = await door(p, card.identifier, { releaseVersion: '2.0' });
    expect(refused.body).toEqual({ code: 'RELEASE_CARD_DONE', card: named(card) });
    expect(refused.text).toContain(`${card.identifier} "Card"`);
    expect((await door(p, card.identifier, { releaseVersion: null })).body['release']).toBeNull();
  });

  it('refuses a version that the project does not have, and a developing project', async () => {
    const p = await liveProject();
    const q = await liveProject('BETA');
    await aRelease(q, '7.0');
    const card = await aCard(p, 'task', 'Card');
    const refused = await door(p, card.identifier, { releaseVersion: '7.0' });
    expect(refused.body).toEqual({ code: 'RELEASE_NOT_FOUND' });
    expect(refused.text).toContain('"7.0"');

    await adminDb.project.update({ where: { id: p.projectId }, data: { phase: 'developing' } });
    for (const releaseVersion of ['7.0', null]) {
      const developing = await door(p, card.identifier, { releaseVersion });
      expect(developing.body).toEqual({ code: 'PROJECT_NOT_LIVE' });
      expect(developing.text).toContain('no releases');
    }
  });

  it('saves the release and the other fields together, or neither', async () => {
    const p = await liveProject();
    await aRelease(p);
    const card = await aCard(p, 'task', 'Card', { status: 'in_progress' });
    await aGate(p, card.id, 'pull_request_approval');
    const before = await stored();
    const confirmed = { releaseVersion: '1.0', confirmToDoKeys: [card.identifier] };
    const refused = await door(p, card.identifier, { ...confirmed, assigneeId: 'nobody' });
    expect(refused.ok).toBe(false);
    expect(await stored()).toEqual(before);

    const both = await door(p, card.identifier, { ...confirmed, title: 'New' });
    expect(both.body).toMatchObject({ title: 'New', status: 'todo', release: ONE });
  });

  it('tells someone who may not edit the card nothing about the release', async () => {
    const p = await liveProject();
    const card = await aCard(p, 'task', 'Card', { status: 'in_progress' });
    const viewer = await createTestUser();
    await workspacesService.addMember({
      userId: viewer.id,
      workspaceId: p.workspaceId,
      workspaceRole: 'viewer',
    });
    const ctx = { ...p.ctx, userId: viewer.id };
    const other = await door(p, card.identifier, { title: 'x' }, ctx);
    const release = await door(p, card.identifier, { releaseVersion: 'no such' }, ctx);
    expect(other.ok).toBe(false);
    expect(release).toEqual(other);
  });
});

it('both doors refuse with the same code, fields and sentence', async () => {
  const p = await liveProject();
  const past = await aRelease(p, '0.9');
  await aRelease(p);
  await adminDb.release.update({ where: { id: past.id }, data: { stage: 'released' } });
  const started = await aCard(p, 'task', 'Started', { status: 'in_progress' });
  const done = await aCard(p, 'task', 'Done', { status: 'done' });
  for (const [card, releaseVersion, status, schema] of [
    [started, '1.0', 409, releaseMoveUnconfirmedSchema],
    [started, '0.9', 409, releaseNotOpenSchema],
    [done, '1.0', 409, releaseCardDoneSchema],
    [done, '5.0', 404, null],
  ] as const) {
    const rest = await DOORS.REST(p, card.identifier, { releaseVersion });
    const mcp = await DOORS.MCP(p, card.identifier, { releaseVersion });
    expect(rest.status).toBe(status);
    expect({ ...mcp, status: null }).toEqual({ ...rest, status: null });
    schema?.parse({ ...rest.body, error: rest.text });
  }
});

it('a REST update from an out-of-date read saves no release', async () => {
  const p = await liveProject();
  await aRelease(p);
  const card = await aCard(p, 'task', 'Card', { status: 'in_progress' });
  const params = { params: Promise.resolve({ key: card.identifier }) };
  const read = await GET(
    new Request(`http://localhost:3000/api/v1/work-items/${card.identifier}`, {
      headers: await headersFor(p),
    }),
    params,
  );
  const match = { 'if-match': read.headers.get('etag')! };
  await adminDb.workItem.update({ where: { id: card.id }, data: { title: 'Moved on' } });
  const before = await stored();
  const fields = { releaseVersion: '1.0', confirmToDoKeys: [card.identifier] };
  const stale = await DOORS.REST(p, card.identifier, fields, p.ctx, match);
  expect(stale.status).toBe(412);
  expect(await stored()).toEqual(before);

  const fresh = await GET(
    new Request(`http://localhost:3000/api/v1/work-items/${card.identifier}`, {
      headers: await headersFor(p),
    }),
    params,
  );
  const saved = await DOORS.REST(p, card.identifier, fields, p.ctx, {
    'if-match': fresh.headers.get('etag')!,
  });
  expect(saved.status).toBe(200);
  updatedWorkItemSchema.parse(saved.body);
});

it('the confirmation alone changes nothing, and is no update for MCP', async () => {
  const p = await liveProject();
  const card = await aCard(p, 'task', 'Card', { status: 'in_progress' });
  const before = await stored();
  const fields = { confirmToDoKeys: [card.identifier] };
  expect((await DOORS.MCP(p, card.identifier, fields)).text).toMatch(/^NO_FIELDS_TO_PATCH/);
  const rest = await DOORS.REST(p, card.identifier, fields);
  expect(rest.status).toBe(200);
  expect(rest.body).not.toHaveProperty('releaseChange');
  expect(await stored()).toEqual(before);
});

it('the text that an agent reads says what the change did', async () => {
  const p = await liveProject();
  await aRelease(p, '2.0');
  const release = await aRelease(p);
  const story = await aCard(p, 'story', 'Story', { releaseId: release.id });
  const started = await aCard(p, 'subtask', 'Started', { parentId: story.id, status: 'in_review' });
  const done = await aCard(p, 'subtask', 'Done', { parentId: story.id, status: 'done' });
  const { text } = await DOORS.MCP(p, story.identifier, {
    releaseVersion: '2.0',
    confirmToDoKeys: [started.identifier],
  });
  expect(text).toContain('Patched: release');
  expect(text).toContain('Release: 2 added, 0 cleared');
  expect(text).toContain(`because they are done: ${done.identifier}`);
  expect(text).toContain(`to be run again: ${started.identifier}`);
  expect(text).toContain(`Left another release: ${story.identifier} (1.0)`);
  const cleared = await DOORS.MCP(p, story.identifier, { releaseVersion: null });
  expect(cleared.text).toContain('Release: 0 added, 2 cleared');
});

describe('a card that is read', () => {
  type Row = { key: string; release?: unknown };
  async function everyList(p: LiveProject) {
    const headers = await headersFor(p);
    const list = async (handler: typeof LIST, path: string) => {
      const res = await handler(
        new Request(`http://localhost:3000/api/v1/projects/${path}`, { headers }),
        {
          params: Promise.resolve({ projectKey: p.projectIdentifier }),
        },
      );
      return ((await res.json()) as { items: Row[] }).items;
    };
    const projectKey = p.projectIdentifier;
    const items = (answer: { structuredContent?: unknown }) =>
      (answer.structuredContent as { items: Row[] }).items;
    return {
      collection: await list(LIST, 'work-items'),
      leaves: await list(LEAVES as never, 'ready/leaves'),
      containers: await list(CONTAINERS as never, 'ready/containers'),
      search: items(await runSearchWorkItems({ projectKey } as never, p.ctx)),
      ready: items(await runListReady({ projectKey } as never, p.ctx)),
      readyContainers: items(await runListReady({ projectKey, lane: 'container' } as never, p.ctx)),
    };
  }
  async function aTree(p: LiveProject) {
    const release = await aRelease(p);
    const story = await aCard(p, 'story', 'Story');
    const child = await aCard(p, 'subtask', 'Child', { parentId: story.id });
    const loose = await aCard(p, 'task', 'Loose');
    await putInto(p, release.id, story);
    return { story, child, loose };
  }

  it('shows the same release alone, in every list and as a child', async () => {
    const p = await liveProject();
    const { story, child, loose } = await aTree(p);
    const expected = new Map<string, unknown>([
      [story.identifier, ONE],
      [child.identifier, ONE],
      [loose.identifier, null],
    ]);
    for (const [name, rows] of Object.entries(await everyList(p))) {
      expect(rows.length, name).toBeGreaterThan(0);
      for (const row of rows)
        expect(row.release, `${name} ${row.key}`).toEqual(expected.get(row.key));
    }

    const mcp = await runGetWorkItem({ key: story.identifier }, p.ctx);
    const { item, children } = mcp.structuredContent as { item: Row; children: Row[] };
    expect([item.release, children[0]!.release]).toEqual([ONE, ONE]);
    expect((mcp.content[0] as { text: string }).text).toContain(`Release: 1.0 (planned, ${SOON})`);
    const alone = await runGetWorkItem({ key: child.identifier }, p.ctx);
    const parent = (alone.structuredContent as { parent: object }).parent;
    expect(parent).not.toHaveProperty('release');
    // What Motir keeps for itself about the release goes through neither door.
    const all = JSON.stringify([mcp.structuredContent, await everyList(p)]);
    expect(all).not.toMatch(/releaseAdded|releaseHeld|releaseOldHeads|releaseId/);

    const archived = await runArchiveWorkItem({ key: loose.identifier }, p.ctx);
    expect(archived.structuredContent).toMatchObject({ release: null });
  });

  it('is in no release on a developing project', async () => {
    const p = await liveProject();
    const { story } = await aTree(p);
    await adminDb.project.update({ where: { id: p.projectId }, data: { phase: 'developing' } });
    for (const rows of Object.values(await everyList(p)))
      for (const row of rows) expect(row.release).toBeNull();
    const mcp = await runGetWorkItem({ key: story.identifier }, p.ctx);
    expect(mcp.structuredContent).toMatchObject({ item: { release: null } });
    expect((mcp.content[0] as { text: string }).text).not.toContain('Release:');
  });

  it('costs one more query for a page, however long', async () => {
    const p = await liveProject();
    await aTree(p);
    const read = vi.spyOn(workItemRepository, 'findReleasesByIds');
    await runSearchWorkItems({ projectKey: p.projectIdentifier } as never, p.ctx);
    const short = read.mock.calls.length;
    for (let i = 0; i < 5; i += 1) await aCard(p, 'task', `More ${i}`);
    read.mockClear();
    await runSearchWorkItems({ projectKey: p.projectIdentifier } as never, p.ctx);
    expect(read.mock.calls.length).toBe(short);
    read.mockRestore();
  });
});
