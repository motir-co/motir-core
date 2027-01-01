// Walks a Jira plan against a checked site (MOTIR-9331), one operation at a time
// and in plan order, writing each new key and sprint id into the record as it is
// learned, so a failure leaves the record true of what was created.
import { attachmentBytes } from './attachmentFile';
import { markdownToAdf } from './adf';
import type { JiraOperation } from './buildPlan';
import type { JiraIdMap } from './idMap';
import type { JiraClient } from './jiraClient';
import type { JiraSite } from './preflight';

export interface ExecuteContext {
  site: JiraSite;
  record: JiraIdMap;
  loader: JiraClient;
  authors: Map<string, JiraClient>;
}

type Of<T extends JiraOperation['type']> = Extract<JiraOperation, { type: T }>;

interface IssueState {
  fields: { status: { name: string }; resolution: unknown };
}
interface Transitions {
  transitions: { id: string; to: { name: string } }[];
}

/** Read a value the preflight or an earlier operation must have stored. */
function known<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`the plan uses ${what} before it exists`);
  return value;
}

const keyOf = ({ record }: ExecuteContext, fixtureId: string): string =>
  known(record.items[fixtureId], fixtureId);

const sprintOf = ({ record }: ExecuteContext, iterationId: string): number =>
  known(record.sprints[iterationId], iterationId);

/** Noon UTC is the same calendar day for anyone from UTC-11 to UTC+11, so Jira
 *  shows the fixture's own date whatever the site's time zone. */
const sprintDate = (date: string): string => `${date}T12:00:00.000Z`;

async function createIssue(ctx: ExecuteContext, op: Of<'createIssue'>): Promise<void> {
  const account = (personId: string) => ({
    id: known(ctx.site.accountIds.get(personId), personId),
  });
  const description = markdownToAdf(op.descriptionMd);
  const { key } = await ctx.loader.post<{ key: string }>('/rest/api/3/issue', {
    fields: {
      project: { key: ctx.record.projectKey },
      issuetype: { id: known(ctx.site.issueTypeIds.get(op.issueType), op.issueType) },
      summary: op.summary,
      labels: op.labels,
      // Sent even when null: left out, Jira applies the project's default assignee.
      assignee: op.assigneeId ? account(op.assigneeId) : null,
      ...(description ? { description } : {}),
      ...(op.priority
        ? { priority: { id: known(ctx.site.priorityIds.get(op.priority), op.priority) } }
        : {}),
      ...(op.reporterId ? { reporter: account(op.reporterId) } : {}),
      ...(op.parentId ? { parent: { key: keyOf(ctx, op.parentId) } } : {}),
    },
  });
  ctx.record.items[op.fixtureId] = key;
}

async function transition(ctx: ExecuteContext, op: Of<'transition'>): Promise<void> {
  const path = `/rest/api/3/issue/${keyOf(ctx, op.fixtureId)}`;
  const read = () => ctx.loader.get<IssueState>(`${path}?fields=status,resolution`);
  if ((await read()).fields.status.name !== op.statusName) {
    const { transitions } = await ctx.loader.get<Transitions>(`${path}/transitions`);
    const match = transitions.find(({ to }) => to.name === op.statusName);
    if (!match) {
      const reachable = transitions.map(({ to }) => `'${to.name}'`).join(', ') || '(none)';
      throw new Error(`no transition to '${op.statusName}'; from here Jira offers ${reachable}`);
    }
    await ctx.loader.post(`${path}/transitions`, { transition: { id: match.id } });
  }
  if (op.setsResolution && !(await read()).fields.resolution) {
    throw new Error(
      `the workflow's transition to '${op.statusName}' set no resolution, so Jira stamps no close date`,
    );
  }
}

async function attach(ctx: ExecuteContext, op: Of<'attach'>): Promise<void> {
  const { filename, contentType } = op.attachment;
  await ctx.loader.upload(
    `/rest/api/3/issue/${keyOf(ctx, op.fixtureId)}/attachments`,
    filename,
    contentType,
    attachmentBytes(op.attachment),
  );
}

async function comment(ctx: ExecuteContext, op: Of<'comment'>): Promise<void> {
  const author = known(ctx.authors.get(op.authorId), `the client of ${op.authorId}`);
  await author.post(`/rest/api/3/issue/${keyOf(ctx, op.fixtureId)}/comment`, {
    body: markdownToAdf(op.bodyMd),
  });
}

async function link(ctx: ExecuteContext, op: Of<'link'>): Promise<void> {
  // Jira's names read backwards here: `inwardIssue` is the side the link starts
  // from. With 'Blocks', the inward issue is the one that blocks the outward one.
  await ctx.loader.post('/rest/api/3/issueLink', {
    type: { name: op.linkType },
    inwardIssue: { key: keyOf(ctx, op.fromId) },
    outwardIssue: { key: keyOf(ctx, op.toId) },
  });
}

async function createSprint(ctx: ExecuteContext, op: Of<'createSprint'>): Promise<void> {
  const { id } = await ctx.loader.post<{ id: number }>('/rest/agile/1.0/sprint', {
    name: op.name,
    originBoardId: ctx.site.boardId,
    startDate: sprintDate(op.startDate),
    endDate: sprintDate(op.endDate),
  });
  ctx.record.sprints[op.iterationId] = id;
}

/** Jira moves at most this many issues into a sprint in one call. */
const MAX_ISSUES_PER_MOVE = 50;

async function addToSprint(ctx: ExecuteContext, op: Of<'addToSprint'>): Promise<void> {
  const path = `/rest/agile/1.0/sprint/${sprintOf(ctx, op.iterationId)}/issue`;
  for (let start = 0; start < op.itemIds.length; start += MAX_ISSUES_PER_MOVE) {
    const batch = op.itemIds.slice(start, start + MAX_ISSUES_PER_MOVE);
    await ctx.loader.post(path, { issues: batch.map((id) => keyOf(ctx, id)) });
  }
}

async function setSprintState(ctx: ExecuteContext, op: Of<'setSprintState'>): Promise<void> {
  const path = `/rest/agile/1.0/sprint/${sprintOf(ctx, op.iterationId)}`;
  await ctx.loader.post(path, { state: op.state });
}

async function run(ctx: ExecuteContext, op: JiraOperation): Promise<void> {
  switch (op.type) {
    case 'createIssue':
      return createIssue(ctx, op);
    case 'clearPriority':
      return ctx.loader.put(`/rest/api/3/issue/${keyOf(ctx, op.fixtureId)}`, {
        fields: { priority: null },
      });
    case 'transition':
      return transition(ctx, op);
    case 'attach':
      return attach(ctx, op);
    case 'comment':
      return comment(ctx, op);
    case 'link':
      return link(ctx, op);
    case 'createSprint':
      return createSprint(ctx, op);
    case 'addToSprint':
      return addToSprint(ctx, op);
    case 'setSprintState':
      return setSprintState(ctx, op);
  }
}

/** One operation in a few words, for the log and for a failure. */
export function describeOperation(op: JiraOperation): string {
  switch (op.type) {
    case 'createIssue':
      return `create ${op.issueType} ${op.fixtureId}`;
    case 'clearPriority':
      return `clear the priority of ${op.fixtureId}`;
    case 'transition':
      return `move ${op.fixtureId} to '${op.statusName}'`;
    case 'attach':
      return `attach ${op.attachment.filename} to ${op.fixtureId}`;
    case 'comment':
      return `comment on ${op.fixtureId} as ${op.authorId}`;
    case 'link':
      return `link ${op.fromId} to ${op.toId} (${op.linkType})`;
    case 'createSprint':
      return `create sprint ${op.iterationId}`;
    case 'addToSprint':
      return `add ${op.itemIds.length} issues to ${op.iterationId}, carrying ${op.carriedSubtaskIds.length} sub-tasks`;
    case 'setSprintState':
      return `set ${op.iterationId} to ${op.state}`;
  }
}

/** Run every operation in order; the first failure stops the walk. */
export async function executePlan(
  ctx: ExecuteContext,
  operations: JiraOperation[],
  log: (line: string) => void,
): Promise<void> {
  for (const [index, op] of operations.entries()) {
    const step = `[${index + 1}/${operations.length}] ${describeOperation(op)}`;
    try {
      await run(ctx, op);
    } catch (error) {
      throw new Error(`${step} failed: ${(error as Error).message}`, { cause: error });
    }
    log(step);
  }
}
