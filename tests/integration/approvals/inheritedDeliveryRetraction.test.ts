import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { adminDb } from '../../helpers/adminDb';
import { truncateAuthTables } from '../../helpers/db';
import { linkPrByIdentifier } from '../../helpers/prLink';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import type { RawPreplanStateResponse } from '@/lib/ai/types';

// AN INHERITED DELIVERY FOLLOWS ITS CHILD (Bug MOTIR-11839), on a REAL Postgres through
// the real link, unlink, move, file, plan-approve, settings, webhook and reconcile doors.
//
// MOTIR-11835 made a link write the child's pull request on every non-epic ancestor
// (`inherited = true`) when "Complete children when a parent is done" is on, and nothing
// took it back: unlinking the child left the parent merging a pull request somebody had
// declared was not this work, a re-parent left the OLD parent delivering it while the new
// one never did, and turning the switch off left every row standing. The inherited rows
// are now reconciled against the rule wherever its inputs move — and a row an ancestor was
// linked to in its own right is never touched.
//
// Deleting the child is one more such input (Bug MOTIR-11901): the FK cascade took the
// child's own row, but not the row its parent inherited from it. Archiving it is another
// (Bug MOTIR-11917): the downward cascade never reaches an archived child, so its parent
// must not merge its pull request.

vi.mock('@/lib/jobs/sendEvent', () => ({ sendEvent: async () => {} }));
vi.mock('@/lib/ai/motirAiClient', () => ({ getPreplanState: vi.fn() }));

const { getPreplanState } = await import('@/lib/ai/motirAiClient');
const { usersService } = await import('@/lib/services/usersService');
const { workspacesService } = await import('@/lib/services/workspacesService');
const { projectsService } = await import('@/lib/services/projectsService');
const { workItemsService } = await import('@/lib/services/workItemsService');
const { foldersService } = await import('@/lib/services/foldersService');
const { plansService } = await import('@/lib/services/plansService');
const { projectStatusAutomationService } =
  await import('@/lib/services/projectStatusAutomationService');
const { githubInstallationService } = await import('@/lib/services/githubInstallationService');
const { githubWebhookService } = await import('@/lib/services/githubWebhookService');
const { githubPullRequestService } = await import('@/lib/services/githubPullRequestService');
const { reconcileInheritedDeliveries } = await import('@/lib/services/inheritedDeliveryService');
const { withWorkspaceContext } = await import('@/lib/workspaces/context');
const { workItemDeliveryRepository } =
  await import('@/lib/repositories/workItemDeliveryRepository');

const INSTALLATION_ID = 'inst-11839';
const REPO_PROVIDER_ID = '11839';
const INSTALLATION = { id: INSTALLATION_ID, account: { login: 'moooon', type: 'Organization' } };

async function makeScenario(email: string, opts: { cascade: boolean } = { cascade: true }) {
  const user = await usersService.createUser({ email, password: 'hunter2hunter2', name: 'Owner' });
  const { workspace } = await workspacesService.createWorkspace({
    name: 'Acme',
    ownerUserId: user.id,
  });
  const project = await projectsService.createProject({
    workspaceId: workspace.id,
    actorUserId: user.id,
    name: 'Acme',
    identifier: 'ACME',
  });
  await adminDb.project.update({
    where: { id: project.id },
    data: { autoCompleteChildrenOnParentDone: opts.cascade },
  });
  await githubInstallationService.persistInstallation({
    workspaceId: workspace.id,
    installation: {
      installationId: INSTALLATION_ID,
      accountLogin: 'moooon',
      accountType: 'Organization',
    },
    repos: [
      {
        providerRepoId: REPO_PROVIDER_ID,
        owner: 'moooon',
        name: 'acme',
        defaultBranch: 'main',
        archived: false,
      },
    ],
  });
  return { user, workspace, project, ctx: { userId: user.id, workspaceId: workspace.id } };
}

type Scenario = Awaited<ReturnType<typeof makeScenario>>;

const ci = (headSha: string, number: number) =>
  githubWebhookService.handleEvent('check_suite', {
    action: 'completed',
    installation: INSTALLATION,
    repository: { id: Number(REPO_PROVIDER_ID) },
    check_suite: {
      head_sha: headSha,
      head_branch: null,
      status: 'completed',
      conclusion: 'success',
      app: { slug: 'github-actions' },
      pull_requests: [{ number }],
    },
  });

const pullRequestEvent = (number: number, headRef: string, merged = false) =>
  githubWebhookService.handleEvent('pull_request', {
    action: merged ? 'closed' : 'opened',
    installation: INSTALLATION,
    repository: { id: Number(REPO_PROVIDER_ID) },
    pull_request: {
      number,
      state: merged ? 'closed' : 'open',
      merged,
      title: `A change (${headRef})`,
      head: { ref: headRef },
      base: { ref: 'main' },
      user: { id: 4242 },
    },
  });

const link = (identifier: string, number: number, headRef = `branch/${number}`) =>
  linkPrByIdentifier({ identifier, owner: 'moooon', name: 'acme', number, headRef });

const unlink = (s: Scenario, item: { id: string }, number: number) =>
  githubPullRequestService.unlinkPullRequestByCoordinates(
    { workItemId: item.id, projectId: s.project.id, owner: 'moooon', name: 'acme', number },
    s.ctx,
  );

const prId = async (number: number) =>
  (await adminDb.githubPullRequest.findFirstOrThrow({ where: { number } })).id;

/** The pull requests a card delivers, as stored, each with its provenance. */
async function deliveries(workItemId: string): Promise<string[]> {
  const rows = await adminDb.workItemDelivery.findMany({
    where: { workItemId },
    select: { githubPullRequestId: true, inherited: true },
  });
  const prs = await adminDb.githubPullRequest.findMany({
    where: { id: { in: rows.map((r) => r.githubPullRequestId) } },
    select: { id: true, number: true },
  });
  const numberOf = new Map(prs.map((p) => [p.id, p.number]));
  return rows
    .map((r) => `#${numberOf.get(r.githubPullRequestId)}${r.inherited ? ' inherited' : ''}`)
    .sort();
}

const mergeGatesOf = (workItemId: string) =>
  adminDb.approvalGate.findMany({
    where: { workItemId, kind: 'pull_request_approval' },
    orderBy: { createdAt: 'asc' },
  });

const awaitingOf = async (workItemId: string) =>
  (await mergeGatesOf(workItemId)).filter((g) => g.state === 'awaiting');

const create = (
  s: Scenario,
  kind: 'epic' | 'story' | 'task' | 'subtask',
  title: string,
  parentId?: string,
) => workItemsService.createWorkItem({ projectId: s.project.id, kind, title, parentId }, s.ctx);

async function story(s: Scenario, title = 'The story', children = 1) {
  const parent = await create(s, 'story', title);
  const kids = [];
  for (let i = 0; i < children; i++)
    kids.push(await create(s, 'subtask', `${title} ${i}`, parent.id));
  return { parent, kids };
}

beforeEach(async () => {
  await truncateAuthTables();
  _resetInstallationTokenCache();
  await adminDb.$executeRawUnsafe('TRUNCATE TABLE "approval_gate" RESTART IDENTITY CASCADE');
  vi.mocked(getPreplanState).mockResolvedValue({
    session: null,
    docs: [],
    catalog: null,
  } as RawPreplanStateResponse);
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe("unlinking a child's pull request (AC 1)", () => {
  it('reproduction: the story stops delivering the pull request its child was unlinked from', async () => {
    const s = await makeScenario('11839-unlink@example.com');
    const {
      parent,
      kids: [child],
    } = await story(s);
    await link(child!.identifier, 10);
    expect(await deliveries(parent.id)).toEqual(['#10 inherited']);

    expect(await unlink(s, child!, 10)).toMatchObject({ removed: true });

    expect(await deliveries(child!.id)).toEqual([]);
    expect(await deliveries(parent.id)).toEqual([]);
  });

  it('keeps a delivery the story was linked to explicitly', async () => {
    const s = await makeScenario('11839-explicit@example.com');
    const {
      parent,
      kids: [child],
    } = await story(s);
    await link(child!.identifier, 11);
    await link(parent.identifier, 11);
    expect(await deliveries(parent.id)).toEqual(['#11']);

    await unlink(s, child!, 11);

    expect(await deliveries(parent.id)).toEqual(['#11']);
  });

  it('keeps it while another child still delivers the same pull request', async () => {
    const s = await makeScenario('11839-sibling@example.com');
    const {
      parent,
      kids: [a, b],
    } = await story(s, 'The story', 2);
    await link(a!.identifier, 12);
    await link(b!.identifier, 12);

    await unlink(s, a!, 12);
    expect(await deliveries(parent.id)).toEqual(['#12 inherited']);

    await unlink(s, b!, 12);
    expect(await deliveries(parent.id)).toEqual([]);
  });

  it('retracts every level it was inherited on, below the epic', async () => {
    const s = await makeScenario('11839-tree@example.com');
    const epic = await create(s, 'epic', 'The epic');
    const top = await create(s, 'story', 'The story', epic.id);
    const task = await create(s, 'task', 'The task', top.id);
    const sub = await create(s, 'subtask', 'The subtask', task.id);
    await link(sub.identifier, 13);
    expect([await deliveries(task.id), await deliveries(top.id)]).toEqual([
      ['#13 inherited'],
      ['#13 inherited'],
    ]);

    await unlink(s, sub, 13);

    for (const id of [sub.id, task.id, top.id, epic.id]) expect(await deliveries(id)).toEqual([]);
  });

  it("retracts through the picker's door too (`unlinkPullRequest`)", async () => {
    const s = await makeScenario('11839-picker@example.com');
    const {
      parent,
      kids: [child],
    } = await story(s);
    await link(child!.identifier, 14);

    const result = await githubPullRequestService.unlinkPullRequest(
      child!.id,
      await prId(14),
      s.ctx,
    );

    expect(result).toEqual({ removed: true });
    expect(await deliveries(parent.id)).toEqual([]);
  });

  it("leaves the story's inherited row standing — and says so — while the child still delivers it", async () => {
    const s = await makeScenario('11839-unlink-parent@example.com');
    const {
      parent,
      kids: [child],
    } = await story(s);
    await link(child!.identifier, 15);

    // The story's merge still closes the child, so the rule writes the row straight back.
    expect(await unlink(s, parent, 15)).toMatchObject({ removed: false });
    expect(
      await githubPullRequestService.unlinkPullRequest(parent.id, await prId(15), s.ctx),
    ).toEqual({ removed: false });
    expect(await deliveries(parent.id)).toEqual(['#15 inherited']);
  });
});

describe('moving a child to another parent (AC 2)', () => {
  it('reproduction: the inherited delivery moves from the old story to the new one', async () => {
    const s = await makeScenario('11839-move@example.com');
    const {
      parent: from,
      kids: [child],
    } = await story(s, 'From');
    const { parent: to } = await story(s, 'To', 0);
    await link(child!.identifier, 20);

    await workItemsService.moveWorkItem(child!.id, { newParentId: to.id }, s.ctx);

    expect(await deliveries(from.id)).toEqual([]);
    expect(await deliveries(to.id)).toEqual(['#20 inherited']);
    expect(await deliveries(child!.id)).toEqual(['#20']);
  });

  it('follows a re-parent through the edit door (`updateWorkItem`), and leaves an explicit link behind', async () => {
    const s = await makeScenario('11839-patch@example.com');
    const {
      parent: from,
      kids: [child],
    } = await story(s, 'From');
    const { parent: to } = await story(s, 'To', 0);
    await link(child!.identifier, 21);
    await link(child!.identifier, 22);
    await link(from.identifier, 22);

    await workItemsService.updateWorkItem(child!.id, { parentId: to.id }, s.ctx);

    expect(await deliveries(from.id)).toEqual(['#22']);
    expect(await deliveries(to.id)).toEqual(['#21 inherited', '#22 inherited']);
  });

  it('moves a whole subtree: a task carries its subtask’s pull request to the new story', async () => {
    const s = await makeScenario('11839-subtree@example.com');
    const from = await create(s, 'story', 'From');
    const to = await create(s, 'story', 'To');
    const task = await create(s, 'task', 'The task', from.id);
    const sub = await create(s, 'subtask', 'The subtask', task.id);
    await link(sub.identifier, 23);

    await workItemsService.moveWorkItem(task.id, { newParentId: to.id }, s.ctx);

    expect(await deliveries(task.id)).toEqual(['#23 inherited']);
    expect(await deliveries(from.id)).toEqual([]);
    expect(await deliveries(to.id)).toEqual(['#23 inherited']);
  });

  it('retracts it when the child moves to the top level, or is filed into a folder', async () => {
    const s = await makeScenario('11839-unparent@example.com');
    // Tasks, not subtasks: a subtask cannot stand at the top level.
    const parent = await create(s, 'story', 'The story');
    const a = await create(s, 'task', 'Task a', parent.id);
    const b = await create(s, 'task', 'Task b', parent.id);
    await link(a.identifier, 24);
    await link(b.identifier, 25);
    const folder = await foldersService.createFolder(
      { projectId: s.project.id, parentFolderId: null, name: 'Parked' },
      s.ctx,
    );

    await workItemsService.moveWorkItem(a.id, { newParentId: null }, s.ctx);
    expect(await deliveries(parent.id)).toEqual(['#25 inherited']);

    await workItemsService.fileWorkItem(b.id, { folderId: folder.id }, s.ctx);
    expect(await deliveries(parent.id)).toEqual([]);
  });

  it('follows a re-parent an approved plan makes', async () => {
    const s = await makeScenario('11839-plan@example.com');
    const {
      parent: from,
      kids: [child],
    } = await story(s, 'From');
    const { parent: to } = await story(s, 'To', 0);
    await link(child!.identifier, 26);

    const plan = await plansService.createPlan(s.project.id, { title: 'Move it' }, s.ctx);
    await plansService.addProposals(
      plan.id,
      [{ op: 'modify', workItemId: child!.id, patch: { parentRef: to.id } }],
      s.ctx,
    );
    await plansService.markPlanned(plan.id, s.ctx);
    await plansService.approvePlan(plan.id, s.ctx);

    expect(await deliveries(from.id)).toEqual([]);
    expect(await deliveries(to.id)).toEqual(['#26 inherited']);
  });

  it('writes nothing with the switch off', async () => {
    const s = await makeScenario('11839-move-off@example.com', { cascade: false });
    const {
      parent: from,
      kids: [child],
    } = await story(s, 'From');
    const { parent: to } = await story(s, 'To', 0);
    await link(child!.identifier, 27);

    await workItemsService.moveWorkItem(child!.id, { newParentId: to.id }, s.ctx);

    expect([await deliveries(from.id), await deliveries(to.id)]).toEqual([[], []]);
  });
});

// AMENDED BY Bug MOTIR-12091: an inherited row is NOBODY'S question. The story is asked over
// its own #30 alone and the child over its own #31, so moving the inherited copy of #31
// changes neither question — each removal below leaves both exactly where they are, and
// only a change to a card's OWN rows (unlinking the child) re-draws its question.
describe('each removal leaves the questions alone (AC 3, amended by MOTIR-12091)', () => {
  /** A story with its own green pull request #30 and a child's green #31, each asked its own. */
  async function askedOverOwn(email: string, childKind: 'subtask' | 'task' = 'subtask') {
    const s = await makeScenario(email);
    const parent = await create(s, 'story', 'The story');
    const child = await create(s, childKind, 'The child', parent.id);
    for (const item of [parent, child]) {
      await workItemsService.updateStatus(item.id, 'in_progress', s.ctx);
    }
    const storyRef = `story/${parent.identifier}`;
    const childRef = `subtask/${child.identifier}`;
    await link(parent.identifier, 30, storyRef);
    await link(child.identifier, 31, childRef);
    await pullRequestEvent(30, storyRef);
    await pullRequestEvent(31, childRef);
    await workItemsService.updateStatus(child.id, 'implemented', s.ctx);
    await workItemsService.updateStatus(parent.id, 'implemented', s.ctx);
    await ci('sha-story', 30);
    await ci('sha-child', 31);
    expect(await deliveries(parent.id)).toEqual(['#30', '#31 inherited']);
    const [before] = await awaitingOf(parent.id);
    expect(before!.subjectVersion).toBe('moooon/acme#30@sha-story');
    const [childBefore] = await awaitingOf(child.id);
    expect(childBefore!.subjectVersion).toBe('moooon/acme#31@sha-child');
    return { s, parent, child, before: before!, childBefore: childBefore! };
  }

  /** The story's one awaiting question is still the one asked before the change. */
  async function storyStillAsked(parentId: string, before: { id: string }) {
    expect((await mergeGatesOf(parentId)).map((g) => [g.id, g.state])).toEqual([
      [before.id, 'awaiting'],
    ]);
  }

  it('on an unlink: the story is still asked over #30, and the child, which delivers nothing now, is asked nothing', async () => {
    const { s, parent, child, before, childBefore } = await askedOverOwn(
      '11839-gate-unlink@example.com',
    );

    await unlink(s, child, 31);

    expect(await deliveries(parent.id)).toEqual(['#30']);
    await storyStillAsked(parent.id, before);
    expect((await mergeGatesOf(child.id)).find((g) => g.id === childBefore.id)).toMatchObject({
      state: 'superseded',
      supersededCause: 'set_changed',
    });
    expect(await awaitingOf(child.id)).toEqual([]);
  });

  it('on a move: the old story is still asked over #30, the new story inherits #31, and the child is still asked about it', async () => {
    const { s, parent, child, before, childBefore } = await askedOverOwn(
      '11839-gate-move@example.com',
    );
    const to = await create(s, 'story', 'To');

    await workItemsService.moveWorkItem(child.id, { newParentId: to.id }, s.ctx);

    await storyStillAsked(parent.id, before);
    expect(await deliveries(to.id)).toEqual(['#31 inherited']);
    expect(await mergeGatesOf(to.id)).toEqual([]);
    expect(await awaitingOf(child.id)).toEqual([childBefore]);
  });

  for (const [how, moveOut] of [
    [
      'moved to the top level',
      (s: Scenario, id: string) => workItemsService.moveWorkItem(id, { newParentId: null }, s.ctx),
    ],
    [
      'filed into a folder',
      async (s: Scenario, id: string) => {
        const folder = await foldersService.createFolder(
          { projectId: s.project.id, parentFolderId: null, name: 'Parked' },
          s.ctx,
        );
        return workItemsService.fileWorkItem(id, { folderId: folder.id }, s.ctx);
      },
    ],
  ] as const) {
    it(`on a child ${how}: the story is still asked over #30, and the child about its own #31`, async () => {
      const { s, parent, child, before, childBefore } = await askedOverOwn(
        `11839-gate-out-${how.length}@example.com`,
        'task',
      );

      await moveOut(s, child.id);

      expect(await deliveries(parent.id)).toEqual(['#30']);
      await storyStillAsked(parent.id, before);
      expect(await awaitingOf(child.id)).toEqual([childBefore]);
    });
  }

  it('on a delete: the story is still asked over #30', async () => {
    const { s, parent, child, before } = await askedOverOwn('11901-gate-delete@example.com');

    await workItemsService.deleteWorkItem(child.id, s.ctx);

    expect(await deliveries(parent.id)).toEqual(['#30']);
    await storyStillAsked(parent.id, before);
  });

  it('on an archive: the story is still asked over #30, and the archived child is asked nothing (Bug MOTIR-11917)', async () => {
    const { s, parent, child, before } = await askedOverOwn('11917-gate-archive@example.com');

    await workItemsService.archiveWorkItem(child.id, s.ctx);

    expect(await deliveries(parent.id)).toEqual(['#30']);
    await storyStillAsked(parent.id, before);
    expect(await awaitingOf(child.id)).toEqual([]);
  });

  it('on an unarchive: the story inherits #31 again and is still asked over #30, and the child is asked about #31 again', async () => {
    const { s, parent, child, before } = await askedOverOwn('11917-gate-unarchive@example.com');
    await workItemsService.archiveWorkItem(child.id, s.ctx);

    await workItemsService.unarchiveWorkItem(child.id, s.ctx);

    expect(await deliveries(parent.id)).toEqual(['#30', '#31 inherited']);
    await storyStillAsked(parent.id, before);
    expect((await awaitingOf(child.id)).map((g) => g.subjectVersion)).toEqual([
      'moooon/acme#31@sha-child',
    ]);
  });

  it("unlinking the story's inherited row while the child delivers it leaves the question alone", async () => {
    const { s, parent, before } = await askedOverOwn('11839-gate-noop@example.com');

    expect(await unlink(s, parent, 31)).toMatchObject({ removed: false });

    await storyStillAsked(parent.id, before);
  });

  it('on the switch turned off: the story is still asked over #30, and the child about its own #31', async () => {
    const { s, parent, child, before, childBefore } = await askedOverOwn(
      '11839-gate-switch@example.com',
    );

    await projectStatusAutomationService.updateStatusAutomation(
      'ACME',
      { autoCompleteChildrenOnParentDone: false },
      s.ctx,
    );

    expect(await deliveries(parent.id)).toEqual(['#30']);
    await storyStillAsked(parent.id, before);
    expect(await awaitingOf(child.id)).toEqual([childBefore]);
  });
});

describe('a parent that delivers the pull request EXPLICITLY (Bug MOTIR-11902)', () => {
  // A card's own gate set leaves out every pull request an ancestor also delivers, so a
  // re-parent re-draws it even when the reconcile moves no row: the story is linked to the
  // shared pull request in its own right, or the switch is off and nothing is inherited.

  /** A task in review whose pull request #31 is green, and the stories around it. */
  async function greenTask(
    email: string,
    opts: { cascade: boolean; under?: 'story'; storyLinked?: boolean } = { cascade: true },
  ) {
    const s = await makeScenario(email, { cascade: opts.cascade });
    const story = await create(s, 'story', 'The story');
    const task = await create(s, 'task', 'The task', opts.under ? story.id : undefined);
    for (const item of [story, task]) {
      await workItemsService.updateStatus(item.id, 'in_progress', s.ctx);
    }
    const ref = `story/${story.identifier}`;
    // The story delivers #31 in its own right: its children ride its branch.
    if (opts.storyLinked ?? true) await link(story.identifier, 31, ref);
    await link(task.identifier, 31, ref);
    await pullRequestEvent(31, ref);
    await workItemsService.updateStatus(task.id, 'implemented', s.ctx);
    await ci('sha-31', 31);
    return { s, story, task };
  }

  for (const cascade of [true, false]) {
    const switchLabel = cascade ? 'on' : 'off';

    it(`reproduction (switch ${switchLabel}): moved out from under the story, the child is asked about #31 (AC 1)`, async () => {
      const { s, task } = await greenTask(`11902-out-${switchLabel}@example.com`, {
        cascade,
        under: 'story',
      });
      // Under the story the pull request is the story's to merge: the child is asked nothing.
      expect(await mergeGatesOf(task.id)).toEqual([]);

      await workItemsService.moveWorkItem(task.id, { newParentId: null }, s.ctx);

      expect((await awaitingOf(task.id)).map((g) => g.subjectVersion)).toEqual([
        'moooon/acme#31@sha-31',
      ]);
    });

    it(`reproduction (switch ${switchLabel}): moved under the story, the child's awaiting question is withdrawn as \`set_changed\` (AC 2)`, async () => {
      const { s, story, task } = await greenTask(`11902-in-${switchLabel}@example.com`, {
        cascade,
      });
      const [before] = await awaitingOf(task.id);
      expect(before!.subjectVersion).toBe('moooon/acme#31@sha-31');

      await workItemsService.moveWorkItem(task.id, { newParentId: story.id }, s.ctx);

      expect(await mergeGatesOf(task.id)).toEqual([
        expect.objectContaining({
          id: before!.id,
          state: 'superseded',
          supersededCause: 'set_changed',
        }),
      ]);
    });
  }

  it("follows the edit door's re-parent too (`updateWorkItem`)", async () => {
    const { s, story, task } = await greenTask('11902-patch@example.com');
    const [before] = await awaitingOf(task.id);

    await workItemsService.updateWorkItem(task.id, { parentId: story.id }, s.ctx);

    expect(await mergeGatesOf(task.id)).toEqual([
      expect.objectContaining({ id: before!.id, supersededCause: 'set_changed' }),
    ]);
  });

  it('leaves a question alone when the move did not change the set it asks about', async () => {
    // The switch off and neither story delivering #31: the child's set is #31 before and after.
    const { s, task } = await greenTask('11902-same@example.com', {
      cascade: false,
      storyLinked: false,
    });
    const to = await create(s, 'story', 'To');
    const [before] = await awaitingOf(task.id);
    expect(before).toBeDefined();

    await workItemsService.moveWorkItem(task.id, { newParentId: to.id }, s.ctx);

    expect(await mergeGatesOf(task.id)).toEqual([
      expect.objectContaining({ id: before!.id, state: 'awaiting' }),
    ]);
  });
});

describe('unlinking a story whose child also delivers the pull request (Bug MOTIR-12372)', () => {
  // The story is linked to its run's pull request in its own right, and so is a child. Unlinking
  // the STORY removes its explicit row; the reconcile writes it straight back as an INHERITED one,
  // because the child's link still asks the story's merge to close it. The explicit link is gone
  // all the same, so the door answers that it removed it, and the child — whose own set the
  // story's explicit row had taken (MOTIR-11624) — owns the pull request now and is asked about
  // it in the same request.

  /** A story and its child both linked to #40, green, the child In Review. */
  async function sharedGreenPr(
    email: string,
    opts: { storyInReview?: boolean; cascade?: boolean } = {},
  ) {
    const s = await makeScenario(email, { cascade: opts.cascade ?? true });
    const parent = await create(s, 'story', 'The story');
    const child = await create(s, 'subtask', 'The child', parent.id);
    for (const item of [parent, child]) {
      await workItemsService.updateStatus(item.id, 'in_progress', s.ctx);
    }
    const ref = `parent/${parent.identifier}`;
    await link(parent.identifier, 40, ref);
    await link(child.identifier, 40, ref);
    await pullRequestEvent(40, ref);
    await workItemsService.updateStatus(child.id, 'implemented', s.ctx);
    if (opts.storyInReview) await workItemsService.updateStatus(parent.id, 'implemented', s.ctx);
    await ci('sha-40', 40);
    expect(await deliveries(parent.id)).toEqual(['#40']);
    expect(await deliveries(child.id)).toEqual(['#40']);
    // While the story delivers #40 in its own right, the pull request is the story's to merge.
    expect(await awaitingOf(child.id)).toEqual([]);
    return { s, parent, child };
  }

  const statusOf = async (id: string) =>
    (await adminDb.workItem.findUniqueOrThrow({ where: { id } })).status;

  it('reproduction: the agent door answers `removed: true`, keeps the story’s row as inherited, and asks the child at once', async () => {
    const { s, parent, child } = await sharedGreenPr('12372-repro@example.com');
    expect(await statusOf(child.id)).toBe('in_review');

    expect(await unlink(s, parent, 40)).toMatchObject({ removed: true });

    expect(await deliveries(parent.id)).toEqual(['#40 inherited']);
    expect((await awaitingOf(child.id)).map((g) => g.subjectVersion)).toEqual([
      'moooon/acme#40@sha-40',
    ]);
    // An inherited row is nobody's question (MOTIR-12091): the story is asked nothing.
    expect(await awaitingOf(parent.id)).toEqual([]);
  });

  it('with the switch off, the story’s row is simply gone and the child is asked at once', async () => {
    // The reconcile writes no inherited rows with "Complete children when a parent is done"
    // off, so it names nobody: the child's own set still went {} → {#40} and is settled.
    const { s, parent, child } = await sharedGreenPr('12372-switch-off@example.com', {
      cascade: false,
    });

    expect(await unlink(s, parent, 40)).toMatchObject({ removed: true });

    expect(await deliveries(parent.id)).toEqual([]);
    expect((await awaitingOf(child.id)).map((g) => g.subjectVersion)).toEqual([
      'moooon/acme#40@sha-40',
    ]);
    expect(await awaitingOf(parent.id)).toEqual([]);
  });

  it("the picker's door (`unlinkPullRequest`) answers and settles the same way", async () => {
    const { s, parent, child } = await sharedGreenPr('12372-picker@example.com');

    expect(
      await githubPullRequestService.unlinkPullRequest(parent.id, await prId(40), s.ctx),
    ).toEqual({ removed: true });

    expect(await deliveries(parent.id)).toEqual(['#40 inherited']);
    expect((await awaitingOf(child.id)).map((g) => g.subjectVersion)).toEqual([
      'moooon/acme#40@sha-40',
    ]);
  });

  it("withdraws the story's own question as `set_changed` and hands the merge to the child", async () => {
    const { s, parent, child } = await sharedGreenPr('12372-story-asked@example.com', {
      storyInReview: true,
    });
    const [before] = await awaitingOf(parent.id);
    expect(before!.subjectVersion).toBe('moooon/acme#40@sha-40');

    expect(await unlink(s, parent, 40)).toMatchObject({ removed: true });

    expect((await mergeGatesOf(parent.id)).find((g) => g.id === before!.id)).toMatchObject({
      state: 'superseded',
      supersededCause: 'set_changed',
    });
    expect(await awaitingOf(parent.id)).toEqual([]);
    expect((await awaitingOf(child.id)).map((g) => g.subjectVersion)).toEqual([
      'moooon/acme#40@sha-40',
    ]);
  });

  it('a second unlink of the story finds only the inherited row and answers `removed: false`', async () => {
    const { s, parent } = await sharedGreenPr('12372-again@example.com');
    await unlink(s, parent, 40);

    expect(await unlink(s, parent, 40)).toMatchObject({ removed: false });
    expect(await deliveries(parent.id)).toEqual(['#40 inherited']);
  });

  it("the picker's door answers `removed: false` for a pair that was never linked", async () => {
    const { s, child } = await sharedGreenPr('12372-picker-none@example.com');
    const other = await create(s, 'task', 'Never linked');

    expect(
      await githubPullRequestService.unlinkPullRequest(other.id, await prId(40), s.ctx),
    ).toEqual({ removed: false });
    expect(await deliveries(child.id)).toEqual(['#40']);
  });

  it('a stale inherited row nothing justifies any more is removed, and says so', async () => {
    // No descendant delivers #42, so the reconcile does not write the row back: the card
    // really stopped delivering it.
    const { s } = await sharedGreenPr('12372-stale@example.com');
    const lone = await create(s, 'story', 'Lone');
    await link(lone.identifier, 42, 'branch/42');
    await adminDb.workItemDelivery.updateMany({
      where: { workItemId: lone.id },
      data: { inherited: true },
    });

    expect(await unlink(s, lone, 42)).toMatchObject({ removed: true });
    expect(await deliveries(lone.id)).toEqual([]);
  });

  it('a card already In Review that is linked to a green pull request is asked about it in the same request', async () => {
    const s = await makeScenario('12372-link-in-review@example.com');
    const first = await create(s, 'task', 'First');
    const second = await create(s, 'task', 'Second');
    for (const item of [first, second]) {
      await workItemsService.updateStatus(item.id, 'in_progress', s.ctx);
    }
    await link(first.identifier, 41, 'branch/41');
    await pullRequestEvent(41, 'branch/41');
    await workItemsService.updateStatus(first.id, 'implemented', s.ctx);
    await ci('sha-41', 41);
    await workItemsService.updateStatus(second.id, 'in_review', s.ctx);
    expect(await awaitingOf(second.id)).toEqual([]);

    await link(second.identifier, 41, 'branch/41');

    expect((await awaitingOf(second.id)).map((g) => g.subjectVersion)).toEqual([
      'moooon/acme#41@sha-41',
    ]);
  });
});

describe('deleting a child (Bug MOTIR-11901)', () => {
  it('reproduction: the story stops delivering the pull request its deleted child delivered', async () => {
    const s = await makeScenario('11901-delete@example.com');
    const {
      parent,
      kids: [child],
    } = await story(s);
    await link(child!.identifier, 60);
    expect(await deliveries(parent.id)).toEqual(['#60 inherited']);

    await workItemsService.deleteWorkItem(child!.id, s.ctx);

    expect(await deliveries(parent.id)).toEqual([]);
    expect(await adminDb.workItemDelivery.count()).toBe(0);
  });

  it('keeps a delivery the story was linked to explicitly', async () => {
    const s = await makeScenario('11901-explicit@example.com');
    const {
      parent,
      kids: [child],
    } = await story(s);
    await link(child!.identifier, 61);
    await link(parent.identifier, 61);

    await workItemsService.deleteWorkItem(child!.id, s.ctx);

    expect(await deliveries(parent.id)).toEqual(['#61']);
  });

  it('keeps it while another child still delivers the same pull request', async () => {
    const s = await makeScenario('11901-sibling@example.com');
    const {
      parent,
      kids: [a, b],
    } = await story(s, 'The story', 2);
    await link(a!.identifier, 62);
    await link(b!.identifier, 62);

    await workItemsService.deleteWorkItem(a!.id, s.ctx);
    expect(await deliveries(parent.id)).toEqual(['#62 inherited']);

    await workItemsService.deleteWorkItem(b!.id, s.ctx);
    expect(await deliveries(parent.id)).toEqual([]);
  });

  it('deleting a task retracts what its story inherited from the subtask under it, and leaves the rest', async () => {
    const s = await makeScenario('11901-subtree@example.com');
    const epic = await create(s, 'epic', 'The epic');
    const top = await create(s, 'story', 'The story', epic.id);
    const gone = await create(s, 'task', 'The deleted task', top.id);
    const sub = await create(s, 'subtask', 'Its subtask', gone.id);
    const kept = await create(s, 'task', 'The kept task', top.id);
    await link(sub.identifier, 63);
    await link(kept.identifier, 64);
    expect(await deliveries(top.id)).toEqual(['#63 inherited', '#64 inherited']);

    await workItemsService.deleteWorkItem(gone.id, s.ctx);

    expect(await deliveries(top.id)).toEqual(['#64 inherited']);
    expect(await deliveries(epic.id)).toEqual([]);
  });

  it('a deleted top-level card, or one that delivered nothing, leaves every other row alone', async () => {
    const s = await makeScenario('11901-noop@example.com');
    const {
      parent,
      kids: [child, quiet],
    } = await story(s, 'The story', 2);
    const lone = await create(s, 'task', 'A lone task');
    await link(child!.identifier, 65);
    await link(lone.identifier, 66);

    await workItemsService.deleteWorkItem(quiet!.id, s.ctx);
    await workItemsService.deleteWorkItem(lone.id, s.ctx);

    expect([await deliveries(child!.id), await deliveries(parent.id)]).toEqual([
      ['#65'],
      ['#65 inherited'],
    ]);
  });
});

describe('archiving a child (Bug MOTIR-11917)', () => {
  // The downward cascade never reaches an archived child (`findChildren` filters
  // `archivedAt`), so completing the story would leave it open: the story inherits nothing
  // from it while it is archived, and inherits it again on the restore.
  it('reproduction: the story stops delivering the pull request its archived child delivers, and delivers it again on the restore', async () => {
    const s = await makeScenario('11917-archive@example.com');
    const {
      parent,
      kids: [child],
    } = await story(s);
    await link(child!.identifier, 70);
    expect(await deliveries(parent.id)).toEqual(['#70 inherited']);

    await workItemsService.archiveWorkItem(child!.id, s.ctx);

    expect(await deliveries(child!.id)).toEqual(['#70']);
    expect(await deliveries(parent.id)).toEqual([]);

    await workItemsService.unarchiveWorkItem(child!.id, s.ctx);

    expect(await deliveries(child!.id)).toEqual(['#70']);
    expect(await deliveries(parent.id)).toEqual(['#70 inherited']);
  });

  it('keeps a delivery the story was linked to explicitly', async () => {
    const s = await makeScenario('11917-explicit@example.com');
    const {
      parent,
      kids: [child],
    } = await story(s);
    await link(child!.identifier, 71);
    await link(parent.identifier, 71);

    await workItemsService.archiveWorkItem(child!.id, s.ctx);

    expect(await deliveries(parent.id)).toEqual(['#71']);
  });

  it('keeps it while a live child still delivers the same pull request', async () => {
    const s = await makeScenario('11917-sibling@example.com');
    const {
      parent,
      kids: [a, b],
    } = await story(s, 'The story', 2);
    await link(a!.identifier, 72);
    await link(b!.identifier, 72);

    await workItemsService.archiveWorkItem(a!.id, s.ctx);
    expect(await deliveries(parent.id)).toEqual(['#72 inherited']);

    await workItemsService.archiveWorkItem(b!.id, s.ctx);
    expect(await deliveries(parent.id)).toEqual([]);
  });

  it('archiving a task retracts what it and its story inherited from the subtask under it, and the restore writes both back', async () => {
    const s = await makeScenario('11917-subtree@example.com');
    const epic = await create(s, 'epic', 'The epic');
    const top = await create(s, 'story', 'The story', epic.id);
    const parked = await create(s, 'task', 'The archived task', top.id);
    const sub = await create(s, 'subtask', 'Its subtask', parked.id);
    const kept = await create(s, 'task', 'The kept task', top.id);
    await link(sub.identifier, 73);
    await link(kept.identifier, 74);
    expect(await deliveries(top.id)).toEqual(['#73 inherited', '#74 inherited']);

    await workItemsService.archiveWorkItem(parked.id, s.ctx);

    expect(await deliveries(sub.id)).toEqual(['#73']);
    expect(await deliveries(parked.id)).toEqual([]);
    expect(await deliveries(top.id)).toEqual(['#74 inherited']);

    await workItemsService.unarchiveWorkItem(parked.id, s.ctx);

    expect(await deliveries(parked.id)).toEqual(['#73 inherited']);
    expect(await deliveries(top.id)).toEqual(['#73 inherited', '#74 inherited']);
    expect(await deliveries(epic.id)).toEqual([]);
  });

  it('a link made while the child is archived writes no inherited row', async () => {
    const s = await makeScenario('11917-link-archived@example.com');
    const {
      parent,
      kids: [child],
    } = await story(s);
    await workItemsService.archiveWorkItem(child!.id, s.ctx);

    await link(child!.identifier, 75);

    expect(await deliveries(child!.id)).toEqual(['#75']);
    expect(await deliveries(parent.id)).toEqual([]);
  });

  it('archiving a card that delivers nothing, or a top-level one, leaves every other row alone', async () => {
    const s = await makeScenario('11917-noop@example.com');
    const {
      parent,
      kids: [child, quiet],
    } = await story(s, 'The story', 2);
    const lone = await create(s, 'task', 'A lone task');
    await link(child!.identifier, 76);
    await link(lone.identifier, 77);

    await workItemsService.archiveWorkItem(quiet!.id, s.ctx);
    await workItemsService.archiveWorkItem(lone.id, s.ctx);

    expect([
      await deliveries(child!.id),
      await deliveries(parent.id),
      await deliveries(lone.id),
    ]).toEqual([['#76'], ['#76 inherited'], ['#77']]);
  });
});

describe('the switch itself', () => {
  it('turned on, writes the inherited rows for open pull requests and leaves merged ones as history', async () => {
    const s = await makeScenario('11839-switch-on@example.com', { cascade: false });
    const {
      parent,
      kids: [a, b],
    } = await story(s, 'The story', 2);
    await link(a!.identifier, 40, 'a');
    await link(b!.identifier, 41, 'b');
    await pullRequestEvent(40, 'a');
    await pullRequestEvent(41, 'b', true);
    expect(await deliveries(parent.id)).toEqual([]);

    await projectStatusAutomationService.updateStatusAutomation(
      'ACME',
      { autoCompleteChildrenOnParentDone: true },
      s.ctx,
    );

    expect(await deliveries(parent.id)).toEqual(['#40 inherited']);
  });

  it('a save that does not flip it reconciles nothing', async () => {
    const s = await makeScenario('11839-switch-same@example.com');
    const {
      parent,
      kids: [child],
    } = await story(s);
    await link(child!.identifier, 42);
    // A stale row the rule would remove — left alone, because the switch did not move.
    await adminDb.workItemDelivery.deleteMany({ where: { workItemId: child!.id } });

    await projectStatusAutomationService.updateStatusAutomation(
      'ACME',
      { autoCompleteChildrenOnParentDone: true, autoRollupParentStatus: false },
      s.ctx,
    );

    expect(await deliveries(parent.id)).toEqual(['#42 inherited']);
  });
});

describe('the reconcile', () => {
  it('is idempotent, and answers nothing for a pull request nobody delivers', async () => {
    const s = await makeScenario('11839-idem@example.com');
    const {
      kids: [child],
    } = await story(s);
    await link(child!.identifier, 50);
    await pullRequestEvent(51, 'nobody');

    const ids = [await prId(50), await prId(51)];
    const again = await withWorkspaceContext(s.ctx, async (tx) => [
      await reconcileInheritedDeliveries([ids[0]!], tx),
      await reconcileInheritedDeliveries([ids[1]!], tx),
      await reconcileInheritedDeliveries([], tx),
    ]);

    expect(again).toEqual([[], [], []]);
    expect(
      await withWorkspaceContext(s.ctx, (tx) =>
        workItemDeliveryRepository.listPullRequestIdsByWorkItems([], tx),
      ),
    ).toEqual([]);
  });

  it("a re-link through the picker's door changes nothing", async () => {
    const s = await makeScenario('11839-relink@example.com');
    const {
      parent,
      kids: [child],
    } = await story(s);
    await link(child!.identifier, 52);

    await githubPullRequestService.linkPullRequest(child!.id, await prId(52), s.ctx);

    expect([await deliveries(child!.id), await deliveries(parent.id)]).toEqual([
      ['#52'],
      ['#52 inherited'],
    ]);
  });
});
