import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { GET } from '@/app/api/v1/work-items/[key]/activity/route';
import type { WorkItem } from '@/generated/prisma/client';
import type { ActivityEntryPartDto } from '@/lib/dto/activity';
import { runGetWorkItemActivity } from '@/lib/mcp/tools/getWorkItemActivity';
import { activityService } from '@/lib/services/activityService';
import { projectsService } from '@/lib/services/projectsService';
import { releaseService } from '@/lib/services/releaseService';
import { workItemsService } from '@/lib/services/workItemsService';
import { withTokenFor } from '../fixtures/apiV1Fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { projectAccessData } from '../helpers/projectAccess';
import {
  aCard,
  aRelease,
  liveProject,
  putInto,
  type LiveProject,
} from '../helpers/releaseCardFixtures';
import { consentedVisitor } from '../visitor/_consentedVisitor';

// What a card's History says about its Release (Story MOTIR-7139 · MOTIR-13924), over the
// entries the real saves record: in the product, through MCP and through REST.

beforeEach(async () => {
  await truncateAuthTables();
});
afterAll(async () => {
  await adminDb.$disconnect();
});

const none = { type: 'none' as const };
const text = (version: string | null) =>
  version === null ? none : { type: 'text' as const, text: version };
const change = (from: string | null, to: string | null, withParent = false) => ({
  kind: 'field' as const,
  field: 'release',
  from: text(from),
  to: text(to),
  ...(withParent ? { withParent: true as const } : {}),
});
const addedWith = (parent: WorkItem, identifier = parent.identifier) => ({
  kind: 'field' as const,
  field: 'releaseAddedWith',
  from: none,
  to: { type: 'issue' as const, workItemId: parent.id, identifier },
});

/** The parts of each entry that says something about the Release, oldest first. */
async function releaseParts(
  p: LiveProject,
  card: Pick<WorkItem, 'id'>,
  ctx: Parameters<typeof activityService.listHistory>[2] = p.ctx,
): Promise<ActivityEntryPartDto[][]> {
  const { entries } = await activityService.listHistory(card.id, { order: 'asc' }, ctx);
  return entries
    .map((entry) => entry.parts)
    .filter((parts) => parts.some((part) => part.kind === 'field' && part.field === 'release'));
}

async function aStoryWithAChild() {
  const p = await liveProject();
  const release = await aRelease(p, '1.0');
  const story = await aCard(p, 'story', 'Story');
  const child = await aCard(p, 'task', 'Child', { parentId: story.id });
  return { p, release, story, child };
}

describe('a Release in a card’s History', () => {
  it('is set with its parent, changed and cleared, and a picked card names no parent', async () => {
    const { p, release, story, child } = await aStoryWithAChild();
    const next = await aRelease(p, '2.0');
    await putInto(p, release.id, story);
    await putInto(p, next.id, child);
    await putInto(p, null, child);
    expect(await releaseParts(p, story)).toEqual([[change(null, '1.0')]]);
    expect(await releaseParts(p, child)).toEqual([
      [change(null, '1.0', true), addedWith(story)],
      [change('1.0', '2.0')],
      [change('2.0', null)],
    ]);
    // The view that mixes in the comments shows the same entries.
    const all = await activityService.listAll(child.id, {}, p.ctx);
    const history = await activityService.listHistory(child.id, {}, p.ctx);
    expect(all.entries.map((e) => e.type === 'history' && e.entry)).toEqual(history.entries);
  });

  it('names no parent when a card leaves its release together with it', async () => {
    const { p, release, story, child } = await aStoryWithAChild();
    await putInto(p, release.id, story);
    await putInto(p, null, story);
    expect((await releaseParts(p, child)).at(-1)).toEqual([change('1.0', null)]);
  });

  it('keeps the version of that moment, when the release is renamed and when it is deleted', async () => {
    const { p, release, story, child } = await aStoryWithAChild();
    const next = await aRelease(p, '2.0');
    await putInto(p, release.id, story);
    await releaseService.updateRelease({
      ...p.at,
      releaseId: release.id,
      input: { version: '1.1' },
    });
    await releaseService.deleteRelease({ ...p.at, releaseId: release.id, moveCardsTo: next.id });
    await releaseService.deleteRelease({ ...p.at, releaseId: next.id, moveCardsTo: null });
    expect(await releaseParts(p, child)).toEqual([
      [change(null, '1.0', true), addedWith(story)],
      // Nobody put it there with a parent: the release it was in was deleted.
      [change('1.1', '2.0')],
      [change('2.0', null)],
    ]);
  });

  it('is part of the entry of a card created in its parent’s release, and of no other', async () => {
    const { p, release, story } = await aStoryWithAChild();
    await putInto(p, release.id, story);
    const create = (title: string, parentId: string | null) =>
      workItemsService.createWorkItem(
        { projectId: p.projectId, kind: 'task', title, parentId },
        p.ctx,
      );
    const born = await create('Born there', story.id);
    expect(await releaseParts(p, born)).toEqual([
      [{ kind: 'created' }, change(null, '1.0', true), addedWith(story)],
    ]);
    const alone = await create('Alone', null);
    const { entries } = await activityService.listHistory(alone.id, {}, p.ctx);
    expect(entries.map((entry) => entry.parts)).toEqual([[{ kind: 'created' }]]);
  });

  it('names the parent by the key it has now, and not at all once it is deleted', async () => {
    const { p, release, story, child } = await aStoryWithAChild();
    await putInto(p, release.id, story);
    await projectsService.changeKey({ key: p.at.key, newKey: 'NEW', ctx: p.ctx });
    const [[, named]] = (await releaseParts(p, child)) as [ActivityEntryPartDto[]];
    expect(named).toEqual(addedWith(story, story.identifier.replace('ACME', 'NEW')));

    await adminDb.workItem.update({ where: { id: child.id }, data: { parentId: null } });
    await workItemsService.deleteWorkItem(story.id, p.ctx);
    expect(await releaseParts(p, child)).toEqual([[change(null, '1.0', true)]]);
  });

  it('says to a visitor that there was a parent, and not which, when it is hidden', async () => {
    const { p, release, story, child } = await aStoryWithAChild();
    await putInto(p, release.id, story);
    await adminDb.workItem.update({ where: { id: child.id }, data: { parentId: null } });
    const epic = await aCard(p, 'epic', 'Secret');
    await adminDb.workItem.update({
      where: { id: epic.id },
      data: { publicChildrenHidden: true },
    });
    await adminDb.workItem.update({ where: { id: story.id }, data: { parentId: epic.id } });
    await adminDb.project.update({
      where: { id: p.projectId },
      data: projectAccessData('public'),
    });
    const cloud = process.env['MOTIR_CLOUD'];
    process.env['MOTIR_CLOUD'] = 'true';
    try {
      const visitor = await consentedVisitor(p.projectIdentifier);
      const seen = await releaseParts(p, child, visitor);
      expect(seen).toEqual([[change(null, '1.0', true)]]);
      const all = await activityService.listAll(child.id, {}, visitor);
      for (const name of [story.id, story.identifier])
        expect(JSON.stringify(all.entries)).not.toContain(`"${name}"`);
    } finally {
      if (cloud === undefined) delete process.env['MOTIR_CLOUD'];
      else process.env['MOTIR_CLOUD'] = cloud;
    }
  });
});

describe('the same facts for an agent', () => {
  it('are changed fields of the one entry, through MCP and through REST', async () => {
    const { p, release, story, child } = await aStoryWithAChild();
    await putInto(p, release.id, story);
    await putInto(p, null, child);

    const answer = await runGetWorkItemActivity(
      { key: child.identifier, view: 'history', order: 'asc' },
      p.ctx,
    );
    const { entries } = answer.structuredContent as { entries: { parts: unknown[] }[] };
    expect(entries.map((entry) => entry.parts)).toEqual([
      [change(null, '1.0', true), addedWith(story)],
      [change('1.0', null)],
    ]);
    const said = (answer.content[0] as { text: string }).text;
    expect(said).toContain(
      `changed release: — → 1.0; changed releaseAddedWith: — → ${story.identifier}`,
    );
    expect(said).toContain('changed release: 1.0 → —');

    const owner = await adminDb.user.findUniqueOrThrow({ where: { id: p.ownerId } });
    const { headers } = await withTokenFor(owner, p.workspace, { projectId: p.projectId });
    const res = await GET(new Request(`http://localhost/x?view=history&order=asc`, { headers }), {
      params: Promise.resolve({ key: child.identifier }),
    });
    const body = (await res.json()) as { items: { change: { parts: unknown[] } }[] };
    expect(body.items.map((item) => item.change.parts)).toEqual([
      [change(null, '1.0'), expect.objectContaining({ field: 'releaseAddedWith' })],
      [change('1.0', null)],
    ]);
    expect(JSON.stringify(body)).toContain(story.identifier);
  });
});
