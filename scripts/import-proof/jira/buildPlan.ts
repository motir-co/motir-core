// The Jira load, decided without a network (MOTIR-9331): a pure function from
// the fixture project and the translation table to the ordered operations that
// build it, plus the facts Jira cannot hold. `load.ts` walks the result.
//
// The table's Jira column is prose, so the names it gives are kept once, in
// `JIRA_NAMES`, keyed by the concept whose cell states them. `buildPlan` refuses
// to run on a name its cell does not contain: correct the table and the map
// together, and never let the loader carry a mapping the table does not.
import {
  CONCEPTS,
  type FixtureAttachment,
  type FixtureConcept,
  type FixtureItem,
  type FixtureIteration,
  type FixtureLink,
  type FixtureProject,
  type TranslationTable,
} from '../../../tests/fixtures/importSample/types';
import type { UnholdableFact } from './idMap';

/** Every Jira name the loader uses, under the concept whose Jira cell gives it. */
export const JIRA_NAMES = {
  epic: { issueType: 'Epic' },
  story: { issueType: 'Story' },
  task: { issueType: 'Task' },
  bug: { issueType: 'Bug' },
  subtask: { issueType: 'Sub-task' },
  link_blocks: { linkType: 'Blocks' },
  link_relates_to: { linkType: 'Relates' },
  link_duplicates: { linkType: 'Duplicate' },
  priority: { highest: 'Highest', high: 'High', medium: 'Medium', low: 'Low', lowest: 'Lowest' },
  iteration: { container: 'Sprint', closed: 'closed', active: 'active', future: 'future' },
} as const satisfies Partial<Record<FixtureConcept, Record<string, string>>>;

export type JiraOperation =
  | {
      type: 'createIssue';
      fixtureId: string;
      issueType: string;
      summary: string;
      descriptionMd: string;
      /** Null when the fixture sets none; `clearPriority` then removes Jira's default. */
      priority: string | null;
      assigneeId: string | null;
      reporterId: string | null;
      labels: string[];
      /** Null too when Jira cannot hold the fixture's parent; that is `unholdable`. */
      parentId: string | null;
    }
  | { type: 'clearPriority'; fixtureId: string }
  | { type: 'transition'; fixtureId: string; statusName: string; setsResolution: boolean }
  | { type: 'attach'; fixtureId: string; attachment: FixtureAttachment }
  | { type: 'comment'; fixtureId: string; authorId: string; bodyMd: string }
  /** `fromId` is the side that blocks, duplicates or relates to `toId`. */
  | { type: 'link'; linkType: string; fromId: string; toId: string }
  | {
      type: 'createSprint';
      iterationId: string;
      name: string;
      startDate: string;
      endDate: string;
    }
  | {
      type: 'addToSprint';
      iterationId: string;
      /** The issues moved into the sprint. */
      itemIds: string[];
      /** Sub-tasks that arrive with their parent: Jira has no call for them. */
      carriedSubtaskIds: string[];
    }
  | { type: 'setSprintState'; iterationId: string; state: string };

export interface JiraPlan {
  operations: JiraOperation[];
  unholdable: UnholdableFact[];
}

type CellOf = (concept: FixtureConcept) => string;

/** A cell lookup over a table already checked for every concept and every name. */
function readCells(table: TranslationTable): CellOf {
  const cells = new Map(table.concepts.map((row) => [row.concept, row.jira]));
  const cellOf: CellOf = (concept) => {
    const cell = cells.get(concept)?.trim();
    if (!cell) throw new Error(`translation table: concept '${concept}' has no Jira cell`);
    return cell;
  };
  CONCEPTS.forEach(cellOf);
  for (const [concept, names] of Object.entries(JIRA_NAMES)) {
    for (const name of Object.values(names)) {
      if (!new RegExp(`\\b${name}\\b`).test(cellOf(concept as FixtureConcept))) {
        throw new Error(`translation table: the Jira cell of '${concept}' does not name '${name}'`);
      }
    }
  }
  return cellOf;
}

const depthRank = (item: FixtureItem): number =>
  item.kind === 'epic' ? 0 : item.kind === 'subtask' ? 2 : 1;

/** The items whose fixture parent Jira can hold: a sub-task's parent, or an epic
 *  above a standard issue. Jira refuses one standard issue under another. */
function itemsWithJiraParent(project: FixtureProject): Set<string> {
  const epics = new Set(project.items.filter(({ kind }) => kind === 'epic').map(({ id }) => id));
  const held = project.items.filter(
    ({ kind, parentId }) => parentId !== null && (kind === 'subtask' || epics.has(parentId)),
  );
  return new Set(held.map(({ id }) => id));
}

function createIssue(item: FixtureItem, hasJiraParent: boolean): JiraOperation {
  return {
    type: 'createIssue',
    fixtureId: item.id,
    issueType: JIRA_NAMES[item.kind].issueType,
    summary: item.title,
    descriptionMd: item.descriptionMd,
    priority: item.priority === null ? null : JIRA_NAMES.priority[item.priority],
    assigneeId: item.assigneeId,
    reporterId: item.reporterId,
    labels: item.labels,
    parentId: hasJiraParent ? item.parentId : null,
  };
}

function transition(item: FixtureItem): JiraOperation {
  const setsResolution = item.statusCategory === 'done' || item.statusCategory === 'cancelled';
  return { type: 'transition', fixtureId: item.id, statusName: item.statusName, setsResolution };
}

function commentOperations(items: FixtureItem[]): JiraOperation[] {
  return items
    .flatMap((item) => item.comments.map((comment) => ({ fixtureId: item.id, ...comment })))
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
    .map(({ fixtureId, authorId, body }) => ({
      type: 'comment',
      fixtureId,
      authorId,
      bodyMd: body,
    }));
}

function link(item: FixtureItem, { type, targetId }: FixtureLink): JiraOperation {
  const from = { type: 'link', fromId: item.id, toId: targetId } as const;
  switch (type) {
    case 'blocks':
      return { ...from, linkType: JIRA_NAMES.link_blocks.linkType };
    case 'is_blocked_by':
      // The same 'Blocks' link, from the other side.
      return {
        type: 'link',
        linkType: JIRA_NAMES.link_blocks.linkType,
        fromId: targetId,
        toId: item.id,
      };
    case 'relates_to':
      return { ...from, linkType: JIRA_NAMES.link_relates_to.linkType };
    case 'duplicates':
      return { ...from, linkType: JIRA_NAMES.link_duplicates.linkType };
  }
}

interface SprintMembers {
  itemIds: string[];
  carriedSubtaskIds: string[];
  /** Sub-tasks in a sprint their parent is not in, which Jira cannot express. */
  strandedSubtasks: FixtureItem[];
}

/** Split an iteration's items by how Jira holds them: a sub-task has no sprint
 *  of its own and is always in its parent's. */
function sprintMembers(project: FixtureProject, iteration: FixtureIteration): SprintMembers {
  const iterationOf = new Map(project.items.map((item) => [item.id, item.iterationId]));
  const members = project.items.filter((item) => item.iterationId === iteration.id);
  const subtasks = members.filter((item) => item.kind === 'subtask');
  const withParent = (item: FixtureItem) => iterationOf.get(item.parentId ?? '') === iteration.id;
  return {
    itemIds: members.filter((item) => item.kind !== 'subtask').map((item) => item.id),
    carriedSubtaskIds: subtasks.filter(withParent).map((item) => item.id),
    strandedSubtasks: subtasks.filter((item) => !withParent(item)),
  };
}

/** Jira starts a sprint before it can close it, runs one sprint at a time, and
 *  takes issues only into a sprint that is not closed. */
function sprintLifecycle(project: FixtureProject, iteration: FixtureIteration): JiraOperation[] {
  const { itemIds, carriedSubtaskIds } = sprintMembers(project, iteration);
  const iterationId = iteration.id;
  const state = (name: string): JiraOperation => ({
    type: 'setSprintState',
    iterationId,
    state: name,
  });
  const { active, closed } = JIRA_NAMES.iteration;
  return [
    { type: 'addToSprint', iterationId, itemIds, carriedSubtaskIds },
    ...(iteration.state === 'future' ? [] : [state(active)]),
    ...(iteration.state === 'closed' ? [state(closed)] : []),
  ];
}

const STATE_ORDER = { closed: 0, active: 1, future: 2 } as const;

function sprintOperations(project: FixtureProject): JiraOperation[] {
  const create = project.iterations.map(
    ({ id, name, startDate, endDate }): JiraOperation => ({
      type: 'createSprint',
      iterationId: id,
      name,
      startDate,
      endDate,
    }),
  );
  const walked = [...project.iterations].sort(
    (a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state],
  );
  return [...create, ...walked.flatMap((iteration) => sprintLifecycle(project, iteration))];
}

function unholdableFacts(project: FixtureProject, cellOf: CellOf): UnholdableFact[] {
  const fact = (
    fixtureId: string,
    concept: FixtureConcept,
    text: string,
    reason: string,
  ): UnholdableFact => ({
    fixtureId,
    concept,
    fact: text,
    reason,
    translationRow: cellOf(concept),
  });
  const withJiraParent = itemsWithJiraParent(project);
  const stamped = 'Jira stamps this time itself, at the moment of the load.';
  const parentReason =
    'Jira takes only an epic as the parent of a standard issue, so this one is created without a parent.';
  const perItem = project.items.flatMap((item) => [
    fact(item.id, 'created_at', `createdAt = ${item.createdAt}`, stamped),
    ...(item.closedAt ? [fact(item.id, 'closed_at', `closedAt = ${item.closedAt}`, stamped)] : []),
    ...(item.reporterId === null
      ? [fact(item.id, 'reporter', 'no reporter', 'Jira makes the loading account the reporter.')]
      : []),
    ...(item.parentId !== null && !withJiraParent.has(item.id)
      ? [fact(item.id, 'parent', `parentId = ${item.parentId}`, parentReason)]
      : []),
    ...item.comments.map((comment, index) =>
      fact(item.id, 'created_at', `comments[${index}].createdAt = ${comment.createdAt}`, stamped),
    ),
  ]);
  const strandedReason =
    "Jira keeps a sub-task in its parent's sprint and gives it none of its own.";
  const perSprint = project.iterations.flatMap((iteration) =>
    sprintMembers(project, iteration).strandedSubtasks.map((item) =>
      fact(item.id, 'iteration', `iterationId = ${iteration.id}`, strandedReason),
    ),
  );
  return [...perItem, ...perSprint];
}

/** The ordered operations that build `project` in Jira, and what Jira cannot hold. */
export function buildPlan(project: FixtureProject, table: TranslationTable): JiraPlan {
  const cellOf = readCells(table);
  const withJiraParent = itemsWithJiraParent(project);
  // Epics, then what sits under them, then sub-tasks: a parent always exists
  // before its children. The sort is stable, so the fixture's order holds within.
  const items = [...project.items].sort((a, b) => depthRank(a) - depthRank(b));
  return {
    operations: [
      ...items.map((item) => createIssue(item, withJiraParent.has(item.id))),
      ...items
        .filter((item) => item.priority === null)
        .map((item): JiraOperation => ({ type: 'clearPriority', fixtureId: item.id })),
      ...items.map(transition),
      ...items.flatMap((item) =>
        item.attachments.map(
          (attachment): JiraOperation => ({ type: 'attach', fixtureId: item.id, attachment }),
        ),
      ),
      ...commentOperations(items),
      ...items.flatMap((item) => item.links.map((entry) => link(item, entry))),
      ...sprintOperations(project),
    ],
    unholdable: unholdableFacts(project, cellOf),
  };
}
