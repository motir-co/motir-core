import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { mintJobToken } from '@/lib/ai/jobToken';
import { makeWorkItemFixture as makeFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';

// THE AI BOUNDARY SAYS A WORK ITEM WAS SENT BACK (Bug MOTIR-13085). Through the REAL
// internal route, against a real Postgres: `item.latestRefusal` is the SAME answer
// `approvalGatesService.latestRefusalFor` gives the MCP's `get_work_item` — the
// note verbatim, who and when, the verdict — while the item's latest DECIDED gate is
// `changes_requested`, and `null` once a later gate is decided or when nobody sent it
// back. The planner reads a refused design as refused, never as good.

vi.mock('@/lib/jobs/sendEvent', () => ({ sendEvent: async () => {} }));

const { workItemsService } = await import('@/lib/services/workItemsService');
const { approvalGatesService } = await import('@/lib/services/approvalGatesService');
const { GET: getItemGET } = await import('@/app/api/internal/ai/get-item/route');

const SERVICE_SECRET = 'core-callback-secret-test';

beforeEach(async () => {
  process.env['CORE_CALLBACK_SECRET'] = SERVICE_SECRET;
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "approval_gate" RESTART IDENTITY CASCADE');
  await adminDb.$executeRawUnsafe(
    'TRUNCATE TABLE "work_item_link", "work_item" RESTART IDENTITY CASCADE',
  );
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

type Fx = Awaited<ReturnType<typeof makeFixture>>;

function req(fx: Fx, key: string): Request {
  const url = new URL('http://core/api/internal/ai/get-item');
  url.searchParams.set('key', key);
  return new Request(url, {
    headers: {
      authorization: `Bearer ${SERVICE_SECRET}`,
      'x-motir-job-token': mintJobToken({
        userId: fx.ctx.userId,
        workspaceId: fx.ctx.workspaceId,
        projectId: fx.projectId,
      }),
    },
  });
}

async function gate(
  fx: Fx,
  workItemId: string,
  state: 'approved' | 'changes_requested',
  createdAt: Date,
  extra: { noteMd?: string; refusalVerdict?: 'revise' | 're_plan' } = {},
) {
  return adminDb.approvalGate.create({
    data: {
      workspaceId: fx.workspaceId,
      projectId: fx.projectId,
      workItemId,
      kind: 'design_result',
      subjectId: `design-version-${createdAt.getTime()}`,
      state,
      createdAt,
      decidedAt: new Date(createdAt.getTime() + 60_000),
      decidedByLabel: 'Yue',
      decisionSource: 'ui',
      ...extra,
    },
  });
}

async function readRefusal(fx: Fx, key: string) {
  const res = await getItemGET(req(fx, key));
  expect(res.status).toBe(200);
  return (await res.json()).item.latestRefusal;
}

describe('GET get-item — item.latestRefusal', () => {
  it('answers the refusal, note word for word, for a refused design', async () => {
    const fx = await makeFixture();
    const design = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'task', type: 'design', title: 'Design the entrance' },
      fx.ctx,
    );
    const refused = await gate(
      fx,
      design.id,
      'changes_requested',
      new Date('2026-12-21T11:33:00Z'),
      {
        noteMd: 'Drop the internal tool / MVP pill.',
        refusalVerdict: 're_plan',
      },
    );

    const got = await readRefusal(fx, design.identifier);
    expect(got).toMatchObject({
      gateId: refused.id,
      kind: 'design_result',
      noteMd: 'Drop the internal tool / MVP pill.',
      refusalVerdict: 're_plan',
      decisionSource: 'ui',
      decidedByLabel: 'Yue',
      decidedAt: refused.decidedAt!.toISOString(),
    });
    // The very answer the MCP's `get_work_item` carries — one read, two doors.
    expect(got).toEqual(await approvalGatesService.latestRefusalFor(design.id, fx.ctx));
  });

  it('is null after a later approval, and null when nobody sent the item back', async () => {
    const fx = await makeFixture();
    const approvedLater = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'task', type: 'design', title: 'Approved later' },
      fx.ctx,
    );
    await gate(fx, approvedLater.id, 'changes_requested', new Date('2026-12-21T09:00:00Z'), {
      noteMd: 'Redraw it.',
      refusalVerdict: 'revise',
    });
    await gate(fx, approvedLater.id, 'approved', new Date('2026-12-21T10:00:00Z'));
    const plain = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'task', title: 'Never sent back' },
      fx.ctx,
    );

    expect(await readRefusal(fx, approvedLater.identifier)).toBeNull();
    expect(await readRefusal(fx, plain.identifier)).toBeNull();
  });

  it('answers the later refusal when two are decided', async () => {
    const fx = await makeFixture();
    const design = await workItemsService.createWorkItem(
      { projectId: fx.projectId, kind: 'task', type: 'design', title: 'Refused twice' },
      fx.ctx,
    );
    await gate(fx, design.id, 'changes_requested', new Date('2026-12-20T09:00:00Z'), {
      noteMd: 'First reason.',
      refusalVerdict: 'revise',
    });
    await gate(fx, design.id, 'changes_requested', new Date('2026-12-21T09:00:00Z'), {
      noteMd: 'Second reason.',
      refusalVerdict: 're_plan',
    });

    const got = await readRefusal(fx, design.identifier);
    expect(got.noteMd).toBe('Second reason.');
    expect(got.refusalVerdict).toBe('re_plan');
  });
});
