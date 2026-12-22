import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { workItemsService } from '@/lib/services/workItemsService';
import { StaleWorkItemError } from '@/lib/workItems/errors';
import type { WorkItemDto } from '@/lib/dto/workItems';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { makeWorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';
import { spyOnJobDispatch } from '../../helpers/jobs';

// MOTIR-13136 — two saves that each ADD a mention of the other work item used to
// deadlock (SQLSTATE 40P01): each held `FOR UPDATE` on its own row and then, to
// insert the link, waited on the `FOR KEY SHARE` its foreign key takes on the
// other's. Both halves of the fix are exercised here against a real Postgres, by
// running the saves CONCURRENTLY and repeating the race so a regression cannot
// hide behind a lucky interleaving.

beforeEach(async () => {
  await truncateAuthTables();
  spyOnJobDispatch();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const ROUNDS = 8;

const token = (item: Pick<WorkItemDto, 'id' | 'identifier'>) =>
  `[${item.identifier}](motir:${item.id})`;

function makeItem(projectId: string, ctx: ServiceContext, title: string): Promise<WorkItemDto> {
  return workItemsService.createWorkItem({ projectId, kind: 'task', title }, ctx);
}

async function linkRows(ids: string[]) {
  return adminDb.workItemLink.findMany({
    where: { fromId: { in: ids }, toId: { in: ids }, kind: 'relates_to' },
  });
}

describe('concurrent saves whose texts mention each other', () => {
  it('two saves each adding a mention of the other both commit, with one link each way', async () => {
    const fx = await makeWorkItemFixture();
    for (let round = 0; round < ROUNDS; round++) {
      const a = await makeItem(fx.projectId, fx.ctx, `A${round}`);
      const b = await makeItem(fx.projectId, fx.ctx, `B${round}`);

      await Promise.all([
        workItemsService.updateWorkItem(a.id, { descriptionMd: `needs ${token(b)}` }, fx.ctx),
        workItemsService.updateWorkItem(b.id, { descriptionMd: `needs ${token(a)}` }, fx.ctx),
      ]);

      const [ra, rb] = await Promise.all([
        adminDb.workItem.findUniqueOrThrow({ where: { id: a.id } }),
        adminDb.workItem.findUniqueOrThrow({ where: { id: b.id } }),
      ]);
      expect(ra.descriptionMd).toContain(b.id);
      expect(rb.descriptionMd).toContain(a.id);
      const links = await linkRows([a.id, b.id]);
      expect(links.map((l) => `${l.fromId}>${l.toId}`).sort()).toEqual(
        [`${a.id}>${b.id}`, `${b.id}>${a.id}`].sort(),
      );
    }
  });

  it('three saves whose items all mention each other all commit, with six links', async () => {
    const fx = await makeWorkItemFixture();
    for (let round = 0; round < ROUNDS; round++) {
      const items = await Promise.all(
        ['X', 'Y', 'Z'].map((n) => makeItem(fx.projectId, fx.ctx, `${n}${round}`)),
      );
      await Promise.all(
        items.map((item) =>
          workItemsService.updateWorkItem(
            item.id,
            {
              descriptionMd: items
                .filter((o) => o.id !== item.id)
                .map(token)
                .join(' and '),
            },
            fx.ctx,
          ),
        ),
      );
      const links = await linkRows(items.map((i) => i.id));
      expect(links).toHaveLength(6);
    }
  });

  it('a pair already linked in any kind or direction gets no second link', async () => {
    const fx = await makeWorkItemFixture();
    const a = await makeItem(fx.projectId, fx.ctx, 'Blocked one');
    const b = await makeItem(fx.projectId, fx.ctx, 'Blocker');
    await adminDb.workItemLink.create({
      data: {
        workspaceId: fx.workspaceId,
        fromId: a.id,
        toId: b.id,
        kind: 'is_blocked_by',
        createdById: fx.ownerId,
      },
    });
    await Promise.all([
      workItemsService.updateWorkItem(a.id, { descriptionMd: `see ${token(b)}` }, fx.ctx),
      workItemsService.updateWorkItem(b.id, { descriptionMd: `see ${token(a)}` }, fx.ctx),
    ]);
    const all = await adminDb.workItemLink.findMany({
      where: { fromId: { in: [a.id, b.id] }, toId: { in: [a.id, b.id] } },
    });
    expect(all.map((l) => l.kind)).toEqual(['is_blocked_by']);
  });
});

describe('two edits of the SAME work item still queue', () => {
  it('the second save under a stale expectedUpdatedAt is refused, the first is kept', async () => {
    const fx = await makeWorkItemFixture();
    const a = await makeItem(fx.projectId, fx.ctx, 'Shared');
    const seen = (await adminDb.workItem.findUniqueOrThrow({ where: { id: a.id } })).updatedAt;
    const stamp = seen.toISOString();

    const results = await Promise.allSettled([
      workItemsService.updateWorkItem(a.id, { descriptionMd: 'first' }, fx.ctx, {
        expectedUpdatedAt: stamp,
      }),
      workItemsService.updateWorkItem(a.id, { descriptionMd: 'second' }, fx.ctx, {
        expectedUpdatedAt: stamp,
      }),
    ]);

    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(StaleWorkItemError);
    const row = await adminDb.workItem.findUniqueOrThrow({ where: { id: a.id } });
    expect(['first', 'second']).toContain(row.descriptionMd);
  });
});
