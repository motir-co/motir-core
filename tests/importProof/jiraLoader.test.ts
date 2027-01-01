import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachmentBytes } from '@/scripts/import-proof/jira/attachmentFile';
import {
  buildPlan,
  JIRA_NAMES,
  type JiraOperation,
  type JiraPlan,
} from '@/scripts/import-proof/jira/buildPlan';
import { markdownToAdf } from '@/scripts/import-proof/jira/adf';
import { JiraClient, retryDelayMs } from '@/scripts/import-proof/jira/jiraClient';
import type { JiraIdMap } from '@/scripts/import-proof/jira/idMap';
import { DEFAULT_OUT, EXIT_ERROR, EXIT_OK, main } from '@/scripts/import-proof/jira/load';
import { loadProject, loadTranslation } from '@/tests/fixtures/importSample';
import type { FixtureItem } from '@/tests/fixtures/importSample/types';
import { FakeJira } from './fakeJira';

const project = loadProject();
const itemById = new Map(project.items.map((item) => [item.id, item]));
const only = <T extends JiraOperation['type']>(plan: JiraPlan, type: T) =>
  plan.operations.filter((op): op is Extract<JiraOperation, { type: T }> => op.type === type);
const total = (count: (item: FixtureItem) => number) =>
  project.items.reduce((sum, item) => sum + count(item), 0);

describe('buildPlan', () => {
  const plan = buildPlan(project, loadTranslation());

  it('creates every fixture item once, each parent before its children', () => {
    const created = only(plan, 'createIssue').map((op) => op.fixtureId);
    expect([...created].sort()).toEqual(project.items.map(({ id }) => id).sort());
    for (const { id, parentId } of project.items) {
      if (parentId) expect(created.indexOf(parentId)).toBeLessThan(created.indexOf(id));
    }
  });

  it('sends a parent only where Jira can hold one, and lists the rest', () => {
    const lost = plan.unholdable.filter(({ concept }) => concept === 'parent');
    // Each is a bug under a story, two standard issues on one Jira level.
    expect(lost.map(({ fixtureId, fact }) => `${fixtureId} ${fact}`)).toEqual([
      'F-34 parentId = F-4',
      'F-35 parentId = F-8',
      'F-36 parentId = F-6',
    ]);
    const lostIds = lost.map(({ fixtureId }) => fixtureId);
    for (const op of only(plan, 'createIssue')) {
      const { parentId } = itemById.get(op.fixtureId)!;
      expect(op.parentId).toBe(lostIds.includes(op.fixtureId) ? null : parentId);
    }
  });

  it('carries every link, comment, attachment, label and status', () => {
    expect(only(plan, 'link')).toHaveLength(total((item) => item.links.length));
    expect(only(plan, 'comment')).toHaveLength(total((item) => item.comments.length));
    expect(only(plan, 'attach')).toHaveLength(total((item) => item.attachments.length));
    expect(only(plan, 'createIssue').flatMap((op) => op.labels)).toHaveLength(
      total((item) => item.labels.length),
    );
    for (const op of only(plan, 'transition')) {
      expect(op.statusName).toBe(itemById.get(op.fixtureId)!.statusName);
    }
    expect(only(plan, 'transition')).toHaveLength(project.items.length);
  });

  it('accounts for every iteration membership: moved, carried by the parent, or unholdable', () => {
    const held = only(plan, 'addToSprint').flatMap((op) =>
      [...op.itemIds, ...op.carriedSubtaskIds].map((id) => `${id} ${op.iterationId}`),
    );
    const stranded = plan.unholdable
      .filter(({ concept }) => concept === 'iteration')
      .map(({ fixtureId, fact }) => `${fixtureId} ${fact.replace('iterationId = ', '')}`);
    const members = project.items.flatMap((item) =>
      item.iterationId ? [`${item.id} ${item.iterationId}`] : [],
    );
    expect([...held, ...stranded].sort()).toEqual(members.sort());
    // A sub-task has no sprint of its own in Jira, so only one whose parent sits
    // in another sprint, or in none, is lost.
    expect(stranded).toEqual(['F-14 IT-1', 'F-28 IT-1', 'F-31 IT-3', 'F-33 IT-3']);
  });

  it('orders comments by time and points each link the way the fixture does', () => {
    const times = only(plan, 'comment').map(
      (op) =>
        itemById.get(op.fixtureId)!.comments.find((comment) => comment.body === op.bodyMd)!
          .createdAt,
    );
    expect(times).toEqual([...times].sort());
    const links = only(plan, 'link').map((op) => `${op.fromId} ${op.linkType} ${op.toId}`);
    expect(links.sort()).toEqual([
      'F-21 Blocks F-22',
      'F-27 Blocks F-29',
      'F-36 Duplicate F-18',
      'F-6 Relates F-12',
      'F-8 Blocks F-5', // written on F-5 as is_blocked_by
    ]);
  });

  it('takes every Jira name from its concept’s cell', () => {
    const cells = new Map(loadTranslation().concepts.map((row) => [row.concept, row.jira]));
    for (const [concept, names] of Object.entries(JIRA_NAMES)) {
      for (const name of Object.values(names)) expect(cells.get(concept)).toContain(name);
    }
    const mapped = Object.values(JIRA_NAMES).flatMap((names) => Object.values(names) as string[]);
    for (const op of plan.operations) {
      if (op.type === 'createIssue') {
        expect(mapped).toContain(op.issueType);
        if (op.priority) expect(mapped).toContain(op.priority);
      }
      if (op.type === 'link') expect(mapped).toContain(op.linkType);
      if (op.type === 'setSprintState') expect(mapped).toContain(op.state);
    }
  });

  it('fails naming the concept when its cell is blank, gone, or no longer gives the name', () => {
    const edited = (concept: string, jira: string) => {
      const table = structuredClone(loadTranslation());
      table.concepts.find((row) => row.concept === concept)!.jira = jira;
      return table;
    };
    expect(() => buildPlan(project, edited('closed_at', ' '))).toThrow(/'closed_at'/);
    expect(() => buildPlan(project, edited('link_blocks', 'A link of type Stops'))).toThrow(
      /'link_blocks' does not name 'Blocks'/,
    );
    const table = structuredClone(loadTranslation());
    table.concepts = table.concepts.filter((row) => row.concept !== 'epic');
    expect(() => buildPlan(project, table)).toThrow(/'epic'/);
  });

  it('lists the facts Jira cannot hold, with their row, and plans nothing for them', () => {
    const count = (concept: string) =>
      plan.unholdable.filter((fact) => fact.concept === concept).length;
    expect(count('created_at')).toBe(project.items.length + total((item) => item.comments.length));
    expect(count('closed_at')).toBe(total((item) => (item.closedAt ? 1 : 0)));
    expect(count('reporter')).toBe(total((item) => (item.reporterId ? 0 : 1)));
    expect(plan.unholdable).toContainEqual({
      fixtureId: 'F-1',
      concept: 'created_at',
      fact: 'createdAt = 2026-08-03T08:30:00Z',
      reason: expect.any(String),
      translationRow: loadTranslation().concepts.find((row) => row.concept === 'created_at')!.jira,
    });
    expect(JSON.stringify(plan.operations)).not.toMatch(/createdAt|closedAt/);
  });
});

describe('the loader', () => {
  let dir: string;
  let out: string;
  let jira: FakeJira;
  let env: Record<string, string | undefined>;
  let lines: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'jira-loader-'));
    out = join(dir, 'nested', 'map.json');
    jira = new FakeJira();
    lines = [];
    env = {
      JIRA_SITE_URL: 'https://harbor.example.invalid/',
      JIRA_PROJECT_KEY: 'HAR',
      JIRA_EMAIL: 'loader@example.invalid',
      JIRA_API_TOKEN: 'secret-loader',
    };
    for (const { id } of project.people) {
      const stem = `JIRA_AUTHOR_${id.replace('-', '_')}`;
      env[`${stem}_EMAIL`] = `${id}@example.invalid`;
      env[`${stem}_TOKEN`] = `secret-${id}`;
    }
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const run = (argv: string[] = [], overrides: Partial<Parameters<typeof main>[1]> = {}) =>
    main(['--out', out, ...argv], {
      env,
      log: (line) => lines.push(line),
      logError: (line) => lines.push(line),
      fetchImpl: jira.fetch as unknown as typeof fetch,
      sleep: async () => {},
      now: () => new Date('2027-01-01T00:00:00Z'),
      ...overrides,
    });
  const record = async () => JSON.parse(await readFile(out, 'utf8')) as JiraIdMap;
  const output = () => lines.join('\n');
  const refused = async (message: RegExp) => {
    expect(await run()).toBe(EXIT_ERROR);
    expect(output()).toMatch(message);
    expect(jira.writes).toEqual([]);
    expect(await readdir(dir)).toEqual([]); // an earlier run's record is not touched
  };

  it('builds the project in plan order and records every id', async () => {
    expect(await run()).toBe(EXIT_OK);
    const { items, sprints, unholdable, ...rest } = await record();
    expect(rest).toEqual({
      site: 'https://harbor.example.invalid',
      projectKey: 'HAR',
      loadedAt: '2027-01-01T00:00:00.000Z',
    });
    expect(Object.keys(items).sort()).toEqual([...itemById.keys()].sort());
    expect(sprints).toEqual({ 'IT-1': 100, 'IT-2': 101, 'IT-3': 102 });
    const plan = buildPlan(project, loadTranslation());
    expect(unholdable).toEqual(plan.unholdable);
    const steps = lines.filter((line) => line.startsWith('['));
    expect(steps).toHaveLength(plan.operations.length);

    for (const item of project.items) {
      const { fields, status, resolution } = jira.issue(items[item.id]!);
      expect(fields).toMatchObject({ summary: item.title, labels: item.labels });
      expect(status).toBe(item.statusName);
      expect(Boolean(resolution)).toBe(item.closedAt !== null);
      const noParent = item.parentId === null || ['F-34', 'F-35', 'F-36'].includes(item.id);
      expect(fields['parent']).toEqual(noParent ? undefined : { key: items[item.parentId!] });
      const account = (id: string | null) => id && { id: `account:${id}@example.invalid` };
      expect(fields['assignee']).toEqual(account(item.assigneeId));
      expect(fields['reporter'] ?? null).toEqual(account(item.reporterId));
      if (item.priority === null) expect(fields['priority']).toBeNull();
      else expect(fields['priority']).toEqual({ id: `${JIRA_NAMES.priority[item.priority]}-id` });
      expect('description' in fields).toBe(item.descriptionMd !== '');
    }
    expect(jira.sprints.map(({ state }) => state)).toEqual(['closed', 'active', 'future']);
    expect(jira.sprints[0]!.issues).toContain(items['F-8']);
    expect(jira.links).toContainEqual({
      type: { name: 'Blocks' },
      inwardIssue: { key: items['F-8'] },
      outwardIssue: { key: items['F-5'] },
    });
  });

  it('uploads each attachment under its own name, type and exact size', async () => {
    await run();
    const files = jira.writes
      .filter(({ path }) => path.endsWith('/attachments'))
      .map(({ body }) => (body as FormData).get('file') as File);
    expect(files.map(({ name, type, size }) => [name, type, size])).toEqual(
      project.items.flatMap((item) =>
        item.attachments.map((file) => [file.filename, file.contentType, file.byteSize]),
      ),
    );
  });

  it('posts every comment as its author and everything else as the loader', async () => {
    await run();
    const { items } = await record();
    const expected = only(buildPlan(project, loadTranslation()), 'comment').map((op) => ({
      path: `/rest/api/3/issue/${items[op.fixtureId]}/comment`,
      credential: `${op.authorId}@example.invalid:secret-${op.authorId}`,
    }));
    const isComment = ({ path }: { path: string }) => path.endsWith('/comment');
    expect(
      jira.writes.filter(isComment).map(({ path, credential }) => ({ path, credential })),
    ).toEqual(expected);
    for (const call of jira.writes.filter((write) => !isComment(write))) {
      expect(call.credential).toBe('loader@example.invalid:secret-loader');
    }
  });

  it('calls nothing when a comment author’s pair is incomplete, and names the person', async () => {
    env['JIRA_AUTHOR_P_3_TOKEN'] = '';
    await refused(/JIRA_AUTHOR_P_3_TOKEN.*P-3 \(Chiara Vantongeren\)/);
    expect(jira.calls).toEqual([]);
  });

  it.each([
    ['JIRA_SITE_URL', 'http://harbor.example.invalid', /must be an https/],
    ['JIRA_SITE_URL', 'harbor', /must be an https/],
    ['JIRA_PROJECT_KEY', 'HAR" OR project = "X', /not a Jira project key/],
  ])('refuses %s = %s', async (name, value, message) => {
    env[name] = value;
    await refused(message);
  });

  it('refuses a project that holds an issue or a sprint', async () => {
    jira.issues = [{ key: 'HAR-1', fields: {}, status: 'Done', resolution: null }];
    await refused(/project HAR is not empty: it holds issue HAR-1/);
    jira.issues = [];
    jira.sprints = [{ id: 1, name: 'Old', state: 'closed', issues: [] }];
    await refused(/project HAR is not empty: it holds sprint 'Old'/);
  });

  it.each<[string, () => void, RegExp]>([
    ['issue type', () => jira.issueTypes.splice(4, 1, 'Subtask'), /'Sub-task'.*It has:.*'Subtask'/],
    ['status', () => jira.statuses.splice(1, 1, 'To Do'), /status for .*'To do'.*It has:.*'To Do'/],
    ['link type', () => jira.linkTypes.splice(0), /link type named 'Blocks'.*\(none\)/],
    ['priority', () => jira.priorities.pop(), /priority named 'Lowest'/],
    ['Scrum board', () => jira.boards.pop(), /exactly one Scrum board; Jira lists 0/],
    ['single Scrum board', () => jira.boards.push({ id: 8, name: 'B' }), /Jira lists 2/],
  ])('stops before any write when the project has no matching %s', async (_, change, message) => {
    change();
    await refused(message);
  });

  it('refuses two fixture people who sign in as one Jira user', async () => {
    env['JIRA_AUTHOR_P_2_EMAIL'] = env['JIRA_AUTHOR_P_1_EMAIL'];
    await refused(/P-1 and P-2 are the same Jira user/);
  });

  it('finds a person who wrote no comment by their fixture email', async () => {
    const quiet = structuredClone(project);
    for (const item of quiet.items) {
      item.comments = item.comments.filter((comment) => comment.authorId !== 'P-5');
    }
    delete env['JIRA_AUTHOR_P_5_EMAIL'];
    delete env['JIRA_AUTHOR_P_5_TOKEN'];
    expect(await run([], { project: quiet })).toBe(EXIT_ERROR);
    expect(output()).toMatch(/P-5 \(elif.marchetti-saar@sample.motir.co\) matches 0 Jira users/);
    expect(jira.writes).toEqual([]);

    jira.users = [
      { accountId: 'other', emailAddress: 'elif@sample.motir.co' },
      { accountId: 'elif', emailAddress: 'Elif.Marchetti-Saar@sample.motir.co' },
    ];
    expect(await run([], { project: quiet })).toBe(EXIT_OK);
    const { items } = await record();
    expect(jira.issue(items['F-16']!).fields['assignee']).toEqual({ id: 'elif' });
  });

  it('writes the partial record and exits non-zero when a call fails part-way', async () => {
    jira.intercept = (call) =>
      call.method === 'POST' && call.path === '/rest/api/3/issue' && jira.issues.length === 5
        ? new Response('no room', { status: 500 })
        : undefined;
    expect(await run()).toBe(EXIT_ERROR);
    expect(Object.keys((await record()).items)).toHaveLength(5);
    expect(output()).toMatch(/\[6\/\d+\] create Story \S+ failed: Jira answered 500 .*no room/);
    expect(output()).toContain('5 issues and 0 sprints');
  });

  it('stops when a status cannot be reached, or is reached without a resolution', async () => {
    jira.unreachable = ['Done'];
    expect(await run()).toBe(EXIT_ERROR);
    expect(output()).toMatch(/no transition to 'Done'; from here Jira offers 'Backlog', 'To do'/);

    jira = new FakeJira();
    jira.setsResolution = false;
    expect(await run()).toBe(EXIT_ERROR);
    expect(output()).toMatch(/transition to 'Done' set no resolution/);
  });

  it('stops before the first Jira write when the record cannot be written', async () => {
    await writeFile(join(dir, 'nested'), 'a file, not a directory');
    expect(await run()).toBe(EXIT_ERROR);
    expect(jira.writes).toEqual([]);
  });

  it('never prints or records a token, even one Jira echoes back', async () => {
    jira.intercept = (call) =>
      call.path.endsWith('/comment')
        ? new Response(
            `denied ${call.credential} ${Buffer.from(call.credential).toString('base64')}`,
            { status: 403 },
          )
        : undefined;
    expect(await run()).toBe(EXIT_ERROR);
    expect(output()).toContain('[redacted]');
    const everything = output() + (await readFile(out, 'utf8'));
    for (const [name, value] of Object.entries(env)) {
      if (!name.endsWith('TOKEN')) continue;
      expect(everything).not.toContain(value);
      const email = env[name.replace(/(API_)?TOKEN$/, 'EMAIL')];
      expect(everything).not.toContain(Buffer.from(`${email}:${value}`).toString('base64'));
    }
  });

  it('prints the plan under --dry-run without credentials, calls or a record', async () => {
    env = {};
    expect(await run(['--dry-run'])).toBe(EXIT_OK);
    expect(output()).toMatch(/1\. create Epic F-1\n/);
    expect(jira.calls).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  it('logs to the console and stamps the current time when given neither', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const plain = { log: undefined, logError: undefined, now: undefined };
    try {
      const before = Date.now();
      expect(await run([], plain)).toBe(EXIT_OK);
      expect(Date.parse((await record()).loadedAt)).toBeGreaterThanOrEqual(before);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('41 issues and 3 sprints'));
      expect(await run([], plain)).toBe(EXIT_ERROR);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('is not empty'));
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('prints its variables under --help and refuses an unknown flag', async () => {
    expect(await run(['--help'])).toBe(EXIT_OK);
    expect(output()).toContain('JIRA_AUTHOR_P_1_TOKEN');
    expect(await run(['--wipe'])).toBe(EXIT_ERROR);
    expect(output()).toMatch(/--wipe/);
  });
});

describe('JiraClient', () => {
  const client = (fetchImpl: ReturnType<typeof vi.fn>, sleep = vi.fn(async () => {})) => ({
    sleep,
    jira: new JiraClient({
      site: 'https://harbor.example.invalid',
      credential: { email: 'a@example.invalid', token: 'tok' },
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep,
    }),
  });

  it('waits as long as Retry-After says on a 429, then repeats the call', async () => {
    const answers = [
      new Response('slow', { status: 429, headers: { 'Retry-After': '3' } }),
      new Response('{"ok":true}'),
    ];
    const fetchImpl = vi.fn(async () => answers.shift());
    const { jira, sleep } = client(fetchImpl);
    expect(await jira.get('/x')).toEqual({ ok: true });
    expect(sleep.mock.calls).toEqual([[3000]]);
  });

  it('gives up after six 429s and never retries another failure', async () => {
    const limited = vi.fn(async () => new Response('slow', { status: 429 }));
    await expect(client(limited).jira.post('/x', {})).rejects.toMatchObject({ status: 429 });
    expect(limited).toHaveBeenCalledTimes(6);
    const broken = vi.fn(async () => new Response('', { status: 502 }));
    await expect(client(broken).jira.post('/x', {})).rejects.toThrow(
      'Jira answered 502 to POST /x: (empty body)',
    );
    expect(broken).toHaveBeenCalledTimes(1);
  });

  it('reads Retry-After as a date, and doubles the wait without one', () => {
    const now = Date.parse('2027-01-01T00:00:00Z');
    expect(retryDelayMs('Fri, 01 Jan 2027 00:00:05 GMT', 0, now)).toBe(5000);
    expect(retryDelayMs(null, 2, now)).toBe(4000);
    expect(retryDelayMs('soon', 0, now)).toBe(1000);
  });

  it('sleeps and fetches for real when given no stand-ins', async () => {
    const answers = [
      new Response('', { status: 429, headers: { 'Retry-After': '0' } }),
      new Response(null, { status: 204 }),
    ];
    vi.stubGlobal('fetch', async () => answers.shift());
    try {
      const credential = { email: 'a', token: 'b' };
      const jira = new JiraClient({ site: 'https://harbor.example.invalid', credential });
      expect(await jira.put('/x', {})).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('markdownToAdf', () => {
  it('translates every body in the fixture', () => {
    for (const { descriptionMd, comments } of project.items) {
      expect(markdownToAdf(descriptionMd) === null).toBe(descriptionMd === '');
      for (const { body } of comments) expect(markdownToAdf(body)).not.toBeNull();
    }
  });

  it('keeps marks, lists, code, quotes, rules and breaks', () => {
    const source =
      '# T\n\na **b** *c* ~~d~~ [`e`](https://x.example.invalid)\nf  \ng\n\n3. h\n\n- i\n\n> j\n\n---\n\n```ts\nk\n```\n\n```\n```';
    const text = (value: string, ...marks: object[]) =>
      marks.length ? { type: 'text', text: value, marks } : { type: 'text', text: value };
    const paragraph = (...content: object[]) => ({ type: 'paragraph', content });
    const item = (value: string) => ({ type: 'listItem', content: [paragraph(text(value))] });
    expect(markdownToAdf(source)?.content).toEqual([
      { type: 'heading', attrs: { level: 1 }, content: [text('T')] },
      paragraph(
        text('a '),
        text('b', { type: 'strong' }),
        text(' '),
        text('c', { type: 'em' }),
        text(' '),
        text('d', { type: 'strike' }),
        text(' '),
        text('e', { type: 'link', attrs: { href: 'https://x.example.invalid' } }, { type: 'code' }),
        text(' f'),
        { type: 'hardBreak' },
        text('g'),
      ),
      { type: 'orderedList', attrs: { order: 3 }, content: [item('h')] },
      { type: 'bulletList', content: [item('i')] },
      { type: 'blockquote', content: [paragraph(text('j'))] },
      { type: 'rule' },
      { type: 'codeBlock', attrs: { language: 'ts' }, content: [text('k')] },
      { type: 'codeBlock', content: [] },
    ]);
  });

  it('refuses Markdown it cannot express instead of dropping it', () => {
    expect(() => markdownToAdf('![alt](x.png)')).toThrow(/'image'/);
    expect(() => markdownToAdf('| a |\n| - |')).toThrow(/'table'/);
    expect(() => markdownToAdf('- [x] a')).toThrow(/checkbox/);
    expect(() => markdownToAdf('**`a`**')).toThrow(/'strong'/);
  });
});

describe('attachmentBytes', () => {
  it('refuses a type it cannot build and a PNG too small to exist', () => {
    const file = { filename: 'x', byteSize: 10 };
    expect(() => attachmentBytes({ ...file, contentType: 'video/mp4' })).toThrow(/'video\/mp4'/);
    expect(() => attachmentBytes({ ...file, contentType: 'image/png' })).toThrow(/too small/);
  });
});

describe('the repository', () => {
  it('ignores the default record path', () => {
    const args = ['check-ignore', DEFAULT_OUT];
    expect(execFileSync('git', args, { encoding: 'utf8' }).trim()).toBe(DEFAULT_OUT);
  });

  it('keeps the loader away from the importer and the database', async () => {
    const source = 'scripts/import-proof/jira';
    for (const file of await readdir(source)) {
      const imports = (await readFile(join(source, file), 'utf8')).match(/from '[^']+'/g) ?? [];
      expect(imports.join()).not.toMatch(/lib\/(import|db)/);
    }
  });
});
