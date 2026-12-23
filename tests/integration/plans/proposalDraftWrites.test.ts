import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/ai/motirAiClient', () => ({
  submitJob: vi.fn(),
  streamJob: vi.fn(),
  getJob: vi.fn(),
}));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { db } from '@/lib/db';
import { mintJobToken } from '@/lib/ai/jobToken';
import { plansService } from '@/lib/services/plansService';
import { planValidityService } from '@/lib/services/planValidityService';
import { apiTokensService } from '@/lib/services/apiTokensService';
import { InvalidProposalError } from '@/lib/plans/errors';
import { GRANTABLE_PERMISSIONS } from '@/lib/tokens/grant';
import { PATCH } from '@/app/api/internal/ai/plan-proposals/[itemId]/route';
import { makeWorkItemFixture, type WorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';
import { mcpRouteFetch } from '../../helpers/mcpRouteFetch';

// MOTIR-13289 — a planner stores a card PART BY PART: a `draft: true` write may
// leave required sections missing and never marks the card written. Real Postgres
// and the two real doors, the hosted planner's internal route and the MCP tool.

const SERVICE_SECRET = 'core-callback-secret-test';
const JOB = 'job-draft';
const BOUNDARY = { scopeBoundary: 'Starts at the door and ends at the store.' };
const CRITERIA = { acceptanceCriteria: ['It stores the part.'] };
const REST = {
  framing: 'Why the card exists.',
  contextRefs: [{ ref: 'lib/plans/draftWrite.ts', why: 'the refusals' }],
};

beforeEach(async () => {
  process.env['CORE_CALLBACK_SECRET'] = SERVICE_SECRET;
  await truncateAuthTables();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

/** A `generating` plan of one title-only card, reachable by the job token. */
async function setup() {
  const fx = await makeWorkItemFixture();
  const plan = await plansService.createPlan(fx.projectId, { title: 'Part by part' }, fx.ctx);
  await adminDb.plan.update({ where: { id: plan.id }, data: { sourceJobId: JOB } });
  const appended = await plansService.addProposals(
    plan.id,
    [{ op: 'add', proposedFields: { title: 'The card', kind: 'task', type: 'code' } }],
    fx.ctx,
  );
  return { fx, planId: plan.id, itemId: appended.appendedItemIds[0]! };
}

async function patchRoute(fx: WorkItemFixture, itemId: string, body: Record<string, unknown>) {
  const req = new Request(`http://core/api/internal/ai/plan-proposals/${itemId}`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${SERVICE_SECRET}`,
      'x-motir-job-token': mintJobToken({
        userId: fx.ctx.userId,
        workspaceId: fx.workspaceId,
        projectId: fx.projectId,
      }),
    },
    body: JSON.stringify({ jobId: JOB, ...body }),
  });
  const res = await PATCH(req, { params: Promise.resolve({ itemId }) });
  return { status: res.status, error: ((await res.json()) as { error?: string }).error ?? '' };
}

async function fieldsOf(itemId: string): Promise<Record<string, unknown>> {
  return (await adminDb.planItem.findUniqueOrThrow({ where: { id: itemId } }))
    .proposedFields as Record<string, unknown>;
}

describe('the internal door, as the hosted planner calls it', () => {
  it('stores one section under its heading, and a later draft adds another and keeps the first', async () => {
    const { fx, planId, itemId } = await setup();
    expect(
      await patchRoute(fx, itemId, { patch: { sections: BOUNDARY, draft: true } }),
    ).toMatchObject({ status: 200 });
    const first = await fieldsOf(itemId);
    expect(first['descriptionMd']).toBe(`## Scope BOUNDARY\n\n${BOUNDARY.scopeBoundary}\n`);
    expect(first).not.toHaveProperty('draft');
    // No planner session is live on this plan, so an ordinary body would be stamped.
    expect(first).not.toHaveProperty('authorFinished');

    expect(
      await patchRoute(fx, itemId, { patch: { sections: CRITERIA, draft: true } }),
    ).toMatchObject({ status: 200 });
    const second = await fieldsOf(itemId);
    expect(second['descriptionMd']).toContain(BOUNDARY.scopeBoundary);
    expect(second['descriptionMd']).toContain('It stores the part.');
    expect(second).not.toHaveProperty('authorFinished');

    // The timeline records what changed, never how the write was judged.
    const rows = await adminDb.planRevision.findMany({ where: { planId, changeKind: 'edited' } });
    expect(rows.map((r) => (r.diff as { fields: string[] }).fields)).toEqual([
      ['sections'],
      ['sections'],
    ]);
  });

  it('refuses the same write without `draft`, naming the missing sections, and stores nothing', async () => {
    const { fx, itemId } = await setup();
    for (const patch of [{ sections: BOUNDARY }, { sections: BOUNDARY, draft: false }]) {
      const res = await patchRoute(fx, itemId, { patch });
      expect(res.status).toBe(422);
      expect(res.error).toContain('missing required section(s)');
      expect(res.error).toContain('acceptanceCriteria');
      expect(res.error).toContain('contextRefs');
    }
    expect(await fieldsOf(itemId)).not.toHaveProperty('descriptionMd');
  });

  it('refuses an unknown or an unreadable section in a draft, by name', async () => {
    const { fx, itemId } = await setup();
    const unknown = await patchRoute(fx, itemId, {
      patch: { sections: { ...BOUNDARY, notASection: 'x' }, draft: true },
    });
    expect(unknown).toMatchObject({ status: 422 });
    expect(unknown.error).toContain('notASection');
    const invalid = await patchRoute(fx, itemId, {
      patch: { sections: { acceptanceCriteria: 'not a list' }, draft: true },
    });
    expect(invalid).toMatchObject({ status: 422 });
    expect(invalid.error).toContain('acceptanceCriteria');
    expect(await fieldsOf(itemId)).not.toHaveProperty('descriptionMd');
  });

  it('refuses a draft beside `authorFinished: true`, beside `descriptionMd`, and on a finished card', async () => {
    const { fx, itemId } = await setup();
    const both = await patchRoute(fx, itemId, {
      patch: { sections: BOUNDARY, draft: true, authorFinished: true },
    });
    expect(both).toMatchObject({ status: 422 });
    expect(both.error).toContain('authorFinished');
    const text = await patchRoute(fx, itemId, { patch: { descriptionMd: 'Text.', draft: true } });
    expect(text).toMatchObject({ status: 422 });
    expect(text.error).toContain('descriptionMd');
    expect(await fieldsOf(itemId)).toEqual({ title: 'The card', kind: 'task', type: 'code' });

    await patchRoute(fx, itemId, {
      patch: { sections: { ...BOUNDARY, ...CRITERIA, ...REST }, authorFinished: true },
    });
    const finished = await fieldsOf(itemId);
    expect(finished['authorFinished']).toBe(true);
    const late = await patchRoute(fx, itemId, { patch: { sections: BOUNDARY, draft: true } });
    expect(late).toMatchObject({ status: 422 });
    expect(late.error).toContain('already written');
    expect(await fieldsOf(itemId)).toEqual(finished);
  });

  it('a correction takes no draft', async () => {
    const { fx, planId, itemId } = await setup();
    const res = await patchRoute(fx, itemId, {
      mode: 'correct',
      patch: { sections: BOUNDARY, draft: true },
    });
    expect(res).toMatchObject({ status: 422 });
    expect(res.error).toContain('draft');
    await expect(
      plansService.correctProposal(planId, itemId, { sections: BOUNDARY, draft: true }, fx.ctx),
    ).rejects.toBeInstanceOf(InvalidProposalError);
  });

  it('keeps a drafted card on `notYetWritten` until its author is finished', async () => {
    const { fx, planId, itemId } = await setup();
    const parts = [BOUNDARY, CRITERIA, REST];
    const notYet = async () =>
      (await planValidityService.validateProjectedPlan(planId, fx.ctx)).notYetWritten.map(
        (n) => n.item,
      );
    for (const sections of parts) {
      await plansService.deepenProposal(planId, itemId, { sections, draft: true }, fx.ctx);
      expect(await notYet()).toHaveLength(1);
    }
    await plansService.deepenProposal(planId, itemId, { authorFinished: true }, fx.ctx);
    expect(await notYet()).toHaveLength(0);
  });
});

describe('the MCP door — update_plan_item', () => {
  async function connect(fx: WorkItemFixture): Promise<Client> {
    const { token } = await apiTokensService.create(fx.ctx.userId, fx.workspaceId, {
      label: 'draft-writes',
      fixedGrant: [...GRANTABLE_PERMISSIONS],
    });
    const client = new Client({ name: 'draft-writes', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost/api/mcp'), {
        fetch: mcpRouteFetch(token),
      }),
    );
    return client;
  }

  it('stores a part under `draft: true`, says so, and refuses it without', async () => {
    const { fx, planId, itemId } = await setup();
    const client = await connect(fx);
    const call = async (args: Record<string, unknown>) => {
      const r = (await client.callTool({
        name: 'update_plan_item',
        arguments: { planId, planItemId: itemId, ...args },
      })) as { isError?: boolean; content: { text?: string }[] };
      return { isError: r.isError === true, text: r.content.map((c) => c.text ?? '').join('\n') };
    };

    const refused = await call({ sections: BOUNDARY });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('missing required section(s)');

    const stored = await call({ sections: BOUNDARY, draft: true });
    expect(stored.isError, stored.text).toBe(false);
    expect(stored.text).toContain('Fields set by this call: sections.');
    expect(stored.text).toContain('Stored as a DRAFT');
    const fields = await fieldsOf(itemId);
    expect(fields['descriptionMd']).toContain('## Scope BOUNDARY');
    expect(fields).not.toHaveProperty('authorFinished');

    const whole = await call({ sections: { ...CRITERIA, ...REST } });
    expect(whole.isError, whole.text).toBe(false);
    expect(whole.text).not.toContain('Stored as a DRAFT');
    expect((await fieldsOf(itemId))['authorFinished']).toBe(true);
    await client.close();
  });
});
