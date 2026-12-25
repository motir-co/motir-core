import { beforeEach, describe, expect, it } from 'vitest';
import { workItemsService } from '@/lib/services/workItemsService';
import { workItemRevisionRepository } from '@/lib/repositories/workItemRevisionRepository';
import { makeWorkItemFixture, type WorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';

// MOTIR-13535 — WHEN a card last moved OUT of a done-category status, read off the
// status revisions. Real Postgres. The revisions are written directly, with their
// own times, so each case states the history it is about.

beforeEach(async () => {
  await truncateAuthTables();
});

const at = (hour: number) => new Date(`2026-12-25T${String(hour).padStart(2, '0')}:00:00Z`);

async function makeItem(fx: WorkItemFixture): Promise<string> {
  const item = await workItemsService.createWorkItem(
    { projectId: fx.projectId, kind: 'task', title: 'A card with a status history' },
    fx.ctx,
  );
  return item.id;
}

async function moved(
  fx: WorkItemFixture,
  workItemId: string,
  from: string,
  to: string,
  when: Date,
) {
  await adminDb.workItemRevision.create({
    data: {
      workItemId,
      changedById: fx.ownerId,
      changeKind: 'updated',
      changedAt: when,
      diff: { status: { from, to } },
    },
  });
}

const leftDoneAt = (workItemId: string) =>
  adminDb.$transaction((tx) => workItemRevisionRepository.findLatestLeftDoneAt(workItemId, tx));

describe('workItemRevisionRepository.findLatestLeftDoneAt', () => {
  it('is null for a card that never reached a done status', async () => {
    const fx = await makeWorkItemFixture();
    const id = await makeItem(fx);
    await moved(fx, id, 'todo', 'in_progress', at(9));

    expect(await leftDoneAt(id)).toBeNull();
  });

  it('is null for a card that is done and never left', async () => {
    const fx = await makeWorkItemFixture();
    const id = await makeItem(fx);
    await moved(fx, id, 'in_progress', 'done', at(9));

    expect(await leftDoneAt(id)).toBeNull();
  });

  it('is the time of the LATEST move out of a done status', async () => {
    const fx = await makeWorkItemFixture();
    const id = await makeItem(fx);
    await moved(fx, id, 'in_progress', 'done', at(9));
    await moved(fx, id, 'done', 'in_progress', at(10));
    await moved(fx, id, 'in_progress', 'done', at(11));
    await moved(fx, id, 'done', 'in_progress', at(12));
    // Later moves that never touch Done do not move it.
    await moved(fx, id, 'in_progress', 'in_review', at(13));

    expect(await leftDoneAt(id)).toEqual(at(12));
  });

  it('does not count a move between two done-category statuses', async () => {
    const fx = await makeWorkItemFixture();
    const id = await makeItem(fx);
    await moved(fx, id, 'in_progress', 'done', at(9));
    await moved(fx, id, 'done', 'cancelled', at(10));

    expect(await leftDoneAt(id)).toBeNull();

    // Leaving Cancelled leaves the category, exactly as leaving Done does.
    await moved(fx, id, 'cancelled', 'todo', at(11));
    expect(await leftDoneAt(id)).toEqual(at(11));
  });

  it('reads a move to a status the workflow no longer has as leaving Done', async () => {
    const fx = await makeWorkItemFixture();
    const id = await makeItem(fx);
    await moved(fx, id, 'done', 'a_status_since_removed', at(10));

    expect(await leftDoneAt(id)).toEqual(at(10));
  });

  it('reads only the card asked about', async () => {
    const fx = await makeWorkItemFixture();
    const id = await makeItem(fx);
    const other = await makeItem(fx);
    await moved(fx, other, 'done', 'in_progress', at(10));

    expect(await leftDoneAt(id)).toBeNull();
  });
});
