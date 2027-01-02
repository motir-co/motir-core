import { describe, expect, it, vi } from 'vitest';
import { JiraConnector, adfToText } from '@/lib/import/connectors/jiraConnector';
import { ConnectorConfigError, ConnectorHttpError } from '@/lib/import/connectors/errors';
import type { RetryOptions } from '@/lib/import/connectors/http';

// Unit tests for the Jira connector (MOTIR-940) with an injected fetch stub —
// no real network. Asserts auth, the all-states JQL, token paging, the whole
// comment thread, ADF→text, field mapping, and per-issue resilience.
//
// The stub answers the shapes Jira Cloud serves since it removed
// `/rest/api/3/search`, and answers 410 to that path as Jira does (MOTIR-13862).

const RETRY: RetryOptions = {
  sleep: () => Promise.resolve(),
  random: () => 0,
  maxAttempts: 2,
  baseDelayMs: 1,
};

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function status(code: number): Response {
  return new Response('{}', { status: code });
}

const COUNT_PATH = '/rest/api/3/search/approximate-count';
const SEARCH_PATH = '/rest/api/3/search/jql';

function makeFetch(handler: (url: string, init: RequestInit) => Response): {
  fetchImpl: typeof fetch;
  urls: string[];
  auth: string[];
} {
  const urls: string[] = [];
  const auth: string[] = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init: RequestInit) => {
    urls.push(String(url));
    auth.push(String((init.headers as Record<string, string>)?.Authorization ?? ''));
    if (new URL(String(url)).pathname === '/rest/api/3/search') return status(410);
    return handler(String(url), init);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, urls, auth };
}

function connector(fetchImpl: typeof fetch, overrides = {}) {
  return new JiraConnector({
    baseUrl: 'https://acme.atlassian.net',
    apiToken: 'tok',
    email: 'me@acme.com',
    projectKey: 'ENG',
    fetchImpl,
    retry: RETRY,
    ...overrides,
  });
}

const adfDoc = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hello world' }] }],
};

function jiraIssue(key: string, extra = {}) {
  return {
    key,
    fields: {
      summary: `Summary ${key}`,
      description: adfDoc,
      issuetype: { name: 'Bug' },
      status: { name: 'Done' },
      priority: { name: 'High' },
      assignee: { emailAddress: 'dev@acme.com', displayName: 'Dev' },
      reporter: { emailAddress: 'pm@acme.com', displayName: 'PM' },
      labels: ['backend', 'urgent'],
      parent: { key: 'ENG-1' },
      issuelinks: [{ type: { name: 'Blocks' }, outwardIssue: { key: 'ENG-2' } }],
      created: '2026-01-01T00:00:00.000Z',
      resolutiondate: '2026-02-01T00:00:00.000Z',
      comment: {
        comments: [
          {
            author: { emailAddress: 'x@acme.com', displayName: 'X' },
            body: adfDoc,
            created: '2026-01-05T00:00:00.000Z',
          },
        ],
      },
      attachment: [
        { filename: 'log.txt', content: 'https://acme/att/1', mimeType: 'text/plain', size: 42 },
      ],
      ...extra,
    },
  };
}

describe('adfToText', () => {
  it('flattens an ADF doc to plain text', () => {
    expect(adfToText(adfDoc)).toBe('Hello world');
  });
  it('passes a plain string through and null on empty', () => {
    expect(adfToText('hi')).toBe('hi');
    expect(adfToText(null)).toBeNull();
    expect(adfToText({ type: 'doc', content: [] })).toBeNull();
  });
});

describe('JiraConnector — construction', () => {
  it('requires baseUrl + apiToken', () => {
    expect(() => new JiraConnector({ baseUrl: '', apiToken: 't' })).toThrow(ConnectorConfigError);
    expect(() => new JiraConnector({ baseUrl: 'https://x', apiToken: '' })).toThrow(
      ConnectorConfigError,
    );
  });
});

describe('JiraConnector.connect', () => {
  it('validates via /myself and returns the project ref + the approximate count', async () => {
    let countRequest: RequestInit | undefined;
    const { fetchImpl, urls, auth } = makeFetch((url, init) => {
      if (url.endsWith(COUNT_PATH)) {
        countRequest = init;
        return json({ count: 7 });
      }
      return json({ accountId: 'a1' });
    });
    const r = await connector(fetchImpl).connect();
    expect(r).toEqual({ source: 'jira', sourceRef: 'ENG', issueCount: 7 });
    expect(urls.some((u) => u.includes('/rest/api/3/myself'))).toBe(true);
    expect(countRequest?.method).toBe('POST');
    expect(new Headers(countRequest?.headers).get('content-type')).toBe('application/json');
    expect(JSON.parse(String(countRequest?.body))).toEqual({
      jql: 'project = "ENG" ORDER BY created ASC',
    });
    // Basic auth from email:token, on the count too.
    expect(auth).toHaveLength(2);
    expect(auth[0]).toMatch(/^Basic /);
    expect(auth[1]).toBe(auth[0]);
  });

  it('reports the count as unknown when Jira answers none', async () => {
    const { fetchImpl } = makeFetch(() => json({}));
    expect((await connector(fetchImpl).connect()).issueCount).toBeNull();
  });

  it('fails when Jira refuses the query', async () => {
    const { fetchImpl } = makeFetch((url) => (url.endsWith(COUNT_PATH) ? status(400) : json({})));
    await expect(connector(fetchImpl).connect()).rejects.toBeInstanceOf(ConnectorHttpError);
  });

  it('uses Bearer auth when no email is set', async () => {
    const { fetchImpl, auth } = makeFetch((url) =>
      json(url.endsWith(COUNT_PATH) ? { count: 0 } : {}),
    );
    await connector(fetchImpl, { email: undefined }).connect();
    expect(auth[0]).toMatch(/^Bearer tok$/);
  });
});

describe('JiraConnector.listIssues', () => {
  it('queries all states (no status clause) and maps a Jira issue', async () => {
    const { fetchImpl, urls } = makeFetch(() =>
      json({ isLast: true, issues: [jiraIssue('ENG-10')] }),
    );
    const page = await connector(fetchImpl).listIssues();
    expect(new URL(urls[0]!).pathname).toBe(SEARCH_PATH);
    const searchUrl = decodeURIComponent(urls[0]!);
    expect(searchUrl).toContain('project = "ENG"');
    expect(searchUrl).not.toMatch(/status\s*=/i); // never an open-only filter
    expect(searchUrl).toContain('ORDER BY created ASC');
    expect(page.issues[0]).toMatchObject({
      externalId: 'ENG-10',
      title: 'Summary ENG-10',
      descriptionMd: 'Hello world',
      type: 'Bug',
      status: 'Done',
      priority: 'High',
      assigneeEmail: 'dev@acme.com',
      reporterEmail: 'pm@acme.com',
      labels: ['backend', 'urgent'],
      parentExternalId: 'ENG-1',
      closedAt: '2026-02-01T00:00:00.000Z',
    });
    expect(page.issues[0]!.links).toEqual([{ type: 'Blocks', targetExternalId: 'ENG-2' }]);
    expect(page.issues[0]!.comments[0]).toMatchObject({
      authorEmail: 'x@acme.com',
      body: 'Hello world',
    });
    expect(page.issues[0]!.attachments[0]).toMatchObject({ filename: 'log.txt', byteSize: 42 });
  });

  it('pages by nextPageToken and stops at isLast', async () => {
    // A real token is base64: its `+`, `/` and `=` must survive the query string.
    const token = 'Ckxj+cmVh/dGVk==';
    const { fetchImpl, urls } = makeFetch((url) => {
      const sent = new URL(url).searchParams.get('nextPageToken');
      return sent === token
        ? json({ isLast: true, issues: [jiraIssue('ENG-2')] })
        : json({
            isLast: false,
            nextPageToken: token,
            issues: [jiraIssue('ENG-0'), jiraIssue('ENG-1')],
          });
    });
    const c = connector(fetchImpl, { pageSize: 2 });
    const p1 = await c.listIssues();
    expect(p1.issues.map((i) => i.externalId)).toEqual(['ENG-0', 'ENG-1']);
    expect(p1.nextCursor).toBe(token);
    const p2 = await c.listIssues(p1.nextCursor);
    expect(p2.issues.map((i) => i.externalId)).toEqual(['ENG-2']);
    expect(p2.nextCursor).toBeNull();
    expect(urls.map((u) => new URL(u).searchParams.get('maxResults'))).toEqual(['2', '2']);
    expect(urls.some((u) => u.includes('startAt'))).toBe(false);
  });

  it('ends on an empty answer with no token', async () => {
    const { fetchImpl } = makeFetch(() => json({}));
    expect(await connector(fetchImpl).listIssues()).toEqual({
      issues: [],
      errors: [],
      nextCursor: null,
    });
  });

  it('bounds the whole-instance query, which Jira refuses unbounded', async () => {
    const { fetchImpl, urls } = makeFetch(() => json({ isLast: true, issues: [] }));
    await connector(fetchImpl, { projectKey: undefined }).listIssues();
    expect(new URL(urls[0]!).searchParams.get('jql')).toBe(
      'project is not EMPTY ORDER BY created ASC',
    );
  });

  it('sends an explicit JQL as it is', async () => {
    const { fetchImpl, urls } = makeFetch(() => json({ isLast: true, issues: [] }));
    await connector(fetchImpl, { jql: 'labels = "a&b"' }).listIssues();
    expect(new URL(urls[0]!).searchParams.get('jql')).toBe('labels = "a&b"');
  });

  it('collects a per-issue error without aborting the page', async () => {
    // `issuelinks` as a non-array makes the map throw inside mapIssue — a
    // JSON-serialisable malformed shape (a throwing getter would break the stub).
    const bad = { key: 'ENG-9', fields: { summary: 'x', issuelinks: 5 } };
    const { fetchImpl } = makeFetch(() =>
      json({ isLast: true, issues: [jiraIssue('ENG-1'), bad] }),
    );
    const page = await connector(fetchImpl).listIssues();
    expect(page.issues).toHaveLength(1);
    expect(page.errors[0]).toMatchObject({ externalId: 'ENG-9' });
  });
});

describe('JiraConnector — an issue with more comments than the search embeds', () => {
  const TOTAL = 130;
  const all = Array.from({ length: TOTAL }, (_, i) => ({
    author: { displayName: `Author ${i}` },
    body: `comment ${i}`,
    created: '2026-01-05T00:00:00.000Z',
  }));
  // What Jira embeds: the latest 20, beside the real total.
  const long = jiraIssue('ENG-7', { comment: { comments: all.slice(-20), total: TOTAL } });
  const search = () => json({ isLast: true, issues: [jiraIssue('ENG-1'), long] });

  it('reads the whole thread from the issue, oldest first', async () => {
    const { fetchImpl, urls } = makeFetch((url) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === SEARCH_PATH) return search();
      expect(pathname).toBe('/rest/api/3/issue/ENG-7/comment');
      const startAt = Number(searchParams.get('startAt'));
      return json({ total: TOTAL, comments: all.slice(startAt, startAt + 100) });
    });
    const page = await connector(fetchImpl).listIssues();
    expect(page.errors).toEqual([]);
    expect(page.issues[1]!.title).toBe('Summary ENG-7');
    expect(page.issues[1]!.comments.map((c) => c.body)).toEqual(all.map((c) => c.body));
    // One search and two comment pages; the short thread of ENG-1 costs nothing.
    expect(urls).toHaveLength(3);
  });

  it('stops when a comment page comes back empty', async () => {
    const { fetchImpl, urls } = makeFetch((url) =>
      new URL(url).pathname === SEARCH_PATH ? search() : json({ total: TOTAL }),
    );
    const page = await connector(fetchImpl).listIssues();
    expect(page.issues[1]!.comments).toEqual([]);
    expect(urls).toHaveLength(2);
  });

  it('reports the issue as an error when its comments cannot be read', async () => {
    const { fetchImpl } = makeFetch((url) =>
      new URL(url).pathname === SEARCH_PATH ? search() : status(404),
    );
    const page = await connector(fetchImpl).listIssues();
    expect(page.issues.map((i) => i.externalId)).toEqual(['ENG-1']);
    expect(page.errors).toEqual([{ externalId: 'ENG-7', message: expect.stringContaining('404') }]);
  });

  it('reads no comments when they are switched off', async () => {
    const { fetchImpl, urls } = makeFetch(search);
    const page = await connector(fetchImpl, { includeComments: false }).listIssues();
    expect(page.issues[1]!.comments).toEqual([]);
    expect(urls).toHaveLength(1);
  });
});
