import { beforeEach, describe, expect, it } from 'vitest';
import { resetRateLimitStore } from '@/lib/api/v1/rateLimit';
import { dispatchRunOpenedSchema } from '@/lib/api/v1/workLoop/schema';
import { RUN_TOKEN_ROUTES } from '@/lib/hostedRuns/runTokenRoutes';
import { runCredentialService } from '@/lib/services/runCredentialService';
import { workItemRepairService } from '@/lib/services/workItemRepairService';
import { workItemsService } from '@/lib/services/workItemsService';
import { workItemRepository } from '@/lib/repositories/workItemRepository';
import { withWorkspaceContext } from '@/lib/workspaces/context';
import { bearer, createV1ProjectCaller, type V1ProjectCaller } from '../../fixtures/apiV1Fixtures';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';
import {
  connectRepairRepo,
  deliveredPr,
  setStatus,
  throwawayRepoName,
} from '../../helpers/repairFixtures';

// A hosted run's own credential reaches its RUN'S cards — every leg, and the
// scope it was opened for — on every route the CLI's `motir run` calls, and no
// other card (MOTIR-6557, `hosted-run-runs-the-cli-as-the-app.md` §4). Real
// Postgres, the real bearer path.
//
// ⚠️ Each route is driven BOTH ways: a call that is admitted proves nothing
// about the lock unless the same call on a card outside the run is refused. A
// leg's call may still be refused for its own reasons (a 409 on a status move,
// a 404 on an unconnected repository) — what it must never be is the run-scope
// 403, so that is what the admitted arm asserts.

const BASE = 'http://localhost:3000/api/v1';
type Headers = Record<string, string>;
type Handler = (
  req: Request,
  args: { params: Promise<Record<string, string>> },
) => Promise<Response>;

const OUT_OF_SCOPE = 'DISPATCH_RUN_TOKEN_OUT_OF_SCOPE';

async function codeOf(res: Response): Promise<string | undefined> {
  return ((await res.clone().json()) as { code?: string }).code;
}

function request(method: string, path: string, headers: Headers, body?: unknown): Request {
  return new Request(`${BASE}${path}`, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function call(
  loader: () => Promise<Record<string, unknown>>,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  params: Record<string, string>,
  headers: Headers,
  body?: unknown,
): Promise<Response> {
  const mod = await loader();
  const handler = mod[method] as Handler;
  return handler(request(method, path, headers, body), { params: Promise.resolve(params) });
}

/** A card-keyed route of the table, with the body its request needs. */
interface CardRoute {
  path: string;
  method: 'GET' | 'POST';
  loader: () => Promise<Record<string, unknown>>;
  suffix: string;
  body?: unknown;
}

const CARD_ROUTES: CardRoute[] = [
  {
    path: '/api/v1/work-items/{key}',
    method: 'GET',
    suffix: '',
    loader: () => import('@/app/api/v1/work-items/[key]/route'),
  },
  {
    path: '/api/v1/work-items/{key}/designs',
    method: 'GET',
    suffix: '/designs',
    loader: () => import('@/app/api/v1/work-items/[key]/designs/route'),
  },
  {
    path: '/api/v1/work-items/{key}/dispatch-prompt',
    method: 'GET',
    suffix: '/dispatch-prompt',
    loader: () => import('@/app/api/v1/work-items/[key]/dispatch-prompt/route'),
  },
  {
    path: '/api/v1/work-items/{key}/how-to-test',
    method: 'GET',
    suffix: '/how-to-test',
    loader: () => import('@/app/api/v1/work-items/[key]/how-to-test/route'),
  },
  {
    path: '/api/v1/work-items/{key}/claim',
    method: 'POST',
    suffix: '/claim',
    loader: () => import('@/app/api/v1/work-items/[key]/claim/route'),
  },
  {
    path: '/api/v1/work-items/{key}/transitions',
    method: 'POST',
    suffix: '/transitions',
    body: { status: 'in_progress' },
    loader: () => import('@/app/api/v1/work-items/[key]/transitions/route'),
  },
  {
    path: '/api/v1/work-items/{key}/integration',
    method: 'POST',
    suffix: '/integration',
    body: { sessionBranch: 'hosted/run-legs' },
    loader: () => import('@/app/api/v1/work-items/[key]/integration/route'),
  },
  {
    path: '/api/v1/work-items/{key}/pull-requests',
    method: 'POST',
    suffix: '/pull-requests',
    body: {
      url: 'https://github.com/acme/api/pull/7',
      headRef: 'hosted/run-legs',
      baseRef: 'main',
    },
    loader: () => import('@/app/api/v1/work-items/[key]/pull-requests/route'),
  },
];

/**
 * The review run's routes (MOTIR-6821, MOTIR-11953) answer ONLY a `command: review` run's token, so
 * the `run_scope` token this file mints is refused there by the review-run check before any
 * leg question arises. Their binding — the run's own card, and a refusal for a card outside
 * it — is proven in `tests/api/v1/agent-review-routes.test.ts` with a review run's token.
 */
const REVIEW_RUN_ONLY = [
  'GET /api/v1/work-items/{key}/review-prompt',
  'POST /api/v1/work-items/{key}/agent-review',
  // An own-agent review's token only (MOTIR-11953), proven in
  // `tests/agentInstances/reviewInMyAgentVerdict.test.ts`.
  'POST /api/v1/work-items/{key}/review-verdict',
];

async function seedItem(
  caller: V1ProjectCaller,
  kind: 'story' | 'task',
  title: string,
  parentId?: string,
): Promise<{ id: string; key: string }> {
  const item = await workItemsService.createWorkItem(
    { projectId: caller.fixture.projectId, kind, title, ...(parentId ? { parentId } : {}) },
    caller.fixture.ctx,
  );
  return { id: item.id, key: item.identifier };
}

async function openRun(caller: V1ProjectCaller, body: Record<string, unknown>): Promise<string> {
  const { POST } = await import('@/app/api/v1/dispatch-runs/route');
  const res = await POST(request('POST', '/dispatch-runs', caller.headers, body), {
    params: Promise.resolve({}),
  });
  expect(res.status, 'seeding a run').toBe(201);
  return dispatchRunOpenedSchema.parse(await res.json()).run.id;
}

describe('a hosted run credential reaches its run’s legs and scope, and nothing else (MOTIR-6557)', () => {
  let caller: V1ProjectCaller;
  let parent: { id: string; key: string };
  let legA: { id: string; key: string };
  let legB: { id: string; key: string };
  let outside: { id: string; key: string };
  let otherParent: { id: string; key: string };
  let runId: string;
  let otherRunId: string;
  let run: Headers;

  beforeEach(async () => {
    await truncateAuthTables();
    resetRateLimitStore();
    caller = await createV1ProjectCaller({ scopes: ['read', 'work_items:write'] });
    parent = await seedItem(caller, 'story', 'the story this run drains');
    legA = await seedItem(caller, 'task', 'first child', parent.id);
    legB = await seedItem(caller, 'task', 'second child', parent.id);
    otherParent = await seedItem(caller, 'story', 'another story');
    outside = await seedItem(caller, 'task', 'a card outside the run', otherParent.id);

    runId = await openRun(caller, {
      projectKey: caller.projectKey,
      command: 'run_scope',
      origin: 'hosted',
      scopeKey: parent.key,
      cards: [
        { key: legA.key, disposition: 'queued' },
        { key: legB.key, disposition: 'queued' },
      ],
    });
    otherRunId = await openRun(caller, {
      projectKey: caller.projectKey,
      command: 'run',
      cards: [{ key: outside.key, disposition: 'queued' }],
    });
    const { token } = await runCredentialService.mintRunCredential({
      dispatchRunId: runId,
      dispatcherUserId: caller.fixture.owner.id,
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
    run = bearer(token);
  });

  it('every card-keyed route in the table is exercised here', () => {
    const tableCardPaths = RUN_TOKEN_ROUTES.filter((r) => r.path.includes('{key}'))
      .map((r) => `${r.method} ${r.path}`)
      .filter((p) => !REVIEW_RUN_ONLY.includes(p));
    expect(CARD_ROUTES.map((r) => `${r.method} ${r.path}`).sort()).toEqual(tableCardPaths.sort());
  });

  describe.each(CARD_ROUTES)('$method $path', (route) => {
    const at = (key: string) =>
      call(
        route.loader,
        route.method,
        `/work-items/${key}${route.suffix}`,
        { key },
        run,
        route.body,
      );

    it('admits a leg of the run (both legs of a two-leg parent run)', async () => {
      for (const leg of [legA, legB]) {
        const res = await at(leg.key);
        expect([401, 403], `${leg.key}: ${res.status} ${await codeOf(res)}`).not.toContain(
          res.status,
        );
      }
    });

    it('refuses a card outside the run with the run-scope 403', async () => {
      const res = await at(outside.key);
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe(OUT_OF_SCOPE);
    });
  });

  // The CLI holds a leg that waits on an unapproved design by these two answers
  // (MOTIR-13700): the blocker's own card is refused, the leg's verdicts name it.
  it('reads a leg’s design verdicts for a blocker it may not read, and tells a design from other work', async () => {
    const { ctx } = caller.fixture;
    const design = await seedItem(caller, 'task', 'a design in another story', otherParent.id);
    await workItemsService.updateWorkItem(design.id, { type: 'design' }, ctx);
    await setStatus(design.id, 'done');
    for (const blocker of [design, outside]) {
      await workItemsService.linkWorkItems(
        { fromId: legA.id, toId: blocker.id, kind: 'is_blocked_by' },
        ctx,
      );
    }

    const card = await call(
      () => import('@/app/api/v1/work-items/[key]/route'),
      'GET',
      `/work-items/${design.key}`,
      { key: design.key },
      run,
    );
    expect(card.status).toBe(403);
    expect(await codeOf(card)).toBe(OUT_OF_SCOPE);

    const verdicts = await call(
      () => import('@/app/api/v1/work-items/[key]/designs/route'),
      'GET',
      `/work-items/${legA.key}/designs`,
      { key: legA.key },
      run,
    );
    expect(verdicts.status).toBe(200);
    const { designs } = (await verdicts.json()) as { designs: Record<string, unknown>[] };
    expect(designs).toHaveLength(2);
    expect(designs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          designCardKey: design.key,
          verdict: 'not_approved',
          reason: 'no_result',
        }),
        expect.objectContaining({
          designCardKey: outside.key,
          verdict: 'not_approved',
          reason: 'not_a_design_card',
        }),
      ]),
    );
  });

  // The other half of that hold (MOTIR-13711): the verdicts call a decision
  // `not_a_design_card`, and the scope card's child rows say what it is.
  it('reads a refused blocker’s type, executor and status off the scope card’s child rows', async () => {
    const { ctx } = caller.fixture;
    const decision = await seedItem(caller, 'task', 'a decision elsewhere', otherParent.id);
    await workItemsService.updateWorkItem(
      decision.id,
      { type: 'decision', executor: 'coding_agent' },
      ctx,
    );
    await setStatus(decision.id, 'cancelled');
    await workItemsService.linkWorkItems(
      { fromId: legA.id, toId: decision.id, kind: 'is_blocked_by' },
      ctx,
    );
    const read = (key: string) =>
      call(
        () => import('@/app/api/v1/work-items/[key]/route'),
        'GET',
        `/work-items/${key}`,
        { key },
        run,
      );

    const refused = await read(decision.key);
    expect(refused.status).toBe(403);
    expect(await codeOf(refused)).toBe(OUT_OF_SCOPE);

    const scope = await read(parent.key);
    expect(scope.status).toBe(200);
    const { children } = (await scope.json()) as {
      children: { key: string; dependencies: { blockedBy: unknown[] } }[];
    };
    expect(children.find((c) => c.key === legA.key)?.dependencies.blockedBy).toEqual([
      {
        key: decision.key,
        title: 'a decision elsewhere',
        status: 'cancelled',
        type: 'decision',
        executor: 'coding_agent',
      },
    ]);
  });

  it('reads the run’s SCOPE card (the parent it closes out) but no other container', async () => {
    const detail = () => import('@/app/api/v1/work-items/[key]/route');
    const own = await call(detail, 'GET', `/work-items/${parent.key}`, { key: parent.key }, run);
    expect(own.status).toBe(200);
    const other = await call(
      detail,
      'GET',
      `/work-items/${otherParent.key}`,
      { key: otherParent.key },
      run,
    );
    expect(other.status).toBe(403);
    expect(await codeOf(other)).toBe(OUT_OF_SCOPE);
  });

  describe('POST /api/v1/scope-claims', () => {
    const claim = (body: unknown) =>
      call(() => import('@/app/api/v1/scope-claims/route'), 'POST', '/scope-claims', {}, run, body);

    it('claims its own run’s scope', async () => {
      const res = await claim({ kind: 'work_item', key: parent.key });
      expect(res.status, `${await codeOf(res)}`).toBe(200);
    });

    it('refuses another container, and any sprint', async () => {
      const other = await claim({ kind: 'work_item', key: otherParent.key });
      expect(other.status).toBe(403);
      expect(await codeOf(other)).toBe(OUT_OF_SCOPE);
      const sprint = await claim({ kind: 'sprint', projectKey: caller.projectKey });
      expect(sprint.status).toBe(403);
      expect(await codeOf(sprint)).toBe(OUT_OF_SCOPE);
    });
  });

  describe('POST /api/v1/sessions/complete', () => {
    const complete = (headers: Headers, sessionBranch: string) =>
      call(
        () => import('@/app/api/v1/sessions/complete/route'),
        'POST',
        '/sessions/complete',
        {},
        headers,
        {
          sessionBranch,
        },
      );
    // Seed each card's session branch directly: what is under test is which
    // cards a run token may COMPLETE, not how a branch gets recorded.
    const onBranch = (id: string, sessionBranch: string) =>
      withWorkspaceContext(caller.fixture.ctx, (tx) =>
        workItemRepository.update(id, { sessionBranch }, tx),
      );

    it('completes a session of its own legs, and refuses one carrying a card outside the run', async () => {
      await onBranch(legA.id, 'hosted/own');
      await onBranch(outside.id, 'hosted/foreign');

      const own = await complete(run, 'hosted/own');
      expect([401, 403], `${own.status} ${await codeOf(own)}`).not.toContain(own.status);

      const foreign = await complete(run, 'hosted/foreign');
      expect(foreign.status).toBe(403);
      expect(await codeOf(foreign)).toBe(OUT_OF_SCOPE);
    });
  });

  it('reads its OWN run’s close-out prompt and not another run’s', async () => {
    const closeOut = (id: string) =>
      call(
        () => import('@/app/api/v1/dispatch-runs/[id]/close-out-prompt/route'),
        'GET',
        `/dispatch-runs/${id}/close-out-prompt`,
        { id },
        run,
      );
    const own = await closeOut(runId);
    expect([401, 403], `${own.status} ${await codeOf(own)}`).not.toContain(own.status);
    const other = await closeOut(otherRunId);
    expect(other.status).toBe(403);
    expect(await codeOf(other)).toBe(OUT_OF_SCOPE);
  });

  it('reads its own project (the ready set, the work-item list) and who it is', async () => {
    const params = { projectKey: caller.projectKey };
    // The three ready LANES (MOTIR-6832) answer the project-bound token; the flat
    // `GET …/ready` they replaced is gone (MOTIR-6841).
    for (const lane of ['leaves', 'containers', 'bugs'] as const) {
      const res = await call(
        () => import(`@/app/api/v1/projects/[projectKey]/ready/${lane}/route`),
        'GET',
        `/projects/${caller.projectKey}/ready/${lane}`,
        params,
        run,
      );
      expect(res.status, lane).toBe(200);
    }
    const list = await call(
      () => import('@/app/api/v1/projects/[projectKey]/work-items/route'),
      'GET',
      `/projects/${caller.projectKey}/work-items`,
      params,
      run,
    );
    expect(list.status).toBe(200);
    const me = await call(() => import('@/app/api/v1/me/route'), 'GET', '/me', {}, run);
    expect(me.status).toBe(200);
  });

  describe('what stays refused', () => {
    it('POST /api/v1/dispatch-runs — the server opens hosted runs', async () => {
      const res = await call(
        () => import('@/app/api/v1/dispatch-runs/route'),
        'POST',
        '/dispatch-runs',
        {},
        run,
        {
          projectKey: caller.projectKey,
          command: 'run',
          cards: [{ key: legA.key, disposition: 'queued' }],
        },
      );
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('RUN_TOKEN_NOT_ALLOWED');
    });

    it('GET /api/v1/workspaces — the dispatcher’s other workspaces are not the run’s', async () => {
      const res = await call(
        () => import('@/app/api/v1/workspaces/route'),
        'GET',
        '/workspaces',
        {},
        run,
      );
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('RUN_TOKEN_NOT_ALLOWED');
    });

    it('an AI planning route (the expansion) — even on a leg', async () => {
      const res = await call(
        () => import('@/app/api/v1/work-items/[key]/expansions/route'),
        'POST',
        `/work-items/${legA.key}/expansions`,
        { key: legA.key },
        run,
        {},
      );
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('RUN_TOKEN_NOT_ALLOWED');
    });

    it('a write outside the table, even on a leg (PATCH the card)', async () => {
      const res = await call(
        () => import('@/app/api/v1/work-items/[key]/route'),
        'PATCH',
        `/work-items/${legA.key}`,
        { key: legA.key },
        run,
        { title: 'renamed by an agent' },
      );
      expect(res.status).toBe(403);
      expect(await codeOf(res)).toBe('RUN_TOKEN_NOT_ALLOWED');
    });
  });
});

// A REPAIR of a story reads the cards under it (MOTIR-13643). Its run has ONE leg, the
// story, but the contracts its children deliver are written on the children, and the CLI
// puts them in the repair prompt by reading each child with this credential.
//
// ⚠️ THE REFUSALS ARE THE POINT. The token holds `work_item:edit`, so every other card
// route is driven on a child too: the read is the only door that opened.
describe('a hosted repair’s credential reads the cards under the card it repairs (MOTIR-13643)', () => {
  let caller: V1ProjectCaller;
  let story: { id: string; key: string };
  let child: { id: string; key: string };
  let repair: Headers;

  const mint = async (dispatchRunId: string): Promise<Headers> => {
    const { token } = await runCredentialService.mintRunCredential({
      dispatchRunId,
      dispatcherUserId: caller.fixture.owner.id,
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });
    return bearer(token);
  };
  const read = (key: string, headers: Headers) =>
    call(
      () => import('@/app/api/v1/work-items/[key]/route'),
      'GET',
      `/work-items/${key}`,
      { key },
      headers,
    );
  const expectOutOfScope = async (res: Response) => {
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe(OUT_OF_SCOPE);
  };

  beforeEach(async () => {
    await truncateAuthTables();
    resetRateLimitStore();
    caller = await createV1ProjectCaller({ scopes: ['read', 'work_items:write'] });
    const { fixture } = caller;
    story = await seedItem(caller, 'story', 'the story under repair');
    child = await seedItem(caller, 'task', 'a child it was built with', story.id);
    await workItemsService.updateWorkItem(
      child.id,
      { descriptionMd: '## Deliverables\n\n- `GET /export` answers `{ url }`' },
      fixture.ctx,
    );
    await setStatus(story.id, 'implemented');
    await setStatus(child.id, 'implemented');
    const repo = await connectRepairRepo(fixture, throwawayRepoName('web'));
    await deliveredPr(fixture, story.id, repo, {
      headRef: `subtask/${story.key}`,
      checks: { Vitest: 'failure' },
    });
    // The run the person's press opens, by the claim itself — never a hand-made row.
    const claim = await workItemRepairService.claimRepair(
      fixture.projectId,
      story.key,
      fixture.ctx,
      {
        opening: {
          origin: 'hosted',
          agent: 'opencode',
          model: 'anthropic/claude-test',
          idempotencyKey: 'press-1',
        },
      },
    );
    expect(claim.outcome).toBe('claimed');
    repair = await mint(claim.runId!);
  });

  it('reads the story, then every child it lists, with the promise the child wrote', async () => {
    const own = await read(story.key, repair);
    expect(own.status).toBe(200);
    const { children } = (await own.json()) as { children: { key: string }[] };
    expect(children.map((c) => c.key)).toEqual([child.key]);

    const res = await read(child.key, repair);
    expect(res.status, `${await codeOf(res)}`).toBe(200);
    const { descriptionMd } = (await res.json()) as { descriptionMd: string };
    expect(descriptionMd).toContain('`GET /export` answers `{ url }`');
  });

  it.each(CARD_ROUTES.filter((r) => r.suffix !== ''))(
    'opens no other door on a child: $method $path is still refused',
    async (route) => {
      await expectOutOfScope(
        await call(
          route.loader,
          route.method,
          `/work-items/${child.key}${route.suffix}`,
          { key: child.key },
          repair,
          route.body,
        ),
      );
      const row = await adminDb.workItem.findUniqueOrThrow({ where: { id: child.id } });
      expect(row).toMatchObject({ status: 'implemented', assigneeId: null, sessionBranch: null });
    },
  );

  it('cannot edit a child through the same path it reads', async () => {
    const res = await call(
      () => import('@/app/api/v1/work-items/[key]/route'),
      'PATCH',
      `/work-items/${child.key}`,
      { key: child.key },
      repair,
      { title: 'rewritten' },
    );
    expect(res.status).toBe(403);
    expect(await codeOf(res)).toBe('RUN_TOKEN_NOT_ALLOWED');
  });

  it('reads no other card: another story, its child, a root card, or an archived child', async () => {
    const other = await seedItem(caller, 'story', 'another story');
    const cousin = await seedItem(caller, 'task', 'its child', other.id);
    const root = await seedItem(caller, 'task', 'a card with no parent');
    await adminDb.workItem.update({ where: { id: child.id }, data: { archivedAt: new Date() } });
    for (const card of [other, cousin, root, child]) {
      await expectOutOfScope(await read(card.key, repair));
    }
  });

  it('a BUILD run over the same story still reads only its legs and scope', async () => {
    const leg = await seedItem(caller, 'task', 'the one leg', story.id);
    const build = await mint(
      await openRun(caller, {
        projectKey: caller.projectKey,
        command: 'run_scope',
        origin: 'hosted',
        scopeKey: story.key,
        cards: [{ key: leg.key, disposition: 'queued' }],
      }),
    );
    expect((await read(leg.key, build)).status).toBe(200);
    await expectOutOfScope(await read(child.key, build));
  });

  it('an ordinary token reads the child as before', async () => {
    expect((await read(child.key, caller.headers)).status).toBe(200);
  });
});
