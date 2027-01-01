// Everything the Jira loader checks before its first write (MOTIR-9331). It only
// reads: the project must be empty, must have every name the plan uses, and every
// fixture person the plan assigns must be a user of the site. A problem found here
// costs nothing; the same problem found half-way costs emptying the project.
import type { FixtureProject } from '../../../tests/fixtures/importSample/types';
import type { JiraOperation } from './buildPlan';
import type { JiraClient } from './jiraClient';

interface Named {
  id: string;
  name: string;
}
interface IssueTypeStatuses extends Named {
  statuses: Named[];
}
interface Page<T> {
  values: T[];
  isLast?: boolean;
}
interface JiraUser {
  accountId: string;
  emailAddress?: string;
}

/** What the executor needs to know about the site, resolved once. */
export interface JiraSite {
  boardId: number;
  issueTypeIds: Map<string, string>;
  priorityIds: Map<string, string>;
  /** Fixture person id → Jira account id. */
  accountIds: Map<string, string>;
}

export interface PreflightInput {
  projectKey: string;
  project: FixtureProject;
  operations: JiraOperation[];
  loader: JiraClient;
  authors: Map<string, JiraClient>;
}

/** Fail unless every wanted name is one Jira has, exactly as written. */
function requireNames(what: string, wanted: Iterable<string>, has: string[]): void {
  const missing = [...new Set(wanted)].filter((name) => !has.includes(name));
  if (missing.length === 0) return;
  throw new Error(
    `Jira has no ${what} named ${missing.map((name) => `'${name}'`).join(', ')}. ` +
      `It has: ${has.map((name) => `'${name}'`).join(', ') || '(none)'}`,
  );
}

async function findBoard({ loader, projectKey }: PreflightInput): Promise<number> {
  const { values } = await loader.get<Page<{ id: number; name: string }>>(
    `/rest/agile/1.0/board?projectKeyOrId=${projectKey}&type=scrum`,
  );
  const [board, ...others] = values;
  if (board && others.length === 0) return board.id;
  throw new Error(
    `project ${projectKey} must have exactly one Scrum board; Jira lists ${values.length}`,
  );
}

async function requireEmpty({ loader, projectKey }: PreflightInput, boardId: number) {
  const jql = encodeURIComponent(`project = "${projectKey}"`);
  const { issues } = await loader.get<{ issues: { key: string }[] }>(
    `/rest/api/3/search/jql?jql=${jql}&maxResults=1&fields=summary`,
  );
  const { values: sprints } = await loader.get<Page<{ name: string }>>(
    `/rest/agile/1.0/board/${boardId}/sprint?maxResults=1`,
  );
  const found = [
    ...issues.map(({ key }) => `issue ${key}`),
    ...sprints.map(({ name }) => `sprint '${name}'`),
  ];
  if (found.length === 0) return;
  throw new Error(
    `project ${projectKey} is not empty: it holds ${found.join(' and ')}. ` +
      'The loader deletes nothing. Delete every issue and sprint in the project, then run it again.',
  );
}

/** Issue types and statuses, read per project so another project's are not taken. */
async function resolveIssueTypes(input: PreflightInput): Promise<Map<string, string>> {
  const types = await input.loader.get<IssueTypeStatuses[]>(
    `/rest/api/3/project/${input.projectKey}/statuses`,
  );
  const typeOf = new Map<string, string>();
  for (const operation of input.operations) {
    if (operation.type === 'createIssue') typeOf.set(operation.fixtureId, operation.issueType);
  }
  const typeNames = types.map(({ name }) => name);
  requireNames(`issue type in project ${input.projectKey}`, typeOf.values(), typeNames);
  for (const type of types) {
    const wanted = input.operations.flatMap((operation) =>
      operation.type === 'transition' && typeOf.get(operation.fixtureId) === type.name
        ? [operation.statusName]
        : [],
    );
    const statusNames = type.statuses.map(({ name }) => name);
    requireNames(`status for issue type '${type.name}'`, wanted, statusNames);
  }
  return new Map(types.map(({ name, id }) => [name, id]));
}

async function requireLinkTypes({ loader, operations }: PreflightInput): Promise<void> {
  const { issueLinkTypes } = await loader.get<{ issueLinkTypes: Named[] }>(
    '/rest/api/3/issueLinkType',
  );
  const wanted = operations.flatMap((op) => (op.type === 'link' ? [op.linkType] : []));
  requireNames(
    'link type',
    wanted,
    issueLinkTypes.map(({ name }) => name),
  );
}

async function resolvePriorities(input: PreflightInput): Promise<Map<string, string>> {
  const priorities: Named[] = [];
  for (let last = false; !last; ) {
    const page = await input.loader.get<Page<Named>>(
      `/rest/api/3/priority/search?startAt=${priorities.length}&maxResults=50`,
    );
    priorities.push(...page.values);
    last = page.isLast !== false || page.values.length === 0;
  }
  const wanted = input.operations.flatMap((op) =>
    op.type === 'createIssue' && op.priority !== null ? [op.priority] : [],
  );
  requireNames(
    'priority',
    wanted,
    priorities.map(({ name }) => name),
  );
  return new Map(priorities.map(({ name, id }) => [name, id]));
}

/** A person with a credential is whoever that credential signs in as, which also
 *  proves the token before any write. Anyone else is found by fixture email. */
async function resolveAccount(input: PreflightInput, personId: string): Promise<string> {
  const author = input.authors.get(personId);
  if (author) return (await author.get<JiraUser>('/rest/api/3/myself')).accountId;
  const email = input.project.people.find(({ id }) => id === personId)?.email ?? '';
  const users = await input.loader.get<JiraUser[]>(
    `/rest/api/3/user/search?query=${encodeURIComponent(email)}`,
  );
  const matches = users.filter((user) => user.emailAddress?.toLowerCase() === email.toLowerCase());
  const [match] = matches;
  if (match && matches.length === 1) return match.accountId;
  throw new Error(
    `fixture person ${personId} (${email}) matches ${matches.length} Jira users by email, not 1`,
  );
}

async function resolvePeople(input: PreflightInput): Promise<Map<string, string>> {
  const ids = new Set(input.authors.keys());
  for (const op of input.operations) {
    if (op.type !== 'createIssue') continue;
    if (op.assigneeId) ids.add(op.assigneeId);
    if (op.reporterId) ids.add(op.reporterId);
  }
  const accountIds = new Map<string, string>();
  for (const personId of [...ids].sort()) {
    const accountId = await resolveAccount(input, personId);
    const twin = [...accountIds].find(([, taken]) => taken === accountId)?.[0];
    if (twin) {
      throw new Error(`fixture people ${twin} and ${personId} are the same Jira user`);
    }
    accountIds.set(personId, accountId);
  }
  return accountIds;
}

/** Read and check the site. Throws before anything is written. */
export async function preflight(input: PreflightInput): Promise<JiraSite> {
  const boardId = await findBoard(input);
  await requireEmpty(input, boardId);
  const issueTypeIds = await resolveIssueTypes(input);
  await requireLinkTypes(input);
  const priorityIds = await resolvePriorities(input);
  const accountIds = await resolvePeople(input);
  return { boardId, issueTypeIds, priorityIds, accountIds };
}
