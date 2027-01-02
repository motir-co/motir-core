import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { AutomationEngineEventInput } from '@/lib/services/automationEngineService';
import { automationEngineService } from '@/lib/services/automationEngineService';
import { GET as getBacklog } from '@/app/api/v1/projects/[projectKey]/backlog/route';
import { GET as getCount } from '@/app/api/v1/projects/[projectKey]/work-items/count/route';
import { GET as getWorkItems } from '@/app/api/v1/projects/[projectKey]/work-items/route';
import { GET as getSprintItems } from '@/app/api/v1/sprints/[sprintId]/work-items/route';
import { resetRateLimitStore } from '@/lib/api/v1/rateLimit';
import {
  encodeFilterEnvelope,
  encodeFilterParam,
  type FilterAst,
  type FilterCondition,
} from '@/lib/filters/ast';
import { FilterValidationError } from '@/lib/filters/errors';
import { DEFAULT_SORT } from '@/lib/issues/issueListView';
import { parseAdvancedFilterParam } from '@/lib/issues/issueListAdvancedFilter';
import { runSearchWorkItems } from '@/lib/mcp/tools/searchWorkItems';
import { aiBoundaryService } from '@/lib/services/aiBoundaryService';
import { boardsService } from '@/lib/services/boardsService';
import { releaseService } from '@/lib/services/releaseService';
import { savedFiltersService } from '@/lib/services/savedFiltersService';
import { workItemsService } from '@/lib/services/workItemsService';
import { createV1ProjectCaller, type V1ProjectCaller } from '../fixtures/apiV1Fixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';
import { aCard, aRelease, putInto, type LiveProject } from '../helpers/releaseCardFixtures';

// The filter's RELEASE field (Story MOTIR-7139 · MOTIR-13923) on every door that reads the one
// shared filter: the items list, a saved filter, a board, a rule, the backlog, MCP and REST.

beforeEach(async () => {
  await truncateAuthTables();
  resetRateLimitStore();
});
afterAll(async () => {
  await adminDb.$disconnect();
});

/**
 * Releases 1.0 and 2.0, and five cards. The story is in none while its child is in 1.0.
 */
async function aProjectWithReleases() {
  const caller = await createV1ProjectCaller();
  const fx = caller.fixture;
  await adminDb.project.update({ where: { id: fx.projectId }, data: { phase: 'live' } });
  const p: LiveProject = { ...fx, at: { key: fx.projectIdentifier, ctx: fx.ctx } };
  const one = await aRelease(p, '1.0');
  const two = await aRelease(p, '2.0', '2999-04-01');
  const story = await aCard(p, 'story', 'Story');
  const child = await aCard(p, 'task', 'Child', { parentId: story.id });
  const first = await aCard(p, 'bug', 'First');
  const second = await aCard(p, 'task', 'Second');
  const loose = await aCard(p, 'task', 'Loose');
  await putInto(p, one.id, child, first);
  await putInto(p, two.id, second);
  return { caller, p, one, two, story, child, first, second, loose };
}
type Seeded = Awaited<ReturnType<typeof aProjectWithReleases>>;

const where = (
  operator: FilterCondition['operator'],
  value: FilterCondition['value'] = null,
  ...more: FilterCondition[]
): FilterAst => ({
  combinator: 'and',
  conditions: [{ field: 'release', operator, value }, ...more],
});

/** The titles the items list shows for a filter, with its own count. */
async function listed(p: LiveProject, ast: FilterAst) {
  const { items, total } = await workItemsService.getProjectIssuesList(
    p.projectId,
    { sort: DEFAULT_SORT, filter: { ast } },
    p.ctx,
  );
  expect(total).toBe(items.length);
  return items.map(({ title }) => title).sort();
}

describe('the items list', () => {
  it('finds cards by their own release, with each of the four conditions', async () => {
    const { p, one, two } = await aProjectWithReleases();
    expect(await listed(p, where('is_any_of', [one.id]))).toEqual(['Child', 'First']);
    expect(await listed(p, where('is_any_of', [one.id, two.id]))).toEqual([
      'Child',
      'First',
      'Second',
    ]);
    expect(await listed(p, where('is_none_of', [one.id]))).toEqual(['Loose', 'Second', 'Story']);
    expect(await listed(p, where('is_empty'))).toEqual(['Loose', 'Story']);
    expect(await listed(p, where('is_not_empty'))).toEqual(['Child', 'First', 'Second']);
  });

  it('combines with the other fields, under all and under any', async () => {
    const { p, one } = await aProjectWithReleases();
    const bugs: FilterCondition = { field: 'kind', operator: 'is_any_of', value: ['bug'] };
    const stories: FilterCondition = { field: 'kind', operator: 'is_any_of', value: ['story'] };
    expect(await listed(p, where('is_any_of', [one.id], bugs))).toEqual(['First']);
    expect(await listed(p, { ...where('is_any_of', [one.id], stories), combinator: 'or' })).toEqual(
      ['Child', 'First', 'Story'],
    );
  });

  it('keeps a parent that is not in the release above its child, in the tree alone', async () => {
    const { p, one, story } = await aProjectWithReleases();
    const tree = await workItemsService.getProjectTree(
      p.projectId,
      { ast: where('is_any_of', [one.id]) },
      p.ctx,
    );
    const parent = tree.find(({ id }) => id === story.id)!;
    expect(parent).toMatchObject({ matched: false, release: null });
    expect(parent.children).toMatchObject([{ matched: true, release: { version: '1.0' } }]);
  });

  it('finds nothing for a release that is gone or of another project, and does not fail', async () => {
    const { p, one, two } = await aProjectWithReleases();
    await releaseService.deleteRelease({ ...p.at, releaseId: two.id, moveCardsTo: null });
    const elsewhere = await aProjectWithReleases();
    for (const gone of [two.id, elsewhere.one.id, 'nothing']) {
      expect(await listed(p, where('is_any_of', [gone, one.id]))).toEqual([]);
      expect(await listed(p, where('is_none_of', [gone]))).toEqual([]);
      const orBugs: FilterCondition = { field: 'kind', operator: 'is_any_of', value: ['bug'] };
      expect(await listed(p, { ...where('is_any_of', [gone], orBugs), combinator: 'or' })).toEqual([
        'First',
      ]);
    }
  });

  it('names a release by its id alone: the address of a version finds nothing', async () => {
    const { p } = await aProjectWithReleases();
    expect(await listed(p, where('is_any_of', ['1.0']))).toEqual([]);
  });
});

describe('what a person keeps', () => {
  it('a shared address and a saved filter hold the same release after it is renamed', async () => {
    const { p, one } = await aProjectWithReleases();
    const ast = where('is_any_of', [one.id]);
    const { id } = await savedFiltersService.create(
      p.projectIdentifier,
      { name: 'Mine', visibility: 'private', filterParam: encodeFilterParam(ast) },
      p.ctx,
    );
    await releaseService.updateRelease({
      ...p.at,
      releaseId: one.id,
      input: { version: '1.1' },
    });
    const saved = await savedFiltersService.resolve(p.projectIdentifier, id, p.ctx);
    expect(saved.ast).toEqual(ast);
    expect(parseAdvancedFilterParam(encodeFilterParam(ast))).toMatchObject({
      state: 'active',
      ast,
    });
    expect(await listed(p, ast)).toEqual(['Child', 'First']);
  });

  it('offers the releases in the order of their page, and none before the project is live', async () => {
    const { p, one, two } = await aProjectWithReleases();
    const at = { projectId: p.projectId, ctx: p.ctx };
    await aRelease(p, '0.9', '2000-01-01');
    await aRelease(p, '0.8', '1999-01-01');
    await adminDb.release.updateMany({
      where: { version: { in: ['0.9', '0.8'] } },
      data: { stage: 'released' },
    });
    const { offered, releases } = await releaseService.listForFilter(at);
    expect(offered).toBe(true);
    expect(releases.map(({ version }) => version)).toEqual(['1.0', '2.0', '0.9', '0.8']);
    expect(releases[0]).toEqual({ id: one.id, version: '1.0' });
    expect(releases[1]!.id).toBe(two.id);

    expect(await releaseService.listForFilter({ ...at, offer: false })).toEqual({
      offered: false,
      releases,
    });
    await adminDb.project.update({ where: { id: p.projectId }, data: { phase: 'developing' } });
    expect(await releaseService.listForFilter(at)).toEqual({ offered: false, releases: [] });
  });
});

describe('the other places with this filter', () => {
  it('a board’s stored filter shows the same cards, and nothing once the release is gone', async () => {
    const { p, one } = await aProjectWithReleases();
    const { id: boardId } = await adminDb.board.findFirstOrThrow({
      where: { projectId: p.projectId },
    });
    await adminDb.board.update({
      where: { id: boardId },
      data: { filter: encodeFilterEnvelope(where('is_any_of', [one.id])) as never },
    });
    const shown = async () => {
      const { columns } = await boardsService.getBoard(p.projectId, p.ctx, boardId);
      return columns.flatMap((c) => c.cards.map(({ title }) => title)).sort();
    };
    expect(await shown()).toEqual(['Child', 'First']);
    await releaseService.deleteRelease({ ...p.at, releaseId: one.id, moveCardsTo: null });
    expect(await shown()).toEqual([]);
  });

  it('a rule runs for a card in the release, and for none once it is gone', async () => {
    const { p, one, first, second } = await aProjectWithReleases();
    const ast = where('is_any_of', [one.id]);
    const passes = (workItemId: string) =>
      automationEngineService.evaluateConditions(
        {
          projectId: p.projectId,
          workspaceId: p.workspaceId,
          conditionAst: encodeFilterEnvelope(ast),
        } as never,
        { workItemId } as AutomationEngineEventInput,
      );
    expect(await passes(first.id)).toBe(true);
    expect(await passes(second.id)).toBe(false);
    await releaseService.deleteRelease({ ...p.at, releaseId: one.id, moveCardsTo: null });
    expect(await passes(first.id)).toBe(false);
  });
});

describe('an agent and a script', () => {
  const bearer = (caller: V1ProjectCaller, path: string, ast: FilterAst) =>
    new Request(
      `http://localhost:3000${path}?filter=${encodeURIComponent(encodeFilterParam(ast))}`,
      { headers: caller.headers },
    );

  /** The keys REST's list, REST's count and MCP answer for one filter. */
  async function asked({ caller, p }: Seeded, ast: FilterAst) {
    const params = Promise.resolve({ projectKey: p.projectIdentifier });
    const base = `/api/v1/projects/${p.projectIdentifier}/work-items`;
    const list = await getWorkItems(bearer(caller, base, ast), { params });
    const count = await getCount(bearer(caller, `${base}/count`, ast), { params });
    const mcp = await runSearchWorkItems(
      { projectKey: p.projectIdentifier, filter: { version: 'v1', ...ast } } as never,
      p.ctx,
    );
    const agent = await aiBoundaryService.searchWorkItems(p.projectId, { ast }, p.ctx);
    const keys = ((await list.json()) as { items: Array<{ key: string }> }).items
      .map(({ key }) => key)
      .sort();
    expect((await count.json()) as { count: number }).toEqual({ count: keys.length });
    const found = mcp.structuredContent as { items: Array<{ key: string }> };
    expect(found.items.map(({ key }) => key).sort()).toEqual(keys);
    expect(agent.items).toHaveLength(keys.length);
    return keys;
  }

  it('name a release by its version, its id, or both, and find what the list finds', async () => {
    const seeded = await aProjectWithReleases();
    const { one, two, child, first, second, story, loose } = seeded;
    const keys = (...cards: Array<{ identifier: string }>) =>
      cards.map(({ identifier }) => identifier).sort();
    expect(await asked(seeded, where('is_any_of', ['1.0']))).toEqual(keys(child, first));
    expect(await asked(seeded, where('is_any_of', [one.id]))).toEqual(keys(child, first));
    expect(await asked(seeded, where('is_any_of', [' 1.0 ', two.id]))).toEqual(
      keys(child, first, second),
    );
    expect(await asked(seeded, where('is_none_of', ['2.0']))).toEqual(
      keys(child, first, story, loose),
    );
    expect(await asked(seeded, where('is_empty'))).toEqual(keys(story, loose));
    expect(await asked(seeded, where('is_any_of', ['9.9', '1.0']))).toEqual([]);
  });

  it('read a value that is both as a version', async () => {
    const seeded = await aProjectWithReleases();
    await releaseService.updateRelease({
      ...seeded.p.at,
      releaseId: seeded.two.id,
      input: { version: seeded.one.id },
    });
    expect(await asked(seeded, where('is_any_of', [seeded.one.id]))).toEqual([
      seeded.second.identifier,
    ]);
  });

  it('narrow the backlog and a sprint the same way', async () => {
    const { caller, p, first, child } = await aProjectWithReleases();
    const sprint = await adminDb.sprint.create({
      data: { workspaceId: p.workspaceId, projectId: p.projectId, name: 'S', sequence: 1 },
    });
    await adminDb.workItem.update({ where: { id: first.id }, data: { sprintId: sprint.id } });
    const ast = where('is_any_of', ['1.0']);
    const keysOf = async (res: Response) =>
      ((await res.json()) as { items: Array<{ key: string }> }).items.map(({ key }) => key);

    const backlog = await getBacklog(
      bearer(caller, `/api/v1/projects/${p.projectIdentifier}/backlog`, ast),
      { params: Promise.resolve({ projectKey: p.projectIdentifier }) },
    );
    expect(await keysOf(backlog)).toEqual([child.identifier]);
    const inSprint = await getSprintItems(
      bearer(caller, `/api/v1/sprints/${sprint.id}/work-items`, ast),
      { params: Promise.resolve({ sprintId: sprint.id }) },
    );
    expect(await keysOf(inSprint)).toEqual([first.identifier]);
  });

  it('are refused an unknown condition and an empty list', async () => {
    const { caller, p } = await aProjectWithReleases();
    const params = Promise.resolve({ projectKey: p.projectIdentifier });
    const path = `/api/v1/projects/${p.projectIdentifier}/work-items`;
    for (const ast of [where('contains', '1.0'), where('is_any_of', [])]) {
      expect((await getWorkItems(bearer(caller, path, ast), { params })).status).toBe(422);
      // The tool answers what the service throws as a tool error (`tests/mcp/search.test.ts`).
      await expect(
        runSearchWorkItems(
          { projectKey: p.projectIdentifier, filter: { version: 'v1', ...ast } } as never,
          p.ctx,
        ),
      ).rejects.toBeInstanceOf(FilterValidationError);
    }
  });
});
