import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// THE CODE-GRAPH WAKE (MOTIR-12664). By default the REAL hold runs: no wake map is
// set here, so every service is not configured and a read behaves exactly as it
// did before the wake existed. The wake's own cases swap `wake.impl` for a fake,
// and every call is recorded with how many motir-ai reads had been made by then.
const wake = vi.hoisted(() => ({
  impl: null as null | ((trigger: string, services: readonly string[]) => Promise<void>),
  calls: [] as { trigger: string; services: readonly string[]; readsBefore: number }[],
  readsSoFar: (): number => 0,
}));
vi.mock('@/lib/services/serviceWakeHoldService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/serviceWakeHoldService')>();
  return {
    ...actual,
    wakeAndHold: (
      trigger: string,
      services: Parameters<typeof actual.wakeAndHold>[1],
      deps?: Parameters<typeof actual.wakeAndHold>[2],
    ) => {
      wake.calls.push({ trigger, services, readsBefore: wake.readsSoFar() });
      return wake.impl ? wake.impl(trigger, services) : actual.wakeAndHold(trigger, services, deps);
    },
  };
});
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { db } from '@/lib/db';
import { buildMcpServer, MCP_TOOL_NAMES } from '@/lib/mcp/registry';
import { TOOL_PERMISSIONS } from '@/lib/mcp/toolPermissions';
import { TOOL_SCOPES } from '@/lib/mcp/scopes';
import { TOOL_ANNOTATIONS } from '@/lib/mcp/toolAnnotations';
import { EXEMPT_TOOLS } from '@/lib/mcp/payloads/exemptions';
import { isBillableTool } from '@/lib/mcp/rateLimitGate';
import { PERMISSION_NOT_GRANTED_CODE } from '@/lib/mcp/permissionGate';
import {
  CODE_CALLEES_TOOL_NAME,
  CODE_CALLERS_TOOL_NAME,
  CODE_EXPLORE_TOOL_NAME,
  CODE_GREP_TOOL_NAME,
  CODE_SEARCH_TOOL_NAME,
} from '@/lib/mcp/tools/codeGraphRead';
import {
  CODE_GRAPH_READ_WAKE_TRIGGER,
  MOTIR_AI_REQUEST_TIMEOUT_MS,
  MOTIR_AI_WAKE_TRIGGER,
  readCodeGraph,
} from '@/lib/ai/motirAiClient';
import { MotirAiCodeGraphStartingError, MotirAiUnavailableError } from '@/lib/ai/errors';
import { ServiceStartingError } from '@/lib/serviceWake/errors';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { _resetChangedFilesCache } from '@/lib/services/repoChangesService';
import { codeGraphReadDriftService } from '@/lib/services/codeGraphReadDriftService';
import { getGitProvider } from '@/lib/git';
import type { ChangedFilesResult } from '@/lib/git/types';
import { GRANTABLE_PERMISSIONS } from '@/lib/tokens/grant';
import type { PermissionKey } from '@/lib/permissions/catalog';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { makeWorkItemFixture } from '../fixtures';
import { linkAllWorkspaceReposIntoProject } from '../fixtures/codeContextFixtures';
import type { WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// `code_explore` / `code_search` (Story MOTIR-7858 · Subtask MOTIR-7862) over real
// Postgres. motir-ai's `POST /v1/code-graph/read` is stubbed at the `fetch` the
// client's `aiFetch` calls — the one boundary seam; the workspace, project,
// repository set, code-context facts and every permission decision are the real
// path. One case per service branch, and the calls the stub saw are how "the
// route was not called" and "what crossed the boundary" are asserted.

const AI_URL = 'http://motir-ai.test';
const SERVICE_TOKEN = 'svc-token-7862';
const OWNER = 'moooon-B-V';
// The project's set, in the order its link positions give it.
const SET = [`${OWNER}/motir-ai`, `${OWNER}/motir-core`];

interface AiCall {
  url: string;
  auth: string | null;
  body: {
    coreWorkspaceId: string;
    coreProjectId: string;
    tool: string;
    repoRefs: string[];
    args: Record<string, unknown>;
  };
}
const aiCalls: AiCall[] = [];
let aiReply: (init?: RequestInit) => Response | Promise<Response>;
// motir-ai's static `GET /health`, which the read probes only when it timed out
// (MOTIR-12460); counted apart from the read calls above.
let healthReply: () => Response | Promise<Response>;
let healthCalls = 0;
const okText = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

async function connectClient(
  ctx: ServiceContext,
  grant?: readonly PermissionKey[],
): Promise<Client> {
  const server = grant
    ? buildMcpServer(
        () => ctx,
        () => [...grant],
      )
    : buildMcpServer(() => ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'code-graph-read-test', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

async function callTool(
  name: string,
  ctx: ServiceContext,
  args: Record<string, unknown>,
  grant?: readonly PermissionKey[],
): Promise<CallToolResult> {
  const client = await connectClient(ctx, grant);
  try {
    return (await client.callTool({ name, arguments: args })) as CallToolResult;
  } finally {
    await client.close();
  }
}

function dtoOf(res: CallToolResult): Record<string, unknown> {
  expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
  return res.structuredContent as Record<string, unknown>;
}
const summaryOf = (r: CallToolResult) => (r.content[0] as { text: string }).text;

/** Two realized repositories — moooon-B-V/motir-core and moooon-B-V/motir-ai. */
async function seedRepoSet(fx: WorkItemFixture): Promise<void> {
  await githubInstallationService.persistInstallation({
    workspaceId: fx.workspaceId,
    installation: {
      installationId: `inst-${fx.workspaceId}`,
      accountLogin: OWNER,
      accountType: 'Organization',
    },
    repos: ['motir-core', 'motir-ai'].map((name) => ({
      providerRepoId: `repo-${name}-${fx.workspaceId}`,
      owner: OWNER,
      name,
      defaultBranch: 'main',
      archived: false,
    })),
  });
  await linkAllWorkspaceReposIntoProject({ ...fx.ctx, projectId: fx.projectId });
}

let fx: WorkItemFixture;

beforeEach(async () => {
  await truncateAuthTables();
  aiCalls.length = 0;
  wake.impl = null;
  wake.calls.length = 0;
  wake.readsSoFar = () => aiCalls.length;
  aiReply = () => okText({ state: 'ok', text: 'unset' });
  healthReply = () => okText({ status: 'ok' });
  healthCalls = 0;
  vi.stubEnv('MOTIR_AI_URL', AI_URL);
  vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', SERVICE_TOKEN);
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (new URL(url).origin !== AI_URL) return realFetch(input, init);
    if (new URL(url).pathname === '/health') {
      healthCalls += 1;
      return healthReply();
    }
    const headers = (init?.headers ?? {}) as Record<string, string>;
    aiCalls.push({
      url,
      auth: headers['Authorization'] ?? null,
      body: JSON.parse(String(init?.body)) as AiCall['body'],
    });
    return aiReply(init);
  });
  fx = await makeWorkItemFixture();
  await seedRepoSet(fx);
  _resetChangedFilesCache();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await db.$disconnect();
  await adminDb.$disconnect();
});

describe('code_explore / code_search / code_grep — registered and permissioned', () => {
  it('tools/list names all three, read-only and closed-world; every declaration home carries them', async () => {
    const client = await connectClient(fx.ctx);
    const { tools } = await client.listTools();
    await client.close();
    for (const name of [CODE_EXPLORE_TOOL_NAME, CODE_SEARCH_TOOL_NAME, CODE_GREP_TOOL_NAME]) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, `${name} is not registered`).toBeTruthy();
      expect(tool!.annotations?.readOnlyHint).toBe(true);
      expect(tool!.annotations?.openWorldHint).toBe(false);
      expect(MCP_TOOL_NAMES).toContain(name);
      expect(TOOL_PERMISSIONS[name as keyof typeof TOOL_PERMISSIONS]).toBe('ai:plan');
      expect(TOOL_SCOPES[name as keyof typeof TOOL_SCOPES]).toBe('read');
      expect(TOOL_ANNOTATIONS[name as keyof typeof TOOL_ANNOTATIONS].readOnlyHint).toBe(true);
      expect(EXEMPT_TOOLS).toHaveProperty(name);
      // A read starts no model job, so it spends no AI rate budget.
      expect(isBillableTool(name)).toBe(false);
    }
    const search = tools.find((t) => t.name === CODE_SEARCH_TOOL_NAME)!;
    expect(Object.keys(search.inputSchema.properties ?? {}).sort()).toEqual(
      ['cursor', 'limit', 'projectKey', 'query', 'repo'].sort(),
    );
    const grep = tools.find((t) => t.name === CODE_GREP_TOOL_NAME)!;
    expect(Object.keys(grep.inputSchema.properties ?? {}).sort()).toEqual(
      [
        'caseInsensitive',
        'cursor',
        'limit',
        'path',
        'pattern',
        'projectKey',
        'regex',
        'repo',
      ].sort(),
    );
    expect(grep.inputSchema.required).toEqual(['projectKey', 'pattern']);
  });

  it('a token whose grant lacks ai:plan is refused at the door for all three, before any ai call', async () => {
    for (const name of [CODE_EXPLORE_TOOL_NAME, CODE_SEARCH_TOOL_NAME, CODE_GREP_TOOL_NAME]) {
      const denied = await callTool(
        name,
        fx.ctx,
        name === CODE_GREP_TOOL_NAME
          ? { projectKey: fx.projectIdentifier, pattern: 'readFile' }
          : { projectKey: fx.projectIdentifier, query: 'readFile' },
        GRANTABLE_PERMISSIONS.filter((k) => k !== 'ai:plan'),
      );
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toContain(PERMISSION_NOT_GRANTED_CODE);
    }
    expect(aiCalls).toEqual([]);
  });

  it('a key from another workspace reads as not-found, before any ai call', async () => {
    const other = await makeWorkItemFixture({ name: 'Other', identifier: 'OTHR' });
    await seedRepoSet(other);
    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: other.projectIdentifier,
      query: 'readFile',
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain('PROJECT_NOT_FOUND');
    expect(aiCalls).toEqual([]);
  });
});

describe('code_explore / code_search — the read', () => {
  const PAGED =
    '12 symbols (page 1 of 2):\n[1] readFile · function · lib/services/repoFileReadService.ts:94\n' +
    '— page 1 of 2 · next: cursor: "moooon-B-V/motir-core::c1"';

  it('code_explore passes the route’s text through BYTE-EQUAL, sending the whole set and no credential', async () => {
    aiReply = () => okText({ state: 'ok', text: PAGED });
    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'readFile',
    });
    expect(dtoOf(res)).toEqual({ state: 'ok', text: PAGED, commits: [] });
    expect(summaryOf(res)).toBe(PAGED);

    expect(aiCalls).toHaveLength(1);
    const [call] = aiCalls;
    expect(call!.url).toBe(`${AI_URL}/v1/code-graph/read`);
    expect(call!.auth).toBe(`Bearer ${SERVICE_TOKEN}`);
    expect(call!.body).toEqual({
      coreWorkspaceId: fx.workspaceId,
      coreProjectId: fx.projectId,
      tool: 'code_explore',
      repoRefs: SET,
      args: { query: 'readFile' },
    });
  });

  it('code_search forwards tool, limit and cursor', async () => {
    aiReply = () => okText({ state: 'ok', text: 'page 2 of 2' });
    const res = await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'readFile',
      limit: 5,
      cursor: 'moooon-B-V/motir-core::c1',
    });
    expect(dtoOf(res)).toEqual({ state: 'ok', text: 'page 2 of 2', commits: [] });
    expect(aiCalls[0]!.body).toMatchObject({
      tool: 'code_search',
      args: { query: 'readFile', limit: 5, cursor: 'moooon-B-V/motir-core::c1' },
    });
  });

  it('a bare-name or owner/name repo is sent as args.repos: [owner/name]', async () => {
    aiReply = () => okText({ state: 'ok', text: 'x' });
    for (const repo of ['motir-core', 'MOOOON-B-V/Motir-Core']) {
      await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
        projectKey: fx.projectIdentifier,
        query: 'q',
        repo,
      });
    }
    expect(aiCalls.map((c) => c.body.args['repos'])).toEqual([
      [`${OWNER}/motir-core`],
      [`${OWNER}/motir-core`],
    ]);
    expect(aiCalls.every((c) => c.body.repoRefs.length === 2)).toBe(true);
  });

  it('an unknown repo is repo_not_in_set with the set, and motir-ai is never called', async () => {
    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
      repo: 'someone/else',
    });
    expect(dtoOf(res)).toEqual({
      state: 'repo_not_in_set',
      repo: 'someone/else',
      available: SET,
    });
    expect(aiCalls).toEqual([]);
  });

  it('a project with no realized repository is no_repositories, and motir-ai is never called', async () => {
    const bare = await makeWorkItemFixture({ name: 'Bare', identifier: 'BARE' });
    const res = await callTool(CODE_SEARCH_TOOL_NAME, bare.ctx, {
      projectKey: bare.projectIdentifier,
      query: 'q',
    });
    expect(dtoOf(res)).toEqual({ state: 'no_repositories' });
    expect(aiCalls).toEqual([]);
  });

  it('not_indexed is enriched with core’s index state and commits behind', async () => {
    await adminDb.githubRepo.updateMany({
      where: { workspaceId: fx.workspaceId, name: 'motir-ai' },
      data: {
        indexedHeadSha: 'aaa111',
        defaultBranchHeadSha: 'bbb222',
        commitsBehind: 12,
        commitsBehindBaseSha: 'aaa111',
        commitsBehindHeadSha: 'bbb222',
      },
    });
    aiReply = () => okText({ state: 'not_indexed', repoRef: `${OWNER}/motir-ai` });
    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
      repo: 'motir-ai',
    });
    const dto = dtoOf(res);
    expect(dto).toMatchObject({
      state: 'not_indexed',
      repoRef: `${OWNER}/motir-ai`,
      commitsBehind: 12,
      refreshFailing: false,
    });
    expect(typeof dto['indexState']).toBe('string');
    expect(summaryOf(res)).toContain('12 commits behind');
    expect(summaryOf(res)).toContain('read_file');
  });

  it.each([
    [{ state: 'no_graph' }, { state: 'no_graph' }],
    [{ state: 'stale_cursor' }, { state: 'stale_cursor' }],
    [{ state: 'invalid_cursor' }, { state: 'invalid_cursor' }],
    [
      { state: 'graph_unavailable', reason: 'hydrate_failed' },
      { state: 'graph_unavailable', reason: 'hydrate_failed' },
    ],
    [
      { state: 'repo_not_in_set', repoRef: 'x/y' },
      {
        state: 'repo_not_in_set',
        repo: 'x/y',
        available: SET,
      },
    ],
  ])('route state %j comes back named: %j', async (route, expected) => {
    aiReply = () => okText(route);
    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });
    expect(dtoOf(res)).toEqual(expected);
  });

  it('a route 5xx, an unreachable motir-ai and an unconfigured AI service are graph_unavailable', async () => {
    aiReply = () =>
      new Response(JSON.stringify({ code: 'internal_error', status: 500, title: 'boom' }), {
        status: 500,
        headers: { 'content-type': 'application/problem+json' },
      });
    const fiveHundred = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });
    expect(dtoOf(fiveHundred)).toEqual({ state: 'graph_unavailable', reason: 'ai_unreachable' });

    aiReply = () => {
      throw new TypeError('fetch failed');
    };
    const thrown = await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });
    expect(dtoOf(thrown)).toEqual({ state: 'graph_unavailable', reason: 'ai_unreachable' });

    vi.stubEnv('MOTIR_AI_SERVICE_TOKEN', '');
    const unconfigured = await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });
    expect(dtoOf(unconfigured)).toEqual({
      state: 'graph_unavailable',
      reason: 'ai_not_configured',
    });
  });

  // MOTIR-12460. motir-ai waits out a code-graph outage for up to 180 s, far past
  // core's 30 s deadline, so the outage reached core as a timeout and read
  // `ai_unreachable` while motir-ai was healthy. These drive the real timer.
  describe('the reason names the service that failed (MOTIR-12460)', () => {
    /** A read motir-ai never answers: it settles only when core's own deadline aborts it. */
    const hangUntilAborted = (init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason ?? new Error('aborted')),
        );
      });

    /** Run one read whose motir-ai call hangs, and fire core's deadline once it is in flight. */
    async function readPastTheDeadline(): Promise<CallToolResult> {
      aiReply = hangUntilAborted;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      try {
        const pending = callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
          projectKey: fx.projectIdentifier,
          query: 'q',
        });
        await vi.waitFor(() => expect(aiCalls).toHaveLength(1), { timeout: 10_000 });
        await vi.advanceTimersByTimeAsync(MOTIR_AI_REQUEST_TIMEOUT_MS);
        return await pending;
      } finally {
        vi.useRealTimers();
      }
    }

    it('a read that outlasts the deadline while motir-ai is healthy is codegraph_timeout', async () => {
      const res = await readPastTheDeadline();
      expect(dtoOf(res)).toEqual({ state: 'graph_unavailable', reason: 'codegraph_timeout' });
      expect(healthCalls).toBe(1);
    });

    it('a timeout with motir-ai draining (its /health 503) is ai_unreachable', async () => {
      healthReply = () => new Response(JSON.stringify({ status: 'draining' }), { status: 503 });
      const res = await readPastTheDeadline();
      expect(dtoOf(res)).toEqual({ state: 'graph_unavailable', reason: 'ai_unreachable' });
      expect(healthCalls).toBe(1);
    });

    it('a timeout with motir-ai not answering at all is ai_unreachable', async () => {
      healthReply = () => {
        throw new TypeError('fetch failed');
      };
      const res = await readPastTheDeadline();
      expect(dtoOf(res)).toEqual({ state: 'graph_unavailable', reason: 'ai_unreachable' });
      expect(healthCalls).toBe(1);
    });

    it('motir-ai’s 503 codegraph_unavailable is codegraph_unavailable, with no health probe', async () => {
      aiReply = () =>
        new Response(
          JSON.stringify({
            code: 'codegraph_unavailable',
            status: 503,
            title: 'Code graph unavailable',
          }),
          { status: 503, headers: { 'content-type': 'application/problem+json' } },
        );
      const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
        projectKey: fx.projectIdentifier,
        query: 'q',
      });
      expect(dtoOf(res)).toEqual({ state: 'graph_unavailable', reason: 'codegraph_unavailable' });
      expect(healthCalls).toBe(0);
    });

    it('a refused connection and a 5xx stay ai_unreachable, with no health probe', async () => {
      aiReply = () => {
        throw new TypeError('fetch failed');
      };
      const thrown = await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
        projectKey: fx.projectIdentifier,
        query: 'q',
      });
      expect(dtoOf(thrown)).toEqual({ state: 'graph_unavailable', reason: 'ai_unreachable' });
      expect(healthCalls).toBe(0);
    });
  });

  it('a route without this door (404 on an older motir-ai) is graph_unavailable ai_error', async () => {
    aiReply = () =>
      new Response(JSON.stringify({ code: 'not_found', status: 404, title: 'Not Found' }), {
        status: 404,
      });
    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });
    expect(dtoOf(res)).toEqual({ state: 'graph_unavailable', reason: 'ai_error' });
  });

  it('a request motir-ai rejects as malformed stays an ERROR, never a soft state', async () => {
    aiReply = () =>
      new Response(
        JSON.stringify({ code: 'validation_error', status: 400, title: 'Bad', detail: 'bad args' }),
        { status: 400 },
      );
    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain('MOTIR_AI_BAD_REQUEST');
  });
});

describe('code_grep — the file-contents search (MOTIR-10066)', () => {
  // The executor's own text, as motir-ai renders it: the commit searched and the
  // files under the path filter that were NOT searched travel inside `ok.text`.
  const GREP =
    '2 matching lines in 2 files · searched 41 files at commit 3f2a9c1:\n' +
    'lib/billing/plans.ts:12: const COPY = "Standard, Pro, Max or Enterprise";\n' +
    'lib/billing/plans.json:4:   "tiers": "Standard, Pro, Max or Enterprise"\n' +
    'Not searched — 2 files under lib/billing/: lib/billing/logo.png (binary), ' +
    'lib/billing/seed.sql (over the 1 MiB cap). Read them with read_file before calling a list complete.';

  it('forwards pattern, regex, caseInsensitive, path, repo and limit, and passes the text through byte-equal', async () => {
    aiReply = () => okText({ state: 'ok', text: GREP });
    const res = await callTool(CODE_GREP_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      pattern: 'Standard, Pro, Max or Enterprise',
      regex: false,
      caseInsensitive: true,
      path: 'lib/billing/',
      repo: 'motir-core',
      limit: 20,
    });
    expect(dtoOf(res)).toEqual({ state: 'ok', text: GREP, commits: [] });
    expect(summaryOf(res)).toBe(GREP);
    // AC4: the answer names the indexed commit and the skipped files under its path.
    expect(summaryOf(res)).toContain('at commit 3f2a9c1');
    expect(summaryOf(res)).toContain('lib/billing/logo.png (binary)');
    expect(summaryOf(res)).toContain('lib/billing/seed.sql (over the 1 MiB cap)');

    expect(aiCalls).toHaveLength(1);
    expect(aiCalls[0]!.body).toEqual({
      coreWorkspaceId: fx.workspaceId,
      coreProjectId: fx.projectId,
      tool: 'code_grep',
      repoRefs: SET,
      args: {
        pattern: 'Standard, Pro, Max or Enterprise',
        regex: false,
        caseInsensitive: true,
        path: 'lib/billing/',
        repos: [`${OWNER}/motir-core`],
        limit: 20,
      },
    });
    expect(aiCalls[0]!.body.args).not.toHaveProperty('query');
  });

  it('a pattern is sent untrimmed, and a regex with only the required arguments', async () => {
    aiReply = () => okText({ state: 'ok', text: 'x' });
    await callTool(CODE_GREP_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      pattern: ' Max ',
    });
    await callTool(CODE_GREP_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      pattern: '(a+)+$',
      regex: true,
    });
    expect(aiCalls.map((c) => c.body.args)).toEqual([
      { pattern: ' Max ' },
      { pattern: '(a+)+$', regex: true },
    ]);
  });

  it('content_not_indexed is NOT an empty match: enriched with commits behind, and says so', async () => {
    await adminDb.githubRepo.updateMany({
      where: { workspaceId: fx.workspaceId, name: 'motir-ai' },
      data: {
        indexedHeadSha: 'aaa111',
        defaultBranchHeadSha: 'bbb222',
        commitsBehind: 3,
        commitsBehindBaseSha: 'aaa111',
        commitsBehindHeadSha: 'bbb222',
      },
    });
    aiReply = () => okText({ state: 'content_not_indexed', repoRef: `${OWNER}/motir-ai` });
    const res = await callTool(CODE_GREP_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      pattern: 'Enterprise',
      repo: 'motir-ai',
    });
    const dto = dtoOf(res);
    expect(dto).toMatchObject({
      state: 'content_not_indexed',
      repoRef: `${OWNER}/motir-ai`,
      commitsBehind: 3,
    });
    expect(typeof dto['indexState']).toBe('string');
    const summary = summaryOf(res);
    expect(summary).toContain(`${OWNER}/motir-ai's file contents are not indexed yet`);
    expect(summary).toContain('3 commits behind');
    expect(summary).toContain('NOT an empty match');
    expect(summary).toContain('read_file');
  });

  it('content_not_indexed for a repo core has no row for carries null facts', async () => {
    aiReply = () => okText({ state: 'content_not_indexed', repoRef: 'x/unknown' });
    const res = await callTool(CODE_GREP_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      pattern: 'Enterprise',
    });
    expect(dtoOf(res)).toEqual({
      state: 'content_not_indexed',
      repoRef: 'x/unknown',
      indexState: null,
      commitsBehind: null,
    });
    expect(summaryOf(res)).toBe(
      "x/unknown's file contents are not indexed yet: its graph was built before contents were stored, so this is NOT an empty match. Its next index run stores them; until then read its files with `read_file`.",
    );
  });

  it('an empty pattern is refused by the schema, before any ai call', async () => {
    const res = await callTool(CODE_GREP_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      pattern: '',
    });
    expect(res.isError).toBe(true);
    expect(aiCalls).toEqual([]);
  });
});

describe('the DRIFT a read carries when the graph trails the default branch (MOTIR-10094)', () => {
  // The fixture repository: its graph was built at INDEXED, and ONE commit later the
  // default branch is at HEAD — the commit that ADDED `chooseInTx` in
  // `lib/services/fleetShardAdmissionService.ts`. The graph therefore cannot find it.
  const INDEXED = '8b23b07a1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f';
  const HEAD = '300f5bfa1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f';
  const ADDED = 'lib/services/fleetShardAdmissionService.ts';
  const CORE = `${OWNER}/motir-core`;

  async function behindByOne(name = 'motir-core'): Promise<void> {
    await adminDb.githubRepo.updateMany({
      where: { workspaceId: fx.workspaceId, name },
      data: {
        indexedHeadSha: INDEXED,
        defaultBranchHeadSha: HEAD,
        commitsBehind: 1,
        commitsBehindBaseSha: INDEXED,
        commitsBehindHeadSha: HEAD,
      },
    });
  }

  /** The REAL registered provider's compare, replaced — the object the service is handed. */
  function stubCompare(answer: (base: string, head: string) => ChangedFilesResult) {
    const github = getGitProvider('github');
    return vi
      .spyOn(github, 'listChangedFiles')
      .mockImplementation(async (_inst, _owner, _name, base, head) => answer(base, head));
  }
  const listed = (paths: string[], truncated = false): ChangedFilesResult => ({
    outcome: 'ok',
    base: INDEXED,
    head: HEAD,
    files: paths.map((path) => ({ path, status: 'modified' as const })),
    truncated,
    baseSha: INDEXED,
    headSha: HEAD,
  });

  it('AC1 — code_search for a symbol the one missing commit added: no match, commitsBehind 1, and the file in changedPaths', async () => {
    await behindByOne();
    const compare = stubCompare(() => listed([ADDED, 'lib/fleet/containerSize.ts']));
    aiReply = () => okText({ state: 'ok', text: 'No symbols found.' });

    const res = await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'chooseInTx',
      repo: 'motir-core',
    });
    const dto = dtoOf(res);
    expect(dto['state']).toBe('ok');
    expect(dto['text']).toBe('No symbols found.');
    expect(dto['drift']).toEqual([
      {
        repoRef: CORE,
        indexedSha: INDEXED,
        defaultHead: HEAD,
        commitsBehind: 1,
        changedPaths: [ADDED, 'lib/fleet/containerSize.ts'],
        changedPathsTruncated: false,
        changedPathsUnavailable: null,
        // `chooseInTx` → `choose`, which no changed path names: a lead, not a bound.
        changedPathsInQueryArea: [],
      },
    ]);
    // The compare is the graph's commit against the head, on the stored coordinates.
    expect(compare).toHaveBeenCalledTimes(1);
    expect(compare.mock.calls[0]!.slice(1)).toEqual([OWNER, 'motir-core', INDEXED, HEAD]);

    // The text an agent reads: the executor's bytes FIRST and untouched, then the note.
    const summary = summaryOf(res);
    expect(summary.startsWith('No symbols found.\n\n')).toBe(true);
    expect(summary).toContain('THE GRAPH IS BEHIND THE DEFAULT BRANCH');
    expect(summary).toContain(
      `${CORE}: the graph is at 8b23b07, 1 commit behind the default branch at 300f5bf.`,
    );
    expect(summary).toContain(`These 2 paths changed since: ${ADDED}, lib/fleet/containerSize.ts.`);
    expect(summary).toContain('a symbol need not be named in its file’s path');
    expect(summary).toContain('holds only for code OUTSIDE the changed paths');
  });

  it('AC1 — a graph at the head carries NO drift fields, and no compare is made', async () => {
    await adminDb.githubRepo.updateMany({
      where: { workspaceId: fx.workspaceId },
      data: { indexedHeadSha: HEAD, defaultBranchHeadSha: HEAD },
    });
    const compare = stubCompare(() => listed([ADDED]));
    aiReply = () => okText({ state: 'ok', text: 'No symbols found.' });
    const res = await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'chooseInTx',
    });
    // The commit each repository's graph was read at (MOTIR-10122), full sha, in set order.
    expect(dtoOf(res)).toEqual({
      state: 'ok',
      text: 'No symbols found.',
      commits: [
        { repoRef: `${OWNER}/motir-ai`, indexedSha: HEAD },
        { repoRef: `${OWNER}/motir-core`, indexedSha: HEAD },
      ],
    });
    expect(summaryOf(res)).toBe(
      `No symbols found.\n\nGraph commits read: ${OWNER}/motir-ai@${HEAD}, ${OWNER}/motir-core@${HEAD}.`,
    );
    expect(compare).not.toHaveBeenCalled();
  });

  it('a graph with an unknown sha on either side is not called behind — null is "not known yet"', async () => {
    await adminDb.githubRepo.updateMany({
      where: { workspaceId: fx.workspaceId },
      data: { indexedHeadSha: INDEXED, defaultBranchHeadSha: null },
    });
    const compare = stubCompare(() => listed([ADDED]));
    aiReply = () => okText({ state: 'ok', text: 'x' });
    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });
    expect(dtoOf(res)).toEqual({
      state: 'ok',
      text: 'x',
      commits: [
        { repoRef: `${OWNER}/motir-ai`, indexedSha: INDEXED },
        { repoRef: `${OWNER}/motir-core`, indexedSha: INDEXED },
      ],
    });
    expect(compare).not.toHaveBeenCalled();
  });

  it('AC2 — a compare too large to list is a BOUNDED list marked as cut, never an empty one', async () => {
    await behindByOne();
    // The host's own cap (300) reached, so it says `truncated` — and this answer
    // bounds the list again, at 50.
    const many = Array.from({ length: 300 }, (_, i) => `lib/gen/file${i}.ts`);
    many[120] = 'lib/fleet/admission.ts';
    stubCompare(() => listed(many, true));
    aiReply = () => okText({ state: 'ok', text: '3 symbols:' });
    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'fleet admission',
      repo: 'motir-core',
    });
    const [drift] = dtoOf(res)['drift'] as Record<string, unknown>[];
    expect(drift!['changedPaths']).toHaveLength(50);
    expect(drift!['changedPaths']).toEqual(many.slice(0, 50));
    expect(drift!['changedPathsTruncated']).toBe(true);
    // The area is matched over every path the host listed, past the 50 shown.
    expect(drift!['changedPathsInQueryArea']).toEqual(['lib/fleet/admission.ts']);
    const summary = summaryOf(res);
    expect(summary).toContain('At least these 50 paths changed since:');
    expect(summary).toContain('and 30 more in `drift`');
    expect(summary).toContain('(the list was cut)');
    expect(summary).toContain('The searched area touches 1 of them: lib/fleet/admission.ts');

    // Fewer than the host's cap but more than this answer's bound is cut too.
    _resetChangedFilesCache();
    stubCompare(() => listed(many.slice(0, 60)));
    const again = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
      repo: 'motir-core',
    });
    const [cut] = dtoOf(again)['drift'] as Record<string, unknown>[];
    expect(cut!['changedPaths']).toHaveLength(50);
    expect(cut!['changedPathsTruncated']).toBe(true);
  });

  it.each([
    ['too_large', { outcome: 'too_large', base: INDEXED, head: HEAD }],
    ['no_such_ref', { outcome: 'no_such_ref', base: INDEXED, head: HEAD }],
    ['revoked', { outcome: 'revoked', base: INDEXED, head: HEAD }],
    ['host_error', { outcome: 'host_error', base: INDEXED, head: HEAD, detail: 'boom' }],
  ] as const)(
    'a host that declines (%s) is named — changedPaths null, never []',
    async (reason, answer) => {
      await behindByOne();
      stubCompare(() => answer as ChangedFilesResult);
      aiReply = () => okText({ state: 'ok', text: 'No symbols found.' });
      const res = await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
        projectKey: fx.projectIdentifier,
        query: 'chooseInTx',
        repo: 'motir-core',
      });
      const [drift] = dtoOf(res)['drift'] as Record<string, unknown>[];
      expect(drift).toMatchObject({
        changedPaths: null,
        changedPathsTruncated: false,
        changedPathsUnavailable: reason,
        changedPathsInQueryArea: null,
      });
      expect(summaryOf(res)).toContain(
        `What changed could not be listed (${reason}), so every absence in this answer is unproven`,
      );
    },
  );

  it('a compare that THROWS is reported as host_error, and the read still answers', async () => {
    await behindByOne();
    const github = getGitProvider('github');
    vi.spyOn(github, 'listChangedFiles').mockRejectedValue(new Error('socket hang up'));
    aiReply = () => okText({ state: 'ok', text: 'x' });
    const res = await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
      repo: 'motir-core',
    });
    expect((dtoOf(res)['drift'] as Record<string, unknown>[])[0]).toMatchObject({
      changedPaths: null,
      changedPathsUnavailable: 'host_error',
    });
  });

  it('a drift read that fails outright never fails the graph answer', async () => {
    await behindByOne();
    vi.spyOn(codeGraphReadDriftService, 'forRead').mockRejectedValue(new Error('unexpected'));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    aiReply = () => okText({ state: 'ok', text: 'x' });
    const res = await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });
    expect(dtoOf(res)).toEqual({ state: 'ok', text: 'x', commits: expect.any(Array) });
  });

  it('the paths come from ONE compare per commit pair — a second read is answered from the cache', async () => {
    await behindByOne();
    const compare = stubCompare(() => listed([ADDED]));
    aiReply = () => okText({ state: 'ok', text: 'x' });
    for (const query of ['chooseInTx', 'fleetKindOnPool']) {
      await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
        projectKey: fx.projectIdentifier,
        query,
        repo: 'motir-core',
      });
    }
    expect(compare).toHaveBeenCalledTimes(1);
  });

  it('only the repositories READ carry drift, in the set’s order; a non-ok answer carries none', async () => {
    await behindByOne('motir-core');
    await behindByOne('motir-ai');
    stubCompare(() => listed([ADDED]));
    aiReply = () => okText({ state: 'ok', text: 'x' });
    const all = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });
    expect((dtoOf(all)['drift'] as { repoRef: string }[]).map((d) => d.repoRef)).toEqual(SET);
    const one = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
      repo: 'motir-ai',
    });
    expect((dtoOf(one)['drift'] as { repoRef: string }[]).map((d) => d.repoRef)).toEqual([
      `${OWNER}/motir-ai`,
    ]);

    aiReply = () => okText({ state: 'stale_cursor' });
    const stale = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });
    expect(dtoOf(stale)).toEqual({ state: 'stale_cursor' });
  });

  it('code_grep: the searched area is its path prefix, matched exactly; an uncounted drift says so', async () => {
    await behindByOne();
    await adminDb.githubRepo.updateMany({
      where: { workspaceId: fx.workspaceId, name: 'motir-core' },
      data: { commitsBehind: null },
    });
    stubCompare(() => listed(['lib/billing/plans.ts', 'app/pricing/page.tsx']));
    aiReply = () => okText({ state: 'ok', text: '0 matching lines' });
    const res = await callTool(CODE_GREP_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      pattern: 'Enterprise',
      path: './lib/billing/',
      repo: 'motir-core',
    });
    const [drift] = dtoOf(res)['drift'] as Record<string, unknown>[];
    expect(drift).toMatchObject({
      commitsBehind: null,
      changedPathsInQueryArea: ['lib/billing/plans.ts'],
    });
    expect(summaryOf(res)).toContain('an uncounted number of commits behind');
    expect(summaryOf(res)).toContain(
      'The searched area touches 1 of them: lib/billing/plans.ts — read those with `read_file`',
    );

    // Without a path, the pattern's words are the area.
    const byWords = await callTool(CODE_GREP_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      pattern: 'pricing',
      repo: 'motir-core',
    });
    expect((dtoOf(byWords)['drift'] as Record<string, unknown>[])[0]).toMatchObject({
      changedPathsInQueryArea: ['app/pricing/page.tsx'],
    });
  });

  it('two commits that changed no file say the graph’s code is the default branch’s', async () => {
    await behindByOne();
    stubCompare(() => listed([]));
    aiReply = () => okText({ state: 'ok', text: 'x' });
    const res = await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
      repo: 'motir-core',
    });
    expect((dtoOf(res)['drift'] as Record<string, unknown>[])[0]).toMatchObject({
      changedPaths: [],
      changedPathsTruncated: false,
    });
    expect(summaryOf(res)).toContain('No file changed between the two commits');
  });

  it('the description of every graph tool names the drift', async () => {
    const client = await connectClient(fx.ctx);
    const { tools } = await client.listTools();
    await client.close();
    for (const name of [
      CODE_EXPLORE_TOOL_NAME,
      CODE_SEARCH_TOOL_NAME,
      CODE_GREP_TOOL_NAME,
      CODE_CALLERS_TOOL_NAME,
      CODE_CALLEES_TOOL_NAME,
    ]) {
      expect(tools.find((t) => t.name === name)!.description).toContain('`changedPaths`');
    }
  });
});

describe('code_callers / code_callees — one hop from a node id (MOTIR-12411)', () => {
  const TRAVERSALS = [
    [CODE_CALLERS_TOOL_NAME, 'callers'],
    [CODE_CALLEES_TOOL_NAME, 'callees'],
  ] as const;
  const QUALIFIED = `${OWNER}/motir-core::function:readFile`;

  it.each(TRAVERSALS)(
    '%s is registered like the other reads, takes nodeId, and its description says where the id comes from',
    async (name, noun) => {
      const client = await connectClient(fx.ctx);
      const { tools } = await client.listTools();
      await client.close();
      const tool = tools.find((t) => t.name === name);
      expect(tool, `${name} is not registered`).toBeTruthy();
      expect(tool!.annotations?.readOnlyHint).toBe(true);
      expect(tool!.annotations?.openWorldHint).toBe(false);
      expect(MCP_TOOL_NAMES).toContain(name);
      expect(TOOL_PERMISSIONS[name]).toBe('ai:plan');
      expect(TOOL_SCOPES[name]).toBe('read');
      expect(EXEMPT_TOOLS).toHaveProperty(name);
      expect(isBillableTool(name)).toBe(false);
      expect(Object.keys(tool!.inputSchema.properties ?? {}).sort()).toEqual(
        ['cursor', 'limit', 'nodeId', 'projectKey', 'repo'].sort(),
      );
      expect(tool!.inputSchema.required).toEqual(['projectKey', 'nodeId']);
      const description = tool!.description!;
      expect(description).toContain(`The direct ${noun.toUpperCase()} of a symbol`);
      expect(description).toContain('ONE hop');
      expect(description).toContain('`nodeId` is an `id=` that `code_explore` printed');
      expect(description).toContain('Find the symbol’s real name with `code_grep`');
      expect(description).toContain('`code_search` is only the slow fallback for a partial name');
      expect(description).not.toContain('`code_explore` or `code_search`');
      const nodeId = (tool!.inputSchema.properties as Record<string, { description: string }>)[
        'nodeId'
      ]!.description;
      expect(nodeId).toContain('that `code_explore` printed for a name found with `code_grep`');
      expect(nodeId).toContain('An id from `code_search`, the fallback, is accepted too.');
    },
  );

  it('code_explore’s description says it answers definitions only, and when to walk (MOTIR-12623)', async () => {
    const client = await connectClient(fx.ctx);
    const { tools } = await client.listTools();
    await client.close();
    const explore = tools.find((t) => t.name === CODE_EXPLORE_TOOL_NAME)!.description!;
    expect(explore).toContain('It answers definitions ONLY — no callers, no callees, no edges.');
    expect(explore).toContain(
      'Call `code_callers` / `code_callees` with an `id` it returned ONLY when the question needs',
    );
    expect(explore).not.toMatch(/PLUS their direct callers|ONE hop|how they connect/);
  });

  it.each(TRAVERSALS)(
    '%s says it answers 10 per page, names the cursor, and is called only when needed (MOTIR-12623)',
    async (name) => {
      const client = await connectClient(fx.ctx);
      const { tools } = await client.listTools();
      await client.close();
      const tool = tools.find((t) => t.name === name)!;
      const text = tool.description!;
      const limit = (tool.inputSchema.properties as Record<string, { description: string }>)[
        'limit'
      ]!.description;
      expect(text).toContain('It answers 10 per page by default (`limit` up to 100)');
      expect(text).toContain('prints the `cursor` for the next page');
      expect(text).toContain('then call this ONLY when the question needs it');
      // No description still says explore answers callers or callees.
      expect(text).not.toContain('direct callers and callees');
      expect(limit).toContain('Default 10; at most 100');
    },
  );

  it.each(TRAVERSALS)(
    '%s sends tool, args.nodeId and the whole bound set, and passes the text through byte-equal',
    async (name) => {
      const TEXT = `2 ${name.slice(5)}:\n[1] load · function · lib/load.ts:3 · id=${OWNER}/motir-core::function:load`;
      aiReply = () => okText({ state: 'ok', text: TEXT });
      const res = await callTool(name, fx.ctx, {
        projectKey: fx.projectIdentifier,
        nodeId: QUALIFIED,
        cursor: 'c1',
        limit: 5,
      });
      expect(dtoOf(res)).toEqual({ state: 'ok', text: TEXT, commits: [] });
      expect(summaryOf(res)).toBe(TEXT);
      expect(aiCalls).toHaveLength(1);
      expect(aiCalls[0]!.url).toBe(`${AI_URL}/v1/code-graph/read`);
      expect(aiCalls[0]!.body).toEqual({
        coreWorkspaceId: fx.workspaceId,
        coreProjectId: fx.projectId,
        tool: name,
        repoRefs: SET,
        args: { nodeId: QUALIFIED, cursor: 'c1', limit: 5 },
      });
    },
  );

  it('`repo` qualifies a bare node id instead of narrowing; an already-qualified id is sent as given', async () => {
    aiReply = () => okText({ state: 'ok', text: 'x' });
    await callTool(CODE_CALLERS_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      nodeId: 'function:readFile',
      repo: 'motir-core',
    });
    await callTool(CODE_CALLEES_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      nodeId: `${OWNER}/motir-ai::function:x`,
      repo: 'motir-core',
    });
    expect(aiCalls.map((c) => c.body.args)).toEqual([
      { nodeId: QUALIFIED },
      { nodeId: `${OWNER}/motir-ai::function:x` },
    ]);
  });

  it('the route’s named states render as they do for the other reads', async () => {
    aiReply = () => okText({ state: 'repo_not_in_set', repoRef: 'someone/else' });
    const outOfSet = await callTool(CODE_CALLERS_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      nodeId: 'someone/else::function:x',
    });
    expect(outOfSet.isError).toBeFalsy();
    expect(dtoOf(outOfSet)['state']).toBe('repo_not_in_set');

    aiReply = () => okText({ state: 'invalid_cursor' });
    const badCursor = await callTool(CODE_CALLEES_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      nodeId: QUALIFIED,
      cursor: 'nope',
    });
    expect(dtoOf(badCursor)).toEqual({ state: 'invalid_cursor' });
    expect(summaryOf(badCursor)).toContain('That cursor was not issued for this read');
  });

  it('an unknown repo is repo_not_in_set and an empty nodeId is refused, before any ai call', async () => {
    const res = await callTool(CODE_CALLERS_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      nodeId: 'function:x',
      repo: 'someone/else',
    });
    expect(dtoOf(res)).toEqual({ state: 'repo_not_in_set', repo: 'someone/else', available: SET });
    const empty = await callTool(CODE_CALLEES_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      nodeId: '',
    });
    expect(empty.isError).toBe(true);
    expect(aiCalls).toEqual([]);
  });

  it('a token whose grant lacks ai:plan is refused at the door, before any ai call', async () => {
    for (const [name] of TRAVERSALS) {
      const denied = await callTool(
        name,
        fx.ctx,
        { projectKey: fx.projectIdentifier, nodeId: QUALIFIED },
        GRANTABLE_PERMISSIONS.filter((k) => k !== 'ai:plan'),
      );
      expect(denied.isError).toBe(true);
      expect(JSON.stringify(denied.content)).toContain(PERMISSION_NOT_GRANTED_CODE);
    }
    expect(aiCalls).toEqual([]);
  });
});

describe('grep for the name, explore it exactly, search as the fallback (MOTIR-12445)', () => {
  const QUALIFIED = `${OWNER}/motir-core::function:readFile`;

  async function listed() {
    const client = await connectClient(fx.ctx);
    const { tools } = await client.listTools();
    await client.close();
    const byName = (name: string) => tools.find((t) => t.name === name)!;
    const field = (name: string, f: string) =>
      (byName(name).inputSchema.properties as Record<string, { description: string }>)[f]!
        .description;
    return { byName, field };
  }

  it('code_explore says exact name or node id, grep first, and what an empty page means', async () => {
    const { byName, field } = await listed();
    const explore = byName(CODE_EXPLORE_TOOL_NAME).description!;
    expect(explore).toContain('by its EXACT name (case-sensitive) or by a node id');
    expect(explore).toContain('Find the real name with `code_grep` first');
    expect(explore).toContain(
      'an EMPTY page means no symbol is defined with exactly that name — find it with ' +
        '`code_grep`, or try `code_search` for a partial name',
    );
    expect(explore).toContain('Pass exactly one of `query` and `nodeId`; a `nodeId` answers');
    expect(explore).not.toMatch(/around a query|concept|a few words|phrase naming/);
    expect(field(CODE_EXPLORE_TOOL_NAME, 'query')).toContain(
      'The symbol’s EXACT name, case-sensitive, as `code_grep` found it',
    );
    expect(field(CODE_EXPLORE_TOOL_NAME, 'query')).not.toContain('a few words naming');
    // The node id reads as the traversals' does.
    expect(field(CODE_EXPLORE_TOOL_NAME, 'nodeId')).toContain(
      field(CODE_CALLERS_TOOL_NAME, 'nodeId').replace(/^The node to walk from: /, ''),
    );
  });

  it('code_explore lists query and nodeId and requires only projectKey', async () => {
    const { byName } = await listed();
    const explore = byName(CODE_EXPLORE_TOOL_NAME);
    expect(Object.keys(explore.inputSchema.properties ?? {}).sort()).toEqual(
      ['cursor', 'nodeId', 'projectKey', 'query', 'repo'].sort(),
    );
    expect(explore.inputSchema.required).toEqual(['projectKey']);
  });

  it('code_search is the slow fallback for partial names and path words, never the start', async () => {
    const { byName, field } = await listed();
    const search = byName(CODE_SEARCH_TOOL_NAME).description!;
    expect(search).toContain('by PART of a symbol’s name, or for files by the words of their path');
    expect(search).toContain('It is the SLOW FALLBACK, never the starting point');
    expect(search).toContain('find a symbol’s real name with `code_grep`');
    expect(field(CODE_SEARCH_TOOL_NAME, 'query')).toContain(
      'Part of a symbol’s name, or words of a file’s path. The slow fallback',
    );
    expect(byName(CODE_SEARCH_TOOL_NAME).inputSchema.required).toEqual(['projectKey', 'query']);
  });

  it('read_file finds a non-code file by listing its directory, code_search the fallback', async () => {
    const { byName } = await listed();
    const readFile = byName('read_file').description!;
    expect(readFile).toContain(
      'list its directory first, and fall back to `code_search` on its name',
    );
    expect(readFile).not.toContain('when `code_search` on its name did not');
  });

  it('code_explore with nodeId sends it — qualified by repo when bare — with no query and no repos', async () => {
    aiReply = () => okText({ state: 'ok', text: 'one hop' });
    const bare = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      nodeId: 'function:readFile',
      repo: 'motir-core',
    });
    expect(dtoOf(bare)).toEqual({ state: 'ok', text: 'one hop', commits: [] });
    expect(summaryOf(bare)).toBe('one hop');
    await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      nodeId: QUALIFIED,
      cursor: 'c1',
    });
    expect(aiCalls.map((c) => [c.body.tool, c.body.repoRefs, c.body.args])).toEqual([
      ['code_explore', SET, { nodeId: QUALIFIED }],
      ['code_explore', SET, { nodeId: QUALIFIED, cursor: 'c1' }],
    ]);
  });

  it.each([
    ['neither', {}],
    ['both', { query: 'readFile', nodeId: QUALIFIED }],
  ])(
    'code_explore with %s of query and nodeId is a tool error, and motir-ai is not called',
    async (_, seed) => {
      const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
        projectKey: fx.projectIdentifier,
        ...seed,
      });
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toContain('BAD_REQUEST');
      expect(summaryOf(res)).toContain(
        'Pass exactly one of `query` (the symbol’s exact name, found with `code_grep`) and `nodeId`',
      );
      expect(aiCalls).toEqual([]);
    },
  );
});

describe('a code-graph read wakes the code-graph service first (MOTIR-12664)', () => {
  const READS = [
    [CODE_EXPLORE_TOOL_NAME, { query: 'readFile' }],
    [CODE_SEARCH_TOOL_NAME, { query: 'readFile' }],
    [CODE_GREP_TOOL_NAME, { pattern: 'readFile' }],
    [CODE_CALLERS_TOOL_NAME, { nodeId: `${OWNER}/motir-core::function:readFile` }],
    [CODE_CALLEES_TOOL_NAME, { nodeId: `${OWNER}/motir-core::function:readFile` }],
  ] as const;

  /** The code-graph wakes recorded, as `[readsBefore]` — each wake's place before the reads. */
  const graphWakes = () => wake.calls.filter((c) => c.trigger === CODE_GRAPH_READ_WAKE_TRIGGER);

  it('readCodeGraph wakes codegraph-api with the code-graph-read label, then sends the read once', async () => {
    wake.impl = () => Promise.resolve();
    aiReply = () => okText({ state: 'ok', text: 'the definition' });

    const answer = await readCodeGraph({
      coreWorkspaceId: fx.workspaceId,
      coreProjectId: fx.projectId,
      tool: 'code_explore',
      repoRefs: SET,
      args: { query: 'readFile' },
    } as Parameters<typeof readCodeGraph>[0]);

    expect(answer).toEqual({ state: 'ok', text: 'the definition' });
    expect(CODE_GRAPH_READ_WAKE_TRIGGER).toBe('code-graph-read');
    // The code-graph wake, then the client's conversation wake, both before the one read.
    expect(wake.calls).toEqual([
      { trigger: 'code-graph-read', services: ['codegraph-api'], readsBefore: 0 },
      { trigger: MOTIR_AI_WAKE_TRIGGER, services: ['conversation'], readsBefore: 0 },
    ]);
    expect(aiCalls).toHaveLength(1);
  });

  it.each(READS)(
    '%s waits out a slow wake and answers ok with the executor’s text, never graph_unavailable',
    async (name, args) => {
      let answered = false;
      wake.impl = (trigger) =>
        trigger === CODE_GRAPH_READ_WAKE_TRIGGER
          ? new Promise<void>((resolve) =>
              setTimeout(() => {
                answered = true;
                resolve();
              }, 50),
            )
          : Promise.resolve();
      aiReply = () => {
        // The read is sent only once the wake has answered.
        expect(answered).toBe(true);
        return okText({ state: 'ok', text: `${name} text` });
      };

      const res = await callTool(name, fx.ctx, { projectKey: fx.projectIdentifier, ...args });

      expect(dtoOf(res)).toMatchObject({ state: 'ok', text: `${name} text` });
      expect(graphWakes()).toEqual([
        { trigger: 'code-graph-read', services: ['codegraph-api'], readsBefore: 0 },
      ]);
      expect(aiCalls).toHaveLength(1);
    },
  );

  it('a wake that does not answer is MotirAiCodeGraphStartingError from readCodeGraph, and nothing is sent', async () => {
    const starting = new ServiceStartingError('codegraph-api', 'code-graph-read', 90_000);
    wake.impl = () => Promise.reject(starting);

    const err = await readCodeGraph({
      coreWorkspaceId: fx.workspaceId,
      coreProjectId: fx.projectId,
      tool: 'code_explore',
      repoRefs: SET,
      args: { query: 'q' },
    } as Parameters<typeof readCodeGraph>[0]).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(MotirAiCodeGraphStartingError);
    expect(err).toBeInstanceOf(MotirAiUnavailableError);
    expect((err as Error).cause).toBe(starting);
    expect(aiCalls).toEqual([]);
  });

  it('the tool answers graph_unavailable codegraph_starting, not an error, with no health probe and a retry sentence', async () => {
    wake.impl = () =>
      Promise.reject(new ServiceStartingError('codegraph-api', 'code-graph-read', 90_000));

    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });

    expect(res.isError).toBeFalsy();
    expect(dtoOf(res)).toEqual({ state: 'graph_unavailable', reason: 'codegraph_starting' });
    expect(summaryOf(res)).toBe(
      'The code graph is starting up and could not answer yet (codegraph_starting). Nothing is wrong with the read — retry the same call in a few seconds.',
    );
    expect(healthCalls).toBe(0);
    expect(aiCalls).toEqual([]);
  });

  it('every other reason keeps its existing sentence', async () => {
    aiReply = () => new Response('{}', { status: 502 });
    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });
    expect(dtoOf(res)).toEqual({ state: 'graph_unavailable', reason: 'ai_unreachable' });
    expect(summaryOf(res)).toBe(
      'The code graph could not be read right now (ai_unreachable). This is a failure to ASK, not an answer — retry later, or read files with `read_file`.',
    );
  });

  it.each([
    ['an Error', new Error('ECS said no'), 'ECS said no'],
    ['a non-Error', 'throttled', 'throttled'],
  ])(
    'any other wake failure (%s) is logged once and the read still goes ahead',
    async (_label, failure, detail) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      wake.impl = (trigger) =>
        trigger === CODE_GRAPH_READ_WAKE_TRIGGER ? Promise.reject(failure) : Promise.resolve();
      aiReply = () => okText({ state: 'ok', text: 'read anyway' });

      const res = await callTool(CODE_SEARCH_TOOL_NAME, fx.ctx, {
        projectKey: fx.projectIdentifier,
        query: 'q',
      });

      expect(dtoOf(res)).toMatchObject({ state: 'ok', text: 'read anyway' });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        '[motirAiClient] the code-graph wake failed; reading anyway',
        { detail },
      );
      expect(aiCalls).toHaveLength(1);
    },
  );

  it('a read core refuses first wakes nothing: no ai:plan, no repository, a repo outside the set', async () => {
    wake.impl = () => Promise.reject(new Error('a refused read must not wake'));

    const denied = await callTool(
      CODE_EXPLORE_TOOL_NAME,
      fx.ctx,
      { projectKey: fx.projectIdentifier, query: 'q' },
      GRANTABLE_PERMISSIONS.filter((k) => k !== 'ai:plan'),
    );
    expect(denied.isError).toBe(true);

    const bare = await makeWorkItemFixture({ name: 'Bare', identifier: 'BARE' });
    const none = await callTool(CODE_SEARCH_TOOL_NAME, bare.ctx, {
      projectKey: bare.projectIdentifier,
      query: 'q',
    });
    expect(dtoOf(none)).toEqual({ state: 'no_repositories' });

    const outside = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
      repo: 'someone/else',
    });
    expect(dtoOf(outside)).toMatchObject({ state: 'repo_not_in_set' });

    expect(wake.calls).toEqual([]);
    expect(aiCalls).toEqual([]);
  });

  it.each([
    ['no wake map at all', undefined],
    ['a wake map that omits codegraph-api', JSON.stringify({ relay: 'motir-relay' })],
  ])('with %s, the real wake is a no-op and the read answers as before', async (_label, map) => {
    if (map !== undefined) {
      vi.stubEnv('MOTIR_ECS_CLUSTER', 'motir-test');
      vi.stubEnv('MOTIR_WAKE_SERVICES', map);
    }
    aiReply = () => okText({ state: 'ok', text: 'as before' });

    const res = await callTool(CODE_EXPLORE_TOOL_NAME, fx.ctx, {
      projectKey: fx.projectIdentifier,
      query: 'q',
    });

    expect(dtoOf(res)).toEqual({ state: 'ok', text: 'as before', commits: [] });
    expect(graphWakes()).toHaveLength(1);
    expect(aiCalls).toHaveLength(1);
  });
});
