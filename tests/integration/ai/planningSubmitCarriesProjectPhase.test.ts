import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockAgent, setGlobalDispatcher } from 'undici';
import { db } from '@/lib/db';
import { PROJECT_PHASE_CONTEXT_FIELD } from '@/lib/ai/projectPhaseContext';
import { toProjectDTO } from '@/lib/mappers/projectMappers';
import { aiGenerationService } from '@/lib/services/aiGenerationService';
import { aiPlanEditsService } from '@/lib/services/aiPlanEditsService';
import { plansService } from '@/lib/services/plansService';
import { projectPhaseService } from '@/lib/services/projectPhaseService';
import { projectsService } from '@/lib/services/projectsService';
import type { ProjectContext } from '@/lib/projects';
import { makeWorkItemFixture, type WorkItemFixture } from '../../fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables, truncateJobRuns } from '../../helpers/db';
import {
  allSubmitSitesInLib,
  planningSitesMissing,
  PLANNING_KIND,
  submitSites,
} from '../../helpers/submitJobSites';

// MOTIR-13811 — the project's phase rides every planning submit. Dropping it fails nowhere
// by itself: no shared type crosses the boundary, and motir-ai reads an absent phase as an
// older motir-core. So the value is asserted on the JSON motir-ai would receive, and the
// call sites are enumerated from the source, which is what catches a submit nobody has
// written yet. Everything above the HTTP boundary is real.

const ORIGIN = 'http://motir-ai.project-phase.test';

// Written out, never imported: motir-ai spells this literal in its own repository.
const WIRE_KEY = 'projectPhase';

const bodies: Record<string, unknown>[] = [];
let agent: MockAgent;

beforeAll(async () => {
  const fixture = join(mkdtempSync(join(tmpdir(), 'motir-project-phase-')), 'jobs.json');
  writeFileSync(fixture, JSON.stringify({}));
  vi.stubEnv('MOTIR_AI_URL', ORIGIN);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', 'svc-token-test');
  vi.stubEnv('MOTIR_AI_JOBS_FIXTURE_PATH', fixture);
  agent = new MockAgent();
  agent.enableNetConnect();
  setGlobalDispatcher(agent);
  // Installed once: the observer keeps its subscribers in module scope.
  const { installAiJobsBoundaryMock, observeAiJobSubmit } = await import('@/lib/test-ai-jobs-mock');
  installAiJobsBoundaryMock(agent);
  observeAiJobSubmit((raw) => {
    bodies.push(JSON.parse(raw) as Record<string, unknown>);
  });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await agent.close();
  await db.$disconnect();
  await adminDb.$disconnect();
});

beforeEach(async () => {
  bodies.length = 0;
  await adminDb.$executeRawUnsafe(
    'TRUNCATE TABLE "plan_revision", "plan_item", "plan", "work_item_link", "work_item" RESTART IDENTITY CASCADE',
  );
  await truncateJobRuns();
  await truncateAuthTables();
});

/** The caller's context off a FRESH row, as the real callers build it. */
async function freshCtx(fx: WorkItemFixture): Promise<ProjectContext> {
  const row = await projectsService.assertProjectInWorkspace(fx.projectId, fx.workspaceId);
  return { ...fx.ctx, projectId: fx.projectId, project: toProjectDTO(row) };
}

async function liveFixture(): Promise<WorkItemFixture> {
  const fx = await makeWorkItemFixture();
  await projectPhaseService.setProjectPhase({
    key: fx.projectIdentifier,
    ctx: fx.ctx,
    phase: 'live',
  });
  return fx;
}

/** Run one submit and hand back the context it put on the wire. */
async function contextOf(submit: () => Promise<unknown>): Promise<Record<string, unknown>> {
  bodies.length = 0;
  await submit();
  expect(bodies).toHaveLength(1);
  expect(bodies[0]!['jobKind']).toBe(PLANNING_KIND);
  return bodies[0]!['context'] as Record<string, unknown>;
}

async function plannedPlan(fx: WorkItemFixture): Promise<string> {
  const plan = await plansService.createPlan(
    fx.projectId,
    { title: 'Revisable', authorSource: 'native', authorHarness: 'Motir' },
    fx.ctx,
  );
  await plansService.addProposals(
    plan.id,
    [{ op: 'add', proposedFields: { title: 'The proposal', kind: 'story' } }],
    fx.ctx,
  );
  await plansService.markPlanned(plan.id, fx.ctx);
  return plan.id;
}

describe('the generation submit', () => {
  it('sends developing for a new project, named rather than left out', async () => {
    const fx = await makeWorkItemFixture();
    const ctx = await freshCtx(fx);
    const context = await contextOf(() =>
      aiGenerationService.startGeneration(ctx, { prompt: 'build a thing' }),
    );
    expect(Object.keys(context)).toContain(WIRE_KEY);
    expect(context[WIRE_KEY]).toBe('developing');
  });

  it('sends live once the phase is set, so developing was not a constant', async () => {
    const ctx = await freshCtx(await liveFixture());
    const context = await contextOf(() =>
      aiGenerationService.startGeneration(ctx, { prompt: 'build a thing' }),
    );
    expect(context[WIRE_KEY]).toBe('live');
  });
});

describe('every other planning submit, on a live project', () => {
  it('the routing submit sends live', async () => {
    const ctx = await freshCtx(await liveFixture());
    const context = await contextOf(() => aiGenerationService.startRoutingRun(ctx));
    expect(context[WIRE_KEY]).toBe('live');
  });

  it('the augment submit sends live', async () => {
    const ctx = await freshCtx(await liveFixture());
    const context = await contextOf(() =>
      aiPlanEditsService.submitAugment('add a login flow', ctx),
    );
    expect(context[WIRE_KEY]).toBe('live');
  });

  it('the revise submit, which bypasses the shared submit, sends live', async () => {
    const fx = await liveFixture();
    const ctx = await freshCtx(fx);
    const planId = await plannedPlan(fx);
    const context = await contextOf(() =>
      aiPlanEditsService.submitRevise(planId, 'split the second story', ctx),
    );
    expect(context[WIRE_KEY]).toBe('live');
  });
});

describe('the call sites', () => {
  const TOKEN = '[PROJECT_PHASE_CONTEXT_FIELD]';

  it('names the key the two repositories agree on', () => {
    expect(PROJECT_PHASE_CONTEXT_FIELD).toBe(WIRE_KEY);
  });

  it('no planning submit under lib/ leaves it out', async () => {
    const { files, sites } = await allSubmitSitesInLib();
    // The walk found the tree and the planning submits in it; an empty walk would pass.
    expect(files.length).toBeGreaterThan(100);
    expect(sites.filter((s) => s.kind === PLANNING_KIND).length).toBeGreaterThanOrEqual(4);
    expect(planningSitesMissing(sites, TOKEN)).toEqual([]);
  });

  it('and the check fires on a submit that does', () => {
    const src = `submitJob('plan', tenant, { prompt }, { userId });`;
    expect(planningSitesMissing(submitSites('lib/x.ts', src), TOKEN)).toHaveLength(1);
  });
});
