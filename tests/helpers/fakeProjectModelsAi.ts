import { vi } from 'vitest';

// A fake motir-ai for the project model-override suites (MOTIR-12498): the run-model
// offer (`/v1/agent-models`), the org tiers (`/v1/admin/orgs/tiers`) and the
// project's planning-side overrides (`/v1/projects/:id/planner-model-overrides`,
// GET and PUT), each answering from one mutable state. Install it with
// `installFakeProjectModelsAi()` after the env stubs; read `state.calls` to assert
// what was asked and what was written.

export const PLANNER_FUNCTIONS = ['planning', 'guide', 'debug', 'ask'] as const;

export interface FakeProjectModelsAi {
  offered: { id: string; provider: string }[];
  default: string | null;
  defaultsByDifficulty: Record<string, string | null>;
  reviewAgentDefault: string | null;
  designRunDefault: string | null;
  /** Tier key per core org id; a missing id answers null (no tier). */
  tiers: Map<string, string | null>;
  /** The run offer, the tiers or the planner door is down (5xx). */
  offerDown: boolean;
  tiersDown: boolean;
  plannerDown: boolean;
  /** Whether motir-ai says the org qualifies, per core org id (default: by tier). */
  plannerQualifies: (coreOrganizationId: string) => boolean;
  /** The planning-side offer and the org / platform answers. */
  plannerOffered: { id: string; provider: string }[];
  plannerOrg: Partial<Record<(typeof PLANNER_FUNCTIONS)[number], string>>;
  plannerPlatform: string;
  /** Stored project choices, keyed `${coreProjectId}:${function}`. */
  plannerOverrides: Map<string, string>;
  /** The next PUT answers this problem code instead of writing. */
  refuseNextPut: string | null;
  calls: { url: string; method: string; body: Record<string, unknown> | null }[];
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, code: string) =>
  new Response(JSON.stringify({ type: 'about:blank', title: code, status, code, detail: code }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });

export function newFakeProjectModelsAi(): FakeProjectModelsAi {
  const state: FakeProjectModelsAi = {
    offered: [
      { id: 'claude-opus-5', provider: 'anthropic' },
      { id: 'claude-opus-5-5', provider: 'anthropic' },
      { id: 'claude-sonnet-5-5', provider: 'anthropic' },
    ],
    default: 'claude-opus-5-5',
    defaultsByDifficulty: {
      trivial: 'claude-sonnet-5-5',
      low: 'claude-sonnet-5-5',
      medium: 'claude-opus-5-5',
      high: 'claude-opus-5-5',
    },
    reviewAgentDefault: null,
    designRunDefault: null,
    tiers: new Map(),
    offerDown: false,
    tiersDown: false,
    plannerDown: false,
    plannerQualifies: (id) => {
      const tier = state.tiers.get(id) ?? null;
      return tier !== null && tier !== 'free' && tier !== 'standard';
    },
    plannerOffered: [
      { id: 'plan-a', provider: 'anthropic' },
      { id: 'plan-b', provider: 'anthropic' },
    ],
    plannerOrg: {},
    plannerPlatform: 'plan-a',
    plannerOverrides: new Map(),
    refuseNextPut: null,
    calls: [],
  };
  return state;
}

/** The answer a project read gets, computed the way motir-ai's resolver does. */
function plannerRead(
  state: FakeProjectModelsAi,
  coreProjectId: string,
  coreOrganizationId: string,
) {
  const qualifies = state.plannerQualifies(coreOrganizationId);
  const offered = new Set(state.plannerOffered.map((m) => m.id));
  return {
    known: true,
    qualifies,
    offered: state.plannerOffered,
    functions: PLANNER_FUNCTIONS.map((fn) => {
      const stored = state.plannerOverrides.get(`${coreProjectId}:${fn}`) ?? null;
      const org = state.plannerOrg[fn];
      const inherited =
        qualifies && org && offered.has(org)
          ? { model: org, source: 'org' }
          : { model: state.plannerPlatform, source: 'audience' };
      const effective =
        qualifies && stored && offered.has(stored)
          ? { model: stored, source: 'project' }
          : inherited;
      return {
        function: fn,
        override: stored
          ? {
              model: stored,
              offered: offered.has(stored),
              updatedAt: '2026-12-02T00:00:00.000Z',
              updatedByCoreUserId: 'u',
            }
          : null,
        inherited,
        effective,
      };
    }),
  };
}

export function installFakeProjectModelsAi(state: FakeProjectModelsAi): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
      state.calls.push({ url, method, body });
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/v1/agent-models') {
        if (state.offerDown) return problem(500, 'internal_error');
        return json(200, {
          models: state.offered,
          default: state.default,
          defaultsByDifficulty: state.defaultsByDifficulty,
          reviewAgentDefault: state.reviewAgentDefault,
          designRunDefault: state.designRunDefault,
        });
      }
      if (pathname === '/v1/admin/orgs/tiers') {
        if (state.tiersDown) return problem(500, 'internal_error');
        const ids = (body?.['coreOrganizationIds'] as string[] | undefined) ?? [];
        return json(200, {
          orgs: ids.map((id) => ({ coreOrganizationId: id, tierKey: state.tiers.get(id) ?? null })),
        });
      }
      const overrides = /^\/v1\/projects\/([^/]+)\/planner-model-overrides$/.exec(pathname);
      if (overrides) {
        if (state.plannerDown) return problem(500, 'internal_error');
        const coreProjectId = decodeURIComponent(overrides[1]!);
        if (method === 'GET') {
          return json(
            200,
            plannerRead(state, coreProjectId, searchParams.get('coreOrganizationId') ?? ''),
          );
        }
        if (state.refuseNextPut) {
          const code = state.refuseNextPut;
          state.refuseNextPut = null;
          return problem(code === 'permission_denied' ? 403 : 422, code);
        }
        const orgId = String(body?.['coreOrganizationId']);
        if (!state.plannerQualifies(orgId)) return problem(403, 'permission_denied');
        const changes = (body?.['changes'] as { function: string; model: string | null }[]) ?? [];
        return json(200, {
          changes: changes.map((c) => {
            const key = `${coreProjectId}:${c.function}`;
            const previousModel = state.plannerOverrides.get(key) ?? null;
            if (c.model === null) state.plannerOverrides.delete(key);
            else state.plannerOverrides.set(key, c.model);
            return {
              function: c.function,
              previousModel,
              model: c.model,
              updatedAt: '2026-12-02T01:00:00.000Z',
            };
          }),
        });
      }
      return problem(404, 'not_found');
    }),
  );
}
