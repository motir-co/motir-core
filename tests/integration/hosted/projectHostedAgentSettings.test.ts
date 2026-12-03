import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import type { WorkspaceContext } from '@/lib/workspaces';
import { PermissionDeniedError, ProjectNotFoundError } from '@/lib/projects/errors';
import { HostedModelNotOfferedError, HostedModelsUnavailableError } from '@/lib/hostedRuns/errors';
import { OrgModelChoiceNotQualifiedError, PlannerModelNotOfferedError } from '@/lib/ai/errors';
import type {
  ProjectHostedAgentSettingsDto,
  ProjectModelListDto,
} from '@/lib/dto/projectHostedAgentSettings';
import { makeWorkItemFixture, createTestWorkItem } from '../../fixtures/workItemFixtures';
import type { WorkItemFixture } from '../../fixtures/workItemFixtures';
import { createTestUser } from '../../fixtures/userFixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';
import {
  installFakeProjectModelsAi,
  newFakeProjectModelsAi,
  type FakeProjectModelsAi,
} from '../../helpers/fakeProjectModelsAi';

// Story MOTIR-6989 · MOTIR-6993, widened by MOTIR-12498 — a project's model override
// for every AI function, over the real Postgres. motir-ai is the one HTTP seam,
// faked by `fakeProjectModelsAi` (the run-model offer, the org tiers and the
// project's planning-side overrides). `getWorkspaceContext` is stubbed for the route
// half (no cookies in the test env); the real `withWorkspaceContext` stays.

const ctxRef = { current: null as WorkspaceContext | null };

vi.mock('@/lib/workspaces', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workspaces')>();
  return { ...actual, getWorkspaceContext: async () => ctxRef.current };
});

const { GET, PATCH } = await import('@/app/api/projects/[key]/hosted-agent-settings/route');
const { projectHostedAgentSettingsService: service } =
  await import('@/lib/services/projectHostedAgentSettingsService');

let ai: FakeProjectModelsAi;

beforeEach(async () => {
  await truncateAuthTables();
  ctxRef.current = null;
  vi.stubEnv('MOTIR_AI_URL', 'https://ai.test/');
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token');
  ai = newFakeProjectModelsAi();
  installFakeProjectModelsAi(ai);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

const ctxFor = (fx: WorkItemFixture, userId = fx.ownerId) => ({
  userId,
  workspaceId: fx.workspaceId,
});

/** A fixture whose organisation is on `tier` (Pro qualifies; Standard does not). */
async function fixture(
  tier: string | null = 'pro',
  opts: { name?: string; identifier?: string } = {},
) {
  const fx = await makeWorkItemFixture(opts);
  ai.tiers.set(fx.workspace.organizationId, tier);
  return fx;
}

async function addMember(fx: WorkItemFixture, workspaceRole: 'member' | 'viewer' = 'member') {
  const member = await createTestUser({
    email: `${workspaceRole}-${fx.workspaceId}@example.com`,
  });
  await adminDb.workspaceMembership.create({
    data: { userId: member.id, workspaceId: fx.workspaceId, workspaceRole },
  });
  return member;
}

type Ready = Extract<ProjectModelListDto, { state: 'ready' }>;
function ready(list: ProjectModelListDto): Ready {
  if (list.state !== 'ready') throw new Error(`expected ready, got ${list.state}`);
  return list;
}
const rowOf = (dto: ProjectHostedAgentSettingsDto, key: string) => {
  const list = ['planning', 'guide', 'debug', 'ask'].includes(key)
    ? key === 'planning'
      ? dto.planning
      : dto.assist
    : dto.runs;
  return ready(list).rows.find((r) => r.key === key)!;
};

describe('projectHostedAgentSettingsService.get', () => {
  it('reads every function on a fresh project in a qualifying org', async () => {
    const fx = await fixture();
    const dto = await service.get(fx.projectIdentifier, ctxFor(fx));
    expect(dto.organization).toEqual({ name: fx.workspace.name, planName: null });
    expect(ready(dto.runs).rows.map((r) => r.key)).toEqual([
      'review',
      'trivial',
      'low',
      'medium',
      'high',
      'design',
    ]);
    expect(ready(dto.assist).rows.map((r) => r.key)).toEqual(['guide', 'debug', 'ask']);
    expect(ready(dto.planning).rows.map((r) => r.key)).toEqual(['planning']);
    expect(rowOf(dto, 'low')).toEqual({
      key: 'low',
      model: null,
      withdrawn: false,
      effectiveModel: 'claude-sonnet-5-5',
      effectiveSource: 'platform',
      inheritedModel: 'claude-sonnet-5-5',
      inheritedSource: 'platform',
    });
    expect(ready(dto.runs).offered).toEqual(ai.offered);
    expect(ready(dto.runs).canEdit).toBe(true);
    expect(dto.noDifficulty).toEqual({ effective: 'claude-opus-5-5', source: 'platform_default' });
  });

  it('a project review choice wins over the org one, which it inherits', async () => {
    const fx = await fixture();
    await adminDb.organization.update({
      where: { id: fx.workspace.organizationId },
      data: { hostedReviewModel: 'claude-opus-5' },
    });
    await adminDb.project.update({
      where: { id: fx.projectId },
      data: { hostedReviewModel: 'claude-sonnet-5-5' },
    });
    expect(rowOf(await service.get(fx.projectIdentifier, ctxFor(fx)), 'review')).toEqual({
      key: 'review',
      model: 'claude-sonnet-5-5',
      withdrawn: false,
      effectiveModel: 'claude-sonnet-5-5',
      effectiveSource: 'project',
      inheritedModel: 'claude-opus-5',
      inheritedSource: 'org',
    });
  });

  it('flags a WITHDRAWN choice and shows what jobs use instead', async () => {
    const fx = await fixture();
    await adminDb.project.update({
      where: { id: fx.projectId },
      data: { hostedModelLow: 'claude-retired-4' },
    });
    expect(rowOf(await service.get(fx.projectIdentifier, ctxFor(fx)), 'low')).toMatchObject({
      model: 'claude-retired-4',
      withdrawn: true,
      effectiveModel: 'claude-sonnet-5-5',
      effectiveSource: 'platform',
    });
  });

  it('a Standard org reads every list locked with no model id, and says whether choices are kept', async () => {
    const fx = await fixture('standard');
    await adminDb.project.update({
      where: { id: fx.projectId },
      data: { hostedModelHigh: 'claude-opus-5' },
    });
    ai.plannerOverrides.set(`${fx.projectId}:guide`, 'plan-b');
    const dto = await service.get(fx.projectIdentifier, ctxFor(fx));
    expect(dto.runs).toEqual({ state: 'locked', keptChoices: true });
    expect(dto.assist).toEqual({ state: 'locked', keptChoices: true });
    expect(dto.planning).toEqual({ state: 'locked', keptChoices: false });
    expect(JSON.stringify([dto.runs, dto.assist, dto.planning])).not.toMatch(/claude|plan-/);
  });

  it('the meta org qualifies without a tier read', async () => {
    const fx = await fixture(null);
    await adminDb.organization.update({
      where: { id: fx.workspace.organizationId },
      data: { isMeta: true },
    });
    const dto = await service.get(fx.projectIdentifier, ctxFor(fx));
    expect(dto.runs.state).toBe('ready');
    expect(ai.calls.some((c) => c.url.endsWith('/v1/admin/orgs/tiers'))).toBe(false);
  });

  it('an unreadable tier, offer or planner door reads that list as unreadable — never locked', async () => {
    const fx = await fixture();
    ai.tiersDown = true;
    ai.plannerDown = true;
    let dto = await service.get(fx.projectIdentifier, ctxFor(fx));
    expect(dto.runs).toEqual({ state: 'unreadable' });
    expect(dto.assist).toEqual({ state: 'unreadable' });
    expect(dto.planning).toEqual({ state: 'unreadable' });
    ai.tiersDown = false;
    ai.offerDown = true;
    dto = await service.get(fx.projectIdentifier, ctxFor(fx));
    expect(dto.runs).toEqual({ state: 'unreadable' });
    expect(dto.noDifficulty).toBeNull();
  });

  it('refuses a key in another workspace as not found', async () => {
    const fx = await fixture();
    const other = await fixture('pro', { name: 'Other', identifier: 'OTHR' });
    await expect(service.get(other.projectIdentifier, ctxFor(fx))).rejects.toBeInstanceOf(
      ProjectNotFoundError,
    );
  });
});

describe('projectHostedAgentSettingsService.update', () => {
  it('sets run-side choices, persists them, and reports them as effective', async () => {
    const fx = await fixture();
    const dto = await service.update(
      fx.projectIdentifier,
      { low: 'claude-opus-5', review: 'claude-sonnet-5-5', design: 'claude-opus-5' },
      ctxFor(fx),
    );
    expect(rowOf(dto, 'low')).toMatchObject({
      model: 'claude-opus-5',
      effectiveModel: 'claude-opus-5',
      effectiveSource: 'project',
    });
    expect(rowOf(dto, 'design')).toMatchObject({ effectiveSource: 'project' });
    const row = await adminDb.project.findUniqueOrThrow({ where: { id: fx.projectId } });
    expect(row).toMatchObject({
      hostedModelLow: 'claude-opus-5',
      hostedModelHigh: null,
      hostedReviewModel: 'claude-sonnet-5-5',
      hostedDesignModel: 'claude-opus-5',
    });
  });

  it('writes the planning-side choices through motir-ai in one batch', async () => {
    const fx = await fixture();
    const dto = await service.update(
      fx.projectIdentifier,
      { planning: 'plan-b', ask: 'plan-b', guide: null },
      ctxFor(fx),
    );
    const put = ai.calls.find((c) => c.method === 'PUT');
    expect(put?.body).toMatchObject({
      coreOrganizationId: fx.workspace.organizationId,
      coreWorkspaceId: fx.workspaceId,
      changes: [
        { function: 'planning', model: 'plan-b' },
        { function: 'guide', model: null },
        { function: 'ask', model: 'plan-b' },
      ],
      actorCoreUserId: fx.ownerId,
    });
    expect(rowOf(dto, 'planning')).toMatchObject({
      model: 'plan-b',
      effectiveModel: 'plan-b',
      effectiveSource: 'project',
    });
  });

  it('resets with null and reads a blank string as a reset, trimming an offered model', async () => {
    const fx = await fixture();
    await service.update(
      fx.projectIdentifier,
      { low: 'claude-opus-5', high: 'claude-opus-5' },
      ctxFor(fx),
    );
    const dto = await service.update(
      fx.projectIdentifier,
      { low: '   ', high: null, medium: ' claude-opus-5 ' },
      ctxFor(fx),
    );
    expect(rowOf(dto, 'low')).toMatchObject({ model: null, effectiveSource: 'platform' });
    expect(rowOf(dto, 'high')).toMatchObject({ model: null });
    expect(rowOf(dto, 'medium')).toMatchObject({ model: 'claude-opus-5' });
  });

  it('refuses an unoffered run model and writes nothing — on either side', async () => {
    const fx = await fixture();
    await expect(
      service.update(
        fx.projectIdentifier,
        { planning: 'plan-b', trivial: 'claude-opus-5', low: 'gpt-9' },
        ctxFor(fx),
      ),
    ).rejects.toBeInstanceOf(HostedModelNotOfferedError);
    const row = await adminDb.project.findUniqueOrThrow({ where: { id: fx.projectId } });
    expect(row.hostedModelTrivial).toBeNull();
    expect(ai.calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('refuses an unoffered planning model before motir-ai is asked to write', async () => {
    const fx = await fixture();
    await expect(
      service.update(fx.projectIdentifier, { planning: 'gpt-9', low: 'claude-opus-5' }, ctxFor(fx)),
    ).rejects.toBeInstanceOf(HostedModelNotOfferedError);
    expect(ai.calls.some((c) => c.method === 'PUT')).toBe(false);
    const row = await adminDb.project.findUniqueOrThrow({ where: { id: fx.projectId } });
    expect(row.hostedModelLow).toBeNull();
  });

  it("passes motir-ai's own refusal through and leaves the run side unwritten", async () => {
    const fx = await fixture();
    ai.refuseNextPut = 'validation_error';
    await expect(
      service.update(
        fx.projectIdentifier,
        { planning: 'plan-b', low: 'claude-opus-5' },
        ctxFor(fx),
      ),
    ).rejects.toBeInstanceOf(PlannerModelNotOfferedError);
    const row = await adminDb.project.findUniqueOrThrow({ where: { id: fx.projectId } });
    expect(row.hostedModelLow).toBeNull();
  });

  it('refuses any change while the org is below the tier', async () => {
    const fx = await fixture('standard');
    await expect(
      service.update(fx.projectIdentifier, { low: 'claude-opus-5' }, ctxFor(fx)),
    ).rejects.toBeInstanceOf(OrgModelChoiceNotQualifiedError);
    await expect(
      service.update(fx.projectIdentifier, { planning: 'plan-b' }, ctxFor(fx)),
    ).rejects.toBeInstanceOf(OrgModelChoiceNotQualifiedError);
  });

  it('refuses while the tier or the offer cannot be read', async () => {
    const fx = await fixture();
    ai.tiersDown = true;
    await expect(
      service.update(fx.projectIdentifier, { low: 'claude-opus-5' }, ctxFor(fx)),
    ).rejects.toBeInstanceOf(HostedModelsUnavailableError);
    ai.tiersDown = false;
    ai.offerDown = true;
    await expect(
      service.update(fx.projectIdentifier, { low: 'claude-opus-5' }, ctxFor(fx)),
    ).rejects.toBeInstanceOf(HostedModelsUnavailableError);
  });

  it('refuses a model motir-ai offers but the run-model list does not hold (MOTIR-7526)', async () => {
    const fx = await fixture();
    await adminDb.platformRunModelList.create({ data: { id: 'platform' } });
    await adminDb.platformRunModel.createMany({
      data: [{ model: 'claude-opus-5-5' }, { model: 'claude-sonnet-5-5' }],
    });
    await expect(
      service.update(fx.projectIdentifier, { high: 'claude-opus-5' }, ctxFor(fx)),
    ).rejects.toBeInstanceOf(HostedModelNotOfferedError);
    const dto = await service.update(
      fx.projectIdentifier,
      { high: 'claude-sonnet-5-5' },
      ctxFor(fx),
    );
    expect(ready(dto.runs).offered.map((m) => m.id)).toEqual([
      'claude-opus-5-5',
      'claude-sonnet-5-5',
    ]);
    expect(rowOf(dto, 'high').effectiveModel).toBe('claude-sonnet-5-5');
  });

  it('lets a member READ but not CHANGE the settings (ai:configure)', async () => {
    const fx = await fixture();
    const member = await addMember(fx);
    const dto = await service.get(fx.projectIdentifier, ctxFor(fx, member.id));
    expect(ready(dto.runs).canEdit).toBe(false);
    const err = await service
      .update(fx.projectIdentifier, { low: 'claude-opus-5' }, ctxFor(fx, member.id))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermissionDeniedError);
    expect((err as PermissionDeniedError).permission).toBe('ai:configure');
  });

  it('refuses a READ to a viewer, who browses but lacks work_item:edit', async () => {
    const fx = await fixture();
    const viewer = await addMember(fx, 'viewer');
    const err = await service
      .get(fx.projectIdentifier, ctxFor(fx, viewer.id))
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermissionDeniedError);
    expect((err as PermissionDeniedError).permission).toBe('work_item:edit');
  });
});

describe('projectHostedAgentSettingsService.resolveForWorkItem', () => {
  it("resolves a leaf from its own difficulty and the project's choice", async () => {
    const fx = await fixture();
    const leaf = await createTestWorkItem(fx, { kind: 'task', title: 'Leaf' });
    await adminDb.workItem.update({ where: { id: leaf.id }, data: { difficulty: 'low' } });
    await service.update(fx.projectIdentifier, { low: 'claude-opus-5' }, ctxFor(fx));
    expect(await service.resolveForWorkItem(leaf.id, ctxFor(fx))).toEqual({
      model: 'claude-opus-5',
      source: 'override',
      difficulty: 'low',
      fromLeaves: false,
      design: false,
    });
  });

  it('a project design choice wins over an org design choice on a design run', async () => {
    const fx = await fixture();
    await adminDb.organization.update({
      where: { id: fx.workspace.organizationId },
      data: { hostedDesignModel: 'claude-opus-5-5' },
    });
    const leaf = await createTestWorkItem(fx, { kind: 'task', title: 'Draw', type: 'design' });
    await service.update(fx.projectIdentifier, { design: 'claude-opus-5' }, ctxFor(fx));
    expect(await service.resolveForWorkItem(leaf.id, ctxFor(fx))).toMatchObject({
      model: 'claude-opus-5',
      source: 'project_design',
      design: true,
    });
  });

  it('a Standard org stops applying every project choice, and Pro brings them back unsaved', async () => {
    const fx = await fixture();
    const leaf = await createTestWorkItem(fx, { kind: 'task', title: 'Leaf' });
    await adminDb.workItem.update({ where: { id: leaf.id }, data: { difficulty: 'low' } });
    await service.update(fx.projectIdentifier, { low: 'claude-opus-5' }, ctxFor(fx));
    ai.tiers.set(fx.workspace.organizationId, 'standard');
    expect(await service.resolveForWorkItem(leaf.id, ctxFor(fx))).toMatchObject({
      model: 'claude-sonnet-5-5',
      source: 'platform_level',
    });
    ai.tiers.set(fx.workspace.organizationId, 'pro');
    expect(await service.resolveForWorkItem(leaf.id, ctxFor(fx))).toMatchObject({
      model: 'claude-opus-5',
      source: 'override',
    });
  });

  it('resolves a leaf with no difficulty to the platform default', async () => {
    const fx = await fixture();
    const leaf = await createTestWorkItem(fx, { kind: 'task', title: 'Leaf' });
    expect(await service.resolveForWorkItem(leaf.id, ctxFor(fx))).toEqual({
      model: 'claude-opus-5-5',
      source: 'platform_default',
      difficulty: null,
      fromLeaves: false,
      design: false,
    });
  });

  it('resolves a story from the HIGHEST difficulty among its UNFINISHED leaves', async () => {
    const fx = await fixture();
    await service.update(
      fx.projectIdentifier,
      { medium: 'claude-sonnet-5-5', high: 'claude-opus-5' },
      ctxFor(fx),
    );
    const story = await createTestWorkItem(fx, { kind: 'story', title: 'Story' });
    const low = await createTestWorkItem(fx, { kind: 'subtask', title: 'Low', parentId: story.id });
    const med = await createTestWorkItem(fx, { kind: 'subtask', title: 'Med', parentId: story.id });
    const doneHigh = await createTestWorkItem(fx, {
      kind: 'subtask',
      title: 'Done high',
      parentId: story.id,
    });
    await adminDb.workItem.update({ where: { id: low.id }, data: { difficulty: 'low' } });
    await adminDb.workItem.update({ where: { id: med.id }, data: { difficulty: 'medium' } });
    await adminDb.workItem.update({
      where: { id: doneHigh.id },
      data: { difficulty: 'high', status: 'done' },
    });
    expect(await service.resolveForWorkItem(story.id, ctxFor(fx))).toEqual({
      model: 'claude-sonnet-5-5',
      source: 'override',
      difficulty: 'medium',
      fromLeaves: true,
      design: false,
    });
    await adminDb.workItem.update({ where: { id: doneHigh.id }, data: { status: 'todo' } });
    expect(await service.resolveForWorkItem(story.id, ctxFor(fx))).toMatchObject({
      model: 'claude-opus-5',
      difficulty: 'high',
    });
  });

  it('answers null for an id that names no card, without asking motir-ai', async () => {
    const fx = await fixture();
    ai.offerDown = true;
    expect(await service.resolveForWorkItem('no-such-work-item', ctxFor(fx))).toBeNull();
  });

  it('answers null when nothing is offered', async () => {
    const fx = await fixture();
    const leaf = await createTestWorkItem(fx, { kind: 'task', title: 'Leaf' });
    ai.offered = [];
    ai.default = null;
    expect(await service.resolveForWorkItem(leaf.id, ctxFor(fx))).toBeNull();
  });
});

describe('GET / PATCH /api/projects/[key]/hosted-agent-settings', () => {
  const BASE = 'http://localhost:3000/api/projects';
  const params = (key: string) => ({ params: Promise.resolve({ key }) });
  const get = (key: string) =>
    GET(new Request(`${BASE}/${key}/hosted-agent-settings`), params(key));
  const patch = (key: string, body: unknown) =>
    PATCH(
      new Request(`${BASE}/${key}/hosted-agent-settings`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      params(key),
    );

  it('401s with no workspace context', async () => {
    expect((await get('PROD')).status).toBe(401);
  });

  it('answers the three lists to a member', async () => {
    const fx = await fixture();
    ctxRef.current = ctxFor(fx);
    const res = await get(fx.projectIdentifier);
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    const body = (await res.json()) as ProjectHostedAgentSettingsDto;
    expect(ready(body.runs).rows).toHaveLength(6);
    expect(ready(body.assist).rows).toHaveLength(3);
  });

  it('PATCH forwards every key, a null reset included, and answers the new read', async () => {
    const fx = await fixture();
    ctxRef.current = ctxFor(fx);
    expect(
      (await patch(fx.projectIdentifier, { high: 'claude-opus-5', debug: 'plan-b' })).status,
    ).toBe(200);
    const res = await patch(fx.projectIdentifier, { high: null, unknown: 'x' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProjectHostedAgentSettingsDto;
    expect(rowOf(body, 'high').model).toBeNull();
    expect(rowOf(body, 'debug').model).toBe('plan-b');
  });

  it('422s an unoffered model with HOSTED_MODEL_NOT_OFFERED, and motir-ai refusals too', async () => {
    const fx = await fixture();
    ctxRef.current = ctxFor(fx);
    let res = await patch(fx.projectIdentifier, { low: 'gpt-9' });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'HOSTED_MODEL_NOT_OFFERED', model: 'gpt-9' });
    ai.refuseNextPut = 'validation_error';
    res = await patch(fx.projectIdentifier, { planning: 'plan-b' });
    expect(res.status).toBe(422);
    ai.refuseNextPut = 'model_unreachable';
    res = await patch(fx.projectIdentifier, { planning: 'plan-b' });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'MODEL_UNREACHABLE' });
  });

  it('403s a write in an org below the tier', async () => {
    const fx = await fixture('standard');
    ctxRef.current = ctxFor(fx);
    const res = await patch(fx.projectIdentifier, { review: 'claude-opus-5' });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ORG_MODEL_CHOICE_NOT_QUALIFIED' });
  });

  it('403s a GET from a viewer and a PATCH from a member without ai:configure', async () => {
    const fx = await fixture();
    const viewer = await addMember(fx, 'viewer');
    ctxRef.current = ctxFor(fx, viewer.id);
    expect((await get(fx.projectIdentifier)).status).toBe(403);
    const member = await createTestUser({ email: `m2-${fx.workspaceId}@example.com` });
    await adminDb.workspaceMembership.create({
      data: { userId: member.id, workspaceId: fx.workspaceId, workspaceRole: 'member' },
    });
    ctxRef.current = ctxFor(fx, member.id);
    expect((await patch(fx.projectIdentifier, { low: 'claude-opus-5' })).status).toBe(403);
  });

  it('404s an unknown key', async () => {
    const fx = await fixture();
    ctxRef.current = ctxFor(fx);
    expect((await get('NOPE')).status).toBe(404);
  });

  it('503s with HOSTED_MODELS_UNAVAILABLE when a write cannot read the offer or motir-ai', async () => {
    const fx = await fixture();
    ctxRef.current = ctxFor(fx);
    ai.offerDown = true;
    let res = await patch(fx.projectIdentifier, { low: 'claude-opus-5' });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'HOSTED_MODELS_UNAVAILABLE' });
    ai.offerDown = false;
    ai.plannerDown = true;
    res = await patch(fx.projectIdentifier, { planning: 'plan-b' });
    expect(res.status).toBe(503);
  });

  it('400s a body that is not JSON, or not an object', async () => {
    const fx = await fixture();
    ctxRef.current = ctxFor(fx);
    const res = await PATCH(
      new Request(`${BASE}/${fx.projectIdentifier}/hosted-agent-settings`, {
        method: 'PATCH',
        body: 'nope',
      }),
      params(fx.projectIdentifier),
    );
    expect(res.status).toBe(400);
    expect((await patch(fx.projectIdentifier, [1, 2])).status).toBe(400);
  });
});
