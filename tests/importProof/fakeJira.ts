// A stand-in Jira Cloud site for the loader's tests (MOTIR-9331): a `fetch` that
// keeps issues, links and sprints in memory and enforces the rules the loader has
// to respect — a parent before its child, a sprint started before it is closed.
import { vi } from 'vitest';

export interface Call {
  method: string;
  path: string;
  /** The `email:token` the call was signed with. */
  credential: string;
  body: unknown;
}

interface FakeIssue {
  key: string;
  fields: Record<string, unknown>;
  status: string;
  resolution: { name: string } | null;
}
interface FakeSprint {
  id: number;
  name: string;
  state: string;
  issues: string[];
}

const named = (names: string[]) => names.map((name, index) => ({ id: `${name}-id`, name, index }));
const json = (status: number, body?: unknown, headers?: Record<string, string>) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers });

const LEVELS: Record<string, number> = { 'Epic-id': 1, 'Sub-task-id': -1 };
const levelOf = (fields: Record<string, unknown>) =>
  LEVELS[(fields['issuetype'] as { id: string }).id] ?? 0;

export class FakeJira {
  calls: Call[] = [];
  issues: FakeIssue[] = [];
  sprints: FakeSprint[] = [];
  links: { type: { name: string }; inwardIssue: { key: string }; outwardIssue: { key: string } }[] =
    [];
  boards = [{ id: 7, name: 'Harbor board' }];
  issueTypes = ['Epic', 'Story', 'Task', 'Bug', 'Sub-task'];
  statuses = ['Backlog', 'To do', 'In progress', 'In review', 'Done', "Won't do"];
  linkTypes = ['Blocks', 'Relates', 'Duplicate', 'Cloners'];
  priorities = ['Highest', 'High', 'Medium', 'Low', 'Lowest'];
  users: { accountId: string; emailAddress: string }[] = [];
  /** Status names no transition leads to. */
  unreachable: string[] = [];
  setsResolution = true;
  /** Answer a call before the site sees it. */
  intercept: (call: Call) => Response | undefined = () => undefined;

  readonly fetch = vi.fn(async (input: unknown, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const basic = headers.get('authorization')!.replace('Basic ', '');
    const call: Call = {
      method: init.method!,
      path: url.pathname,
      credential: Buffer.from(basic, 'base64').toString(),
      body: typeof init.body === 'string' ? JSON.parse(init.body) : init.body,
    };
    this.calls.push(call);
    return this.intercept(call) ?? this.answer(call, url.searchParams);
  });

  get writes(): Call[] {
    return this.calls.filter(({ method }) => method !== 'GET');
  }

  issue(key: string): FakeIssue {
    return this.issues.find((issue) => issue.key === key)!;
  }

  private answer(call: Call, query: URLSearchParams): Response {
    return call.method === 'GET' ? this.read(call, query) : this.write(call);
  }

  private read({ path, credential }: Call, query: URLSearchParams): Response {
    if (path === '/rest/agile/1.0/board') return json(200, { values: this.boards });
    if (path.endsWith('/sprint')) return json(200, { values: this.sprints.slice(0, 1) });
    if (path === '/rest/api/3/search/jql') return json(200, { issues: this.issues.slice(0, 1) });
    if (path.endsWith('/statuses')) {
      const statuses = named(this.statuses);
      return json(
        200,
        named(this.issueTypes).map((type) => ({ ...type, statuses })),
      );
    }
    if (path === '/rest/api/3/issueLinkType') {
      return json(200, { issueLinkTypes: named(this.linkTypes) });
    }
    if (path === '/rest/api/3/priority/search') {
      // Two to a page, so the loader has to follow them.
      const start = Number(query.get('startAt'));
      const values = named(this.priorities).slice(start, start + 2);
      return json(200, { values, isLast: start + 2 >= this.priorities.length });
    }
    if (path === '/rest/api/3/myself') {
      return json(200, { accountId: `account:${credential.split(':')[0]}` });
    }
    if (path === '/rest/api/3/user/search') return json(200, this.users);
    if (path.endsWith('/transitions')) {
      const reachable = this.statuses.filter((name) => !this.unreachable.includes(name));
      return json(200, { transitions: reachable.map((name) => ({ id: name, to: { name } })) });
    }
    const { status, resolution } = this.issue(path.split('/')[5]!);
    return json(200, { fields: { status: { name: status }, resolution } });
  }

  private write(call: Call): Response {
    const { path } = call;
    const body = call.body as Record<string, unknown>;
    if (path === '/rest/api/3/issue')
      return this.createIssue(body['fields'] as Record<string, unknown>);
    if (path === '/rest/api/3/issueLink') {
      this.links.push(body as never);
      return json(201);
    }
    if (path === '/rest/agile/1.0/sprint') {
      const sprint: FakeSprint = {
        id: 100 + this.sprints.length,
        name: body['name'] as string,
        state: 'future',
        issues: [],
      };
      this.sprints.push(sprint);
      return json(201, sprint);
    }
    if (path.startsWith('/rest/agile/1.0/sprint/')) return this.changeSprint(path, body);
    if (path.endsWith('/transitions')) {
      const issue = this.issue(path.split('/')[5]!);
      issue.status = (body['transition'] as { id: string }).id;
      const closes = ['Done', "Won't do"].includes(issue.status) && this.setsResolution;
      issue.resolution = closes ? { name: issue.status } : null;
      return json(204);
    }
    if (call.method === 'PUT') {
      Object.assign(this.issue(path.split('/')[5]!).fields, body['fields']);
      return json(204);
    }
    return json(201, {});
  }

  private createIssue(fields: Record<string, unknown>): Response {
    const parent = fields['parent'] as { key: string } | undefined;
    if (parent) {
      const above = this.issue(parent.key);
      if (!above) return json(400, { errors: { parent: 'missing' } });
      // Jira's default hierarchy: a parent sits exactly one level above its child.
      if (levelOf(above.fields) !== levelOf(fields) + 1) {
        const parentId = 'Given parent issue does not belong to appropriate hierarchy.';
        return json(400, { errors: { parentId } });
      }
    }
    const key = `HAR-${this.issues.length + 1}`;
    this.issues.push({
      key,
      fields: { priority: { id: 'Medium-id' }, ...fields },
      status: 'Backlog',
      resolution: null,
    });
    return json(201, { id: key, key });
  }

  private changeSprint(path: string, body: Record<string, unknown>): Response {
    const sprint = this.sprints.find(({ id }) => id === Number(path.split('/')[5]))!;
    if (path.endsWith('/issue')) {
      if (sprint.state === 'closed') return json(400, { error: 'sprint is closed' });
      sprint.issues.push(...(body['issues'] as string[]));
      return json(204);
    }
    const next = body['state'] as string;
    const allowed = { future: 'active', active: 'closed' }[sprint.state];
    const otherActive = this.sprints.some(({ state }) => state === 'active');
    if (next !== allowed || (next === 'active' && otherActive))
      return json(400, { error: 'state' });
    sprint.state = next;
    return json(200, sprint);
  }
}
