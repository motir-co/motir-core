import { createHash, generateKeyPairSync } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { db } from '@/lib/db';
import { buildMcpServer, MCP_TOOL_NAMES } from '@/lib/mcp/registry';
import { TOOL_PERMISSIONS } from '@/lib/mcp/toolPermissions';
import { TOOL_SCOPES } from '@/lib/mcp/scopes';
import { TOOL_ANNOTATIONS } from '@/lib/mcp/toolAnnotations';
import { EXEMPT_TOOLS } from '@/lib/mcp/payloads/exemptions';
import { PERMISSION_NOT_GRANTED_CODE } from '@/lib/mcp/permissionGate';
import {
  READ_FILE_CONTENT_CAP,
  truncationMarker,
  windowFileText,
  READ_FILE_TOOL_NAME,
  atRef,
  renderReadFile,
} from '@/lib/mcp/tools/readFile';
import { REPO_FILE_FETCH_MAX_BYTES, REPO_FILE_MAX_BYTES } from '@/lib/git';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { repoFileReadService } from '@/lib/services/repoFileReadService';
import { githubInstallationService } from '@/lib/services/githubInstallationService';
import { GRANTABLE_PERMISSIONS } from '@/lib/tokens/grant';
import type { PermissionKey } from '@/lib/permissions/catalog';
import type { ServiceContext } from '@/lib/workItems/serviceContext';
import { makeWorkItemFixture } from '../fixtures';
import { linkAllWorkspaceReposIntoProject } from '../fixtures/codeContextFixtures';
import type { WorkItemFixture } from '../fixtures/workItemFixtures';
import { adminDb } from '../helpers/adminDb';
import { truncateAuthTables } from '../helpers/db';

// `read_file` (Story MOTIR-7858 · Subtask MOTIR-7861) over real Postgres — one
// file's text from a repository in the PROJECT's set, at a ref, gated on `ai:plan`.
//
// The git host is reached through the REAL GitHub provider with the global
// `fetch` stubbed — the seam `tests/git/repoFileRead.test.ts` drives the provider
// through — so the token mint, the raw media type and every status mapping are the
// shipped path. Workspace, project, installation, the project's repository set and
// every permission decision are the real Postgres path. The host-call count (every
// fetch that was NOT the token mint) is how "no provider call" is asserted.

const TOKEN = 'ghs_read_file_secret';
const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

type Reply = (url: string, init?: RequestInit) => Response | Promise<Response>;
let reply: Reply = () => new Response('', { status: 500 });
// The ref is resolved to its commit first (MOTIR-10122), then the file is read AT
// that commit — so a contents call names `HEAD_SHA`, never the branch.
const HEAD_SHA = 'c0ffee'.padEnd(40, '0');
const headReply: Reply = () => new Response(HEAD_SHA, { status: 200 });
let resolveReply: Reply = headReply;
// The pinned read also asks GitHub for the file's object id (MOTIR-11528): a
// GraphQL `Repository.object … on Blob { oid }` answer, recorded here.
const BLOB_SHA = '3f786850e387550fdab836ed7e6dc881de23001b';
const blobReply: Reply = () =>
  new Response(JSON.stringify({ data: { repository: { object: { oid: BLOB_SHA } } } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
let objectReply: Reply = blobReply;
const hostCalls: string[] = [];

function stubHost(): void {
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/access_tokens')) {
      return new Response(
        JSON.stringify({
          token: TOKEN,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    hostCalls.push(url);
    if (url.endsWith('/graphql')) return objectReply(url, init);
    return url.includes('/commits/') ? resolveReply(url) : reply(url);
  });
}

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
  const client = new Client({ name: 'read-file-test', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

async function callTool(
  ctx: ServiceContext,
  args: Record<string, unknown>,
  grant?: readonly PermissionKey[],
): Promise<CallToolResult> {
  const client = await connectClient(ctx, grant);
  try {
    return (await client.callTool({
      name: READ_FILE_TOOL_NAME,
      arguments: args,
    })) as CallToolResult;
  } finally {
    await client.close();
  }
}

const summaryOf = (r: CallToolResult) => (r.content[0] as { text: string }).text;
function outcomeOf(res: CallToolResult): Record<string, unknown> {
  expect(res.isError, JSON.stringify(res.content)).toBeFalsy();
  return res.structuredContent as Record<string, unknown>;
}

/** Two realized repositories (acme/alpha, acme/beta) in the project's set, default branch `main`. */
async function seedRepoSet(fx: WorkItemFixture): Promise<void> {
  await githubInstallationService.persistInstallation({
    workspaceId: fx.workspaceId,
    installation: {
      installationId: `inst-${fx.workspaceId}`,
      accountLogin: 'acme',
      accountType: 'Organization',
    },
    repos: ['alpha', 'beta'].map((name) => ({
      providerRepoId: `repo-${name}-${fx.workspaceId}`,
      owner: 'acme',
      name,
      defaultBranch: name === 'alpha' ? 'main' : 'trunk',
      archived: false,
    })),
  });
  await linkAllWorkspaceReposIntoProject({ ...fx.ctx, projectId: fx.projectId });
}

let fx: WorkItemFixture;
const args = (extra: Record<string, unknown> = {}) => ({
  projectKey: fx.projectIdentifier,
  repo: 'alpha',
  path: 'lib/x.ts',
  ...extra,
});

beforeEach(async () => {
  await truncateAuthTables();
  _resetInstallationTokenCache();
  vi.stubEnv('GITHUB_APP_ID', '999');
  vi.stubEnv('GITHUB_APP_PRIVATE_KEY', privateKey);
  hostCalls.length = 0;
  reply = () => new Response('export const x = 1;\n', { status: 200 });
  resolveReply = headReply;
  objectReply = blobReply;
  stubHost();
  fx = await makeWorkItemFixture();
  await seedRepoSet(fx);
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

describe('read_file — registered and permissioned', () => {
  it('tools/list names it, titled, read-only and OPEN-world; every declaration home carries it', async () => {
    const client = await connectClient(fx.ctx);
    const { tools } = await client.listTools();
    await client.close();
    const tool = tools.find((t) => t.name === READ_FILE_TOOL_NAME);
    expect(tool, 'read_file is not registered').toBeTruthy();
    expect(tool!.title).toBe('Read a file');
    expect(tool!.annotations?.readOnlyHint).toBe(true);
    expect(tool!.annotations?.openWorldHint).toBe(true);
    expect(Object.keys(tool!.inputSchema.properties ?? {}).sort()).toEqual(
      ['endLine', 'path', 'projectKey', 'ref', 'repo', 'startLine'].sort(),
    );

    expect(MCP_TOOL_NAMES).toContain(READ_FILE_TOOL_NAME);
    expect(TOOL_PERMISSIONS[READ_FILE_TOOL_NAME]).toBe('ai:plan');
    expect(TOOL_SCOPES[READ_FILE_TOOL_NAME]).toBe('read');
    expect(TOOL_ANNOTATIONS[READ_FILE_TOOL_NAME]).toEqual({
      readOnlyHint: true,
      openWorldHint: true,
    });
    expect(EXEMPT_TOOLS).toHaveProperty(READ_FILE_TOOL_NAME);
  });

  it('a token whose grant lacks ai:plan is refused at the door, before any host call', async () => {
    const denied = await callTool(
      fx.ctx,
      args(),
      GRANTABLE_PERMISSIONS.filter((k) => k !== 'ai:plan'),
    );
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied.content)).toContain(PERMISSION_NOT_GRANTED_CODE);
    expect(JSON.stringify(denied.content)).toContain('ai:plan');
    expect(hostCalls).toEqual([]);

    const allowed = await callTool(fx.ctx, args(), ['project:browse', 'ai:plan']);
    expect(outcomeOf(allowed)['outcome']).toBe('found');
  });

  it('a key from another workspace reads as the plain not-found', async () => {
    const other = await makeWorkItemFixture({ name: 'Other', identifier: 'OTHR' });
    await seedRepoSet(other);
    const res = await callTool(fx.ctx, { ...args(), projectKey: other.projectIdentifier });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain('PROJECT_NOT_FOUND');
    expect(hostCalls).toEqual([]);
  });
});

describe('read_file — the read', () => {
  it('reads at the repository’s stored default branch when ref is omitted', async () => {
    const out = outcomeOf(await callTool(fx.ctx, args()));
    expect(out).toMatchObject({
      outcome: 'found',
      repoRef: 'acme/alpha',
      path: 'lib/x.ts',
      ref: 'main',
      bytes: 20,
      text: 'export const x = 1;\n',
      lines: null,
      truncated: false,
    });
    expect(out['commitSha']).toBe(HEAD_SHA);
    expect(summaryOf(await callTool(fx.ctx, args()))).toContain(`at main (commit ${HEAD_SHA})`);
    hostCalls.length = 0;
    await callTool(fx.ctx, args());
    expect(hostCalls).toEqual([
      'https://api.github.com/repos/acme/alpha/commits/main',
      `https://api.github.com/repos/acme/alpha/contents/lib/x.ts?ref=${HEAD_SHA}`,
      // The object id of that content (MOTIR-11528), asked after the found read.
      'https://api.github.com/graphql',
    ]);

    // The other repo's default branch is ITS row's, not a global `main`.
    hostCalls.length = 0;
    expect(outcomeOf(await callTool(fx.ctx, args({ repo: 'beta' })))['ref']).toBe('trunk');
    expect(hostCalls[0]).toContain('/commits/trunk');
  });

  it('reads at an explicit ref, and resolves owner/name case-insensitively', async () => {
    const out = outcomeOf(await callTool(fx.ctx, args({ repo: 'ACME/Alpha', ref: 'feat/x' })));
    expect(out).toMatchObject({ outcome: 'found', repoRef: 'acme/alpha', ref: 'feat/x' });
    expect(hostCalls[0]).toContain('/commits/feat%2Fx');
  });

  it('startLine / endLine return that inclusive range, clamped, headed lines a-b of N', async () => {
    reply = () => new Response('one\ntwo\nthree\nfour\nfive', { status: 200 });
    const res = await callTool(fx.ctx, args({ startLine: 2, endLine: 3 }));
    expect(outcomeOf(res)).toMatchObject({
      text: 'two\nthree',
      lines: { from: 2, to: 3, total: 5 },
    });
    expect(summaryOf(res)).toContain('lines 2-3 of 5:');

    const clamped = outcomeOf(await callTool(fx.ctx, args({ startLine: 4, endLine: 99 })));
    expect(clamped).toMatchObject({ text: 'four\nfive', lines: { from: 4, to: 5, total: 5 } });
  });

  it('cuts a result over 24,000 characters and ends it with the truncation SENTENCE', async () => {
    const body = 'a'.repeat(READ_FILE_CONTENT_CAP + 500);
    expect(body.length).toBeLessThan(REPO_FILE_MAX_BYTES);
    reply = () => new Response(body, { status: 200 });
    const out = outcomeOf(await callTool(fx.ctx, args()));
    const text = out['text'] as string;
    expect(out['truncated']).toBe(true);
    expect(text.startsWith('a'.repeat(READ_FILE_CONTENT_CAP))).toBe(true);
    // One line over the cap (MOTIR-13063): cut inside itself, said to be, no later line named.
    expect(text.slice(READ_FILE_CONTENT_CAP)).toContain(
      `Line 1 of 1 is shown cut to its first ${READ_FILE_CONTENT_CAP} of ${body.length} characters`,
    );
    expect(text).toMatch(/absence of something you have not seen\.\]$/);
    expect(text).not.toMatch(/read on|re-read/i);
  });

  it('a multi-line file is cut at a line boundary, headed with the lines shown, and names the next startLine (MOTIR-13063)', async () => {
    const lines = Array.from({ length: 506 }, (_, i) => `L${i + 1}`.padEnd(99, '.'));
    reply = () => new Response(lines.join('\n'), { status: 200 });
    const res = await callTool(fx.ctx, args({ startLine: 245 }));
    const out = outcomeOf(res);
    const w = windowFileText(lines.join('\n'), 245);
    expect(out['truncated']).toBe(true);
    expect(out['lines']).toEqual({ from: 245, to: w.to, total: 506 });
    expect(summaryOf(res)).toContain(`lines 245-${w.to} of 506:`);
    expect(summaryOf(res)).not.toContain('lines 245-506');
    expect(out['text'] as string).toContain(
      `Lines ${w.to + 1}-506 are not shown; they start at startLine ${w.to + 1}.`,
    );
  });

  // MOTIR-10143 — a file over the 1 MB whole-file limit is read BY RANGE. The
  // stubbed host serves the raw blob, as GitHub's raw media type does up to 100 MB.
  describe('a file over 1 MB', () => {
    const LINE = 'export const row = 1;';
    const big = Array.from({ length: Math.ceil(REPO_FILE_MAX_BYTES / LINE.length) + 10 }, (_, i) =>
      i === 29_999 ? 'export const needle = 42;' : LINE,
    );
    const bigText = big.join('\n');

    beforeEach(() => {
      expect(Buffer.byteLength(bigText)).toBeGreaterThan(REPO_FILE_MAX_BYTES);
      reply = () => new Response(bigText, { status: 200 });
    });

    it('a line range returns those lines as `found`, with the file’s total line count', async () => {
      const res = await callTool(fx.ctx, args({ startLine: 29_999, endLine: 30_001 }));
      expect(outcomeOf(res)).toMatchObject({
        outcome: 'found',
        bytes: Buffer.byteLength(bigText),
        lines: { from: 29_999, to: 30_001, total: big.length },
        truncated: false,
        text: `${LINE}\nexport const needle = 42;\n${LINE}`,
      });
      expect(summaryOf(res)).toContain(`lines 29999-30001 of ${big.length}:`);
    });

    it('startLine alone reads to the end of the file', async () => {
      const out = outcomeOf(await callTool(fx.ctx, args({ startLine: big.length - 1 })));
      expect(out).toMatchObject({
        outcome: 'found',
        lines: { from: big.length - 1, to: big.length, total: big.length },
      });
    });

    it('a range still honours the output cap and says it was cut', async () => {
      const out = outcomeOf(await callTool(fx.ctx, args({ startLine: 1, endLine: 5_000 })));
      expect(out['truncated']).toBe(true);
      const to = (out['lines'] as { to: number }).to;
      expect(to).toBeLessThan(5_000);
      expect(out['text'] as string).toContain(
        `Lines ${to + 1}-5000 are not shown; they start at startLine ${to + 1}.`,
      );
    });

    it('read whole, it is `too_large`, naming its total lines and the range parameters', async () => {
      const res = await callTool(fx.ctx, args());
      expect(outcomeOf(res)).toEqual({
        outcome: 'too_large',
        repoRef: 'acme/alpha',
        path: 'lib/x.ts',
        ref: 'main',
        commitSha: HEAD_SHA,
        limitBytes: REPO_FILE_MAX_BYTES,
        totalLines: big.length,
      });
      expect(summaryOf(res)).toContain(`has ${big.length} lines`);
      expect(summaryOf(res)).toContain('startLine / endLine');
      expect(summaryOf(res)).not.toContain(LINE);
    });
  });

  it('a blob holding a NUL is binary, with no text', async () => {
    reply = () => new Response('PK\u0003\u0004\u0000\u0000binary', { status: 200 });
    const res = await callTool(fx.ctx, args({ path: 'assets/logo.png' }));
    const out = outcomeOf(res);
    expect(out).toEqual({
      outcome: 'binary',
      repoRef: 'acme/alpha',
      path: 'assets/logo.png',
      ref: 'main',
      commitSha: HEAD_SHA,
      bytes: expect.any(Number),
    });
    expect(summaryOf(res)).not.toContain('PK');
  });

  // MOTIR-9868 — a DIRECTORY is listed, never handed over as the host's raw JSON.
  it('a directory path lists its immediate entries, not the host’s listing JSON', async () => {
    const item = (name: string, type: string) => ({
      name,
      path: `.github/workflows/${name}`,
      sha: 'a'.repeat(40),
      type,
      _links: { self: 'x' },
    });
    reply = () =>
      new Response(JSON.stringify([item('release.yml', 'file'), item('shared', 'dir')]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    const res = await callTool(fx.ctx, args({ path: '.github/workflows' }));
    expect(outcomeOf(res)).toEqual({
      outcome: 'directory',
      repoRef: 'acme/alpha',
      path: '.github/workflows',
      ref: 'main',
      commitSha: HEAD_SHA,
      entries: [
        { name: 'release.yml', type: 'file' },
        { name: 'shared', type: 'dir' },
      ],
      truncated: false,
    });
    const summary = summaryOf(res);
    expect(summary).toContain('is a DIRECTORY');
    expect(summary).toContain('release.yml (file)');
    expect(summary).toContain('\nshared/');
    expect(summary).not.toContain('_links');
  });

  it('a repo outside the project’s set is repo_not_in_project, naming the set, and the host is never asked', async () => {
    const res = await callTool(fx.ctx, args({ repo: 'someone/else' }));
    expect(outcomeOf(res)).toEqual({
      outcome: 'repo_not_in_project',
      repo: 'someone/else',
      repoSet: ['acme/alpha', 'acme/beta'],
    });
    expect(summaryOf(res)).toContain('"acme/alpha", "acme/beta"');
    expect(hostCalls).toEqual([]);
  });

  it('a project with no repository set reads a repository its organisation connected as not in its set', async () => {
    // The organisation's acme/alpha is connected (seeded for `fx`), but this
    // project's set is empty — the set, not the organisation, is the boundary.
    const bare = await makeWorkItemFixture({ name: 'Bare', identifier: 'BARE' });
    const res = await callTool(bare.ctx, {
      projectKey: bare.projectIdentifier,
      repo: 'alpha',
      path: 'lib/x.ts',
    });
    expect(outcomeOf(res)).toMatchObject({ outcome: 'repo_not_in_project', repoSet: [] });
    expect(hostCalls).toEqual([]);
  });

  it('never carries the provider credential or a download URL', async () => {
    for (const r of [
      () => new Response('export const x = 1;\n', { status: 200 }),
      () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 }),
    ]) {
      reply = r;
      const serialized = JSON.stringify(await callTool(fx.ctx, args()));
      expect(serialized).not.toContain(TOKEN);
      expect(serialized).not.toContain('Bearer');
      expect(serialized).not.toContain('download_url');
      expect(serialized).not.toContain('api.github.com');
    }
  });
});

describe('read_file — the ref is resolved to a commit BEFORE the read (MOTIR-10122)', () => {
  it('a ref the host cannot resolve never reaches the read, and names why', async () => {
    resolveReply = () => new Response('{}', { status: 403 });
    expect(outcomeOf(await callTool(fx.ctx, args()))).toEqual({
      outcome: 'unauthorized',
      repoRef: 'acme/alpha',
      path: 'lib/x.ts',
      ref: 'main',
    });
    resolveReply = () => {
      throw new TypeError('fetch failed');
    };
    expect(outcomeOf(await callTool(fx.ctx, args()))).toMatchObject({
      outcome: 'unreachable',
      failure: 'unreachable',
    });
    expect(hostCalls.some((u) => u.includes('/contents/'))).toBe(false);
  });
});

describe('read_file — every other outcome is named, non-error and distinct', () => {
  async function outcomeFor(
    setup: () => void,
    extra: Record<string, unknown> = {},
  ): Promise<{ outcome: Record<string, unknown>; summary: string }> {
    setup();
    const res = await callTool(fx.ctx, args(extra));
    return { outcome: outcomeOf(res), summary: summaryOf(res) };
  }

  it('not_found · ref_not_found · too_large · unauthorized · invalid_path · unreachable · provider_unavailable · repo_not_connected', async () => {
    const seen = new Map<string, string>();

    const notFound = await outcomeFor(() => {
      reply = () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    });
    expect(notFound.outcome).toEqual({
      outcome: 'not_found',
      repoRef: 'acme/alpha',
      path: 'lib/x.ts',
      ref: 'main',
      commitSha: HEAD_SHA,
    });
    seen.set('not_found', notFound.summary);

    const refNotFound = await outcomeFor(
      () => {
        hostCalls.length = 0;
        resolveReply = () =>
          new Response(JSON.stringify({ message: 'No commit found for SHA: nope' }), {
            status: 422,
          });
      },
      { ref: 'nope' },
    );
    expect(refNotFound.outcome).toMatchObject({ outcome: 'ref_not_found', ref: 'nope' });
    expect(hostCalls.some((u) => u.includes('/contents/'))).toBe(false);
    resolveReply = headReply;
    seen.set('ref_not_found', refNotFound.summary);

    const tooLarge = await outcomeFor(() => {
      reply = () =>
        new Response(JSON.stringify({ errors: [{ code: 'too_large' }] }), { status: 403 });
    });
    expect(tooLarge.outcome).toMatchObject({
      outcome: 'too_large',
      limitBytes: REPO_FILE_FETCH_MAX_BYTES,
      totalLines: null,
    });
    seen.set('too_large', tooLarge.summary);

    const unauthorized = await outcomeFor(() => {
      reply = () => new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
    });
    expect(unauthorized.outcome).toMatchObject({ outcome: 'unauthorized' });
    seen.set('unauthorized', unauthorized.summary);

    hostCalls.length = 0;
    const invalidPath = await outcomeFor(() => undefined, { path: '../secrets.env' });
    expect(invalidPath.outcome).toMatchObject({
      outcome: 'invalid_path',
      path: '../secrets.env',
      reason: expect.any(String),
    });
    expect(hostCalls).toEqual([]);
    seen.set('invalid_path', invalidPath.summary);

    const unreachable = await outcomeFor(() => {
      reply = () => {
        throw new TypeError('fetch failed');
      };
    });
    expect(unreachable.outcome).toMatchObject({ outcome: 'unreachable', failure: 'unreachable' });
    seen.set('unreachable', unreachable.summary);

    // No App configured on this deployment: the mint throws, before any request.
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', '');
    _resetInstallationTokenCache();
    const providerUnavailable = await outcomeFor(() => undefined);
    expect(providerUnavailable.outcome).toMatchObject({
      outcome: 'provider_unavailable',
      repoRef: 'acme/alpha',
      detail: expect.any(String),
    });
    seen.set('provider_unavailable', providerUnavailable.summary);

    // A repository in the set whose connection lookup misses cannot be staged
    // through the realized set (realization IS a connected row), so the service's
    // own answer is substituted at its seam — the render is what is under test.
    vi.spyOn(repoFileReadService, 'readFile').mockResolvedValueOnce({
      outcome: 'repo_not_connected',
      repoRef: 'acme/alpha',
    });
    const notConnected = await outcomeFor(() => undefined);
    expect(notConnected.outcome).toEqual({ outcome: 'repo_not_connected', repoRef: 'acme/alpha' });
    seen.set('repo_not_connected', notConnected.summary);

    expect(new Set(seen.values()).size).toBe(seen.size);
  });

  it('an outcome the tool does not know is named verbatim, not guessed at', () => {
    const { summary, structured } = renderReadFile({
      outcome: 'quarantined',
      repoRef: 'acme/alpha',
    } as never);
    expect(structured).toEqual({ outcome: 'quarantined', repoRef: 'acme/alpha' });
    expect(summary).toContain('"quarantined"');
  });

  // MOTIR-10122 — every outcome that read AT a ref names the commit it resolved
  // to when there is one, in the text and the payload, and stays as before when
  // there is none (an unpinned read).
  it.each([
    { outcome: 'found', text: 'one\ntwo', bytes: 7 },
    { outcome: 'found', text: 'a\u0000b', bytes: 3 },
    { outcome: 'binary', bytes: 3 },
    { outcome: 'directory', entries: [{ name: 'a.ts', type: 'file' }], truncated: false },
    { outcome: 'not_found' },
    { outcome: 'too_large', limitBytes: 10 },
  ])('$outcome names the resolved commit, and only when there is one', (extra) => {
    const base = { repoRef: 'acme/alpha', path: 'lib/a.ts', ref: 'main', ...extra } as never;
    const sha = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b';
    const pinned = renderReadFile({ ...(base as object), commitSha: sha } as never);
    expect(pinned.summary).toContain(`at main (commit ${sha})`);
    expect(pinned.structured).toMatchObject({ commitSha: sha });
    const plain = renderReadFile(base);
    expect(plain.summary).not.toContain('(commit ');
    expect(plain.structured).toMatchObject({ commitSha: null });
  });

  // MOTIR-9868 — a listing the host cut at the cap says so, and tells the
  // reader an unlisted file is not thereby absent.
  it('a truncated directory listing ends in the TRUNCATED sentence', () => {
    const { summary, structured } = renderReadFile({
      outcome: 'directory',
      repoRef: 'acme/alpha',
      path: 'vendor',
      ref: 'main',
      entries: [
        { name: 'current', type: 'symlink' },
        { name: 'lib', type: 'dir' },
      ],
      truncated: true,
    });
    expect(structured).toMatchObject({ outcome: 'directory', truncated: true });
    expect(summary).toContain('current (symlink)\nlib/');
    expect(summary).toContain('[TRUNCATED — the host listed only the first 2 entries.');
    expect(summary).toContain('do NOT conclude a file is absent');
  });
});

// MOTIR-11530 — a pinned found read carries the host's object id of the content
// it returned: `blobSha` in the payload, and `(blob <sha>)` in the summary AFTER
// the commit parenthetical, so the planner's commit pattern still reads the line.
describe('read_file — the blob id of a pinned found read (MOTIR-11530)', () => {
  // plan.py's `_READ_COMMIT` — the line the planner records a read's commit from.
  const READ_COMMIT = /\(commit ([0-9a-f]{7,64})\)/;
  const SHA = '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b';
  const base = { outcome: 'found', repoRef: 'acme/alpha', path: 'lib/a.ts', ref: 'main' } as const;

  it('through the tool: a whole-file read carries blobSha and names it after the commit', async () => {
    const res = await callTool(fx.ctx, args());
    const out = outcomeOf(res);
    expect(out).toMatchObject({ outcome: 'found', commitSha: HEAD_SHA, blobSha: BLOB_SHA });
    const summary = summaryOf(res);
    expect(summary).toContain(`at main (commit ${HEAD_SHA}) (blob ${BLOB_SHA}) (20 bytes):`);
    expect(summary.indexOf('(commit ')).toBeLessThan(summary.indexOf('(blob '));
    expect(READ_COMMIT.exec(summary)?.[1]).toBe(HEAD_SHA);
  });

  it('through the tool: a ranged read carries the same id, headed lines a-b of N', async () => {
    reply = () => new Response('one\ntwo\nthree\nfour\nfive', { status: 200 });
    const res = await callTool(fx.ctx, args({ startLine: 2, endLine: 3 }));
    expect(outcomeOf(res)).toMatchObject({
      blobSha: BLOB_SHA,
      lines: { from: 2, to: 3, total: 5 },
    });
    const summary = summaryOf(res);
    expect(summary).toContain(`(commit ${HEAD_SHA}) (blob ${BLOB_SHA}), lines 2-3 of 5:`);
    expect(READ_COMMIT.exec(summary)?.[1]).toBe(HEAD_SHA);
  });

  it('through the tool: a host that gives no id answers found with blobSha null', async () => {
    objectReply = () =>
      new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
    const res = await callTool(fx.ctx, args());
    expect(outcomeOf(res)).toMatchObject({ outcome: 'found', commitSha: HEAD_SHA, blobSha: null });
    expect(summaryOf(res)).not.toContain('(blob ');
    expect(summaryOf(res)).toContain(`at main (commit ${HEAD_SHA}) (20 bytes):`);
  });

  it('renderReadFile: whole-file and ranged found answers carry blobSha', () => {
    const whole = renderReadFile({
      ...base,
      text: 'one\ntwo',
      bytes: 7,
      commitSha: SHA,
      blobSha: BLOB_SHA,
    } as never);
    expect(whole.structured).toMatchObject({ commitSha: SHA, blobSha: BLOB_SHA });
    expect(whole.summary).toContain(`at main (commit ${SHA}) (blob ${BLOB_SHA}) (7 bytes):`);

    const ranged = renderReadFile(
      { ...base, text: 'one\ntwo\nthree', bytes: 13, commitSha: SHA, blobSha: BLOB_SHA } as never,
      { startLine: 2, endLine: 2 } as never,
    );
    expect(ranged.structured).toMatchObject({ blobSha: BLOB_SHA });
    expect(ranged.summary).toContain(`(commit ${SHA}) (blob ${BLOB_SHA}), lines 2-2 of 3:`);
    expect(READ_COMMIT.exec(ranged.summary)?.[1]).toBe(SHA);
  });

  it.each([
    { name: 'no blobSha', extra: { commitSha: SHA } },
    { name: 'no commitSha', extra: { blobSha: BLOB_SHA } },
    { name: 'neither', extra: {} },
  ])('renderReadFile: a found answer with $name names no blob', ({ extra }) => {
    const { summary, structured } = renderReadFile({
      ...base,
      text: 'x',
      bytes: 1,
      ...extra,
    } as never);
    expect(structured).toMatchObject({ outcome: 'found', blobSha: null });
    expect(summary).not.toContain('(blob ');
  });

  it('atRef is unchanged: the commit parenthetical only, and the bare ref without one', () => {
    expect(atRef('main', SHA)).toBe(`main (commit ${SHA})`);
    expect(atRef('main')).toBe('main');
  });

  it.each([
    { outcome: 'found', text: 'a\u0000b', bytes: 3 },
    { outcome: 'binary', bytes: 3 },
    { outcome: 'directory', entries: [{ name: 'a.ts', type: 'file' }], truncated: false },
    { outcome: 'not_found' },
    { outcome: 'ref_not_found' },
    { outcome: 'too_large', limitBytes: 10 },
    { outcome: 'too_large', limitBytes: 10, totalLines: 4 },
    { outcome: 'unauthorized' },
    { outcome: 'invalid_path', reason: 'escapes the repository' },
    { outcome: 'unreachable', failure: 'timeout', detail: 'no response' },
    { outcome: 'repo_not_connected' },
    { outcome: 'provider_unavailable', detail: 'no App' },
    { outcome: 'repo_not_in_project', repoSet: ['acme/beta'] },
    { outcome: 'quarantined' },
  ])('a $outcome answer carries no blobSha key and names no blob', (extra) => {
    const { summary, structured } = renderReadFile({
      repoRef: 'acme/alpha',
      path: 'lib/a.ts',
      ref: 'main',
      commitSha: SHA,
      blobSha: BLOB_SHA,
      ...extra,
    } as never);
    expect(structured).not.toHaveProperty('blobSha');
    expect(summary).not.toContain('(blob ');
  });
});

// MOTIR-11533 — THE STORY GATE AT THE TOOL DOOR (Story MOTIR-11495). The
// registered tool driven as a caller drives it — the registry's server over the
// in-memory transport, a real client, real Postgres, the real service and the
// real GitHub provider, every host call replayed at the `fetch` stub, the
// provider's GraphQL object read included. The cases above prove the renderer;
// these prove what a caller of the registered tool actually receives.
describe('read_file — the blob id at the tool door (MOTIR-11533)', () => {
  // plan.py's shipped patterns, copied as literals from `prompts/plan.py`
  // (`_READ_COMMIT` and the two `found` heads of `READ_FILE_OUTCOMES`), which it
  // runs over the summary's FIRST line.
  const READ_COMMIT = /\(commit ([0-9a-f]{7,64})\)/;
  const FOUND_RANGED = /^".*" in \S+ at .*, lines (\d+)-(\d+) of \d+:/;
  const FOUND_WHOLE = /^".*" in \S+ at .*\(\d+ bytes\):/;
  const FEAT_SHA = 'feed5eed'.padEnd(40, '7');
  const FEAT_BLOB = 'd1ce'.padEnd(40, 'b');
  const TEXT = 'export const x = 1;\n';
  const firstLine = (r: CallToolResult) => summaryOf(r).split('\n')[0] ?? '';
  const gitBlobIdOf = (text: string) =>
    createHash('sha1')
      .update(`blob ${Buffer.byteLength(text)}\0${text}`)
      .digest('hex');

  /** The host's object id, keyed by the commit the expression names. */
  const idByCommit: Reply = (_url, init) => {
    const { variables } = JSON.parse(String(init?.body ?? '{}')) as {
      variables?: { expression?: string };
    };
    const commit = (variables?.expression ?? '').split(':')[0];
    const oid = commit === HEAD_SHA ? BLOB_SHA : commit === FEAT_SHA ? FEAT_BLOB : null;
    return new Response(
      JSON.stringify({ data: { repository: { object: oid ? { oid } : null } } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  beforeEach(() => {
    objectReply = idByCommit;
    resolveReply = (url) =>
      new Response(url.endsWith('/commits/feat%2Fx') ? FEAT_SHA : HEAD_SHA, { status: 200 });
  });

  it('the replayed ids are not a digest of the bytes served', () => {
    for (const id of [BLOB_SHA, FEAT_BLOB]) {
      expect(id).not.toBe(gitBlobIdOf(TEXT));
      expect(id).not.toBe(createHash('sha1').update(TEXT).digest('hex'));
    }
  });

  it.each([
    { name: 'the default branch', extra: {}, ref: 'main', commit: HEAD_SHA, blob: BLOB_SHA },
    {
      name: 'an explicit ref',
      extra: { ref: 'feat/x' },
      ref: 'feat/x',
      commit: FEAT_SHA,
      blob: FEAT_BLOB,
    },
  ])('a found read at $name answers the replayed id of the RESOLVED commit', async (c) => {
    const res = await callTool(fx.ctx, args(c.extra));
    expect(outcomeOf(res)).toMatchObject({
      outcome: 'found',
      ref: c.ref,
      commitSha: c.commit,
      blobSha: c.blob,
      text: TEXT,
    });
    const line = firstLine(res);
    expect(line).toBe(
      `"lib/x.ts" in acme/alpha at ${c.ref} (commit ${c.commit}) (blob ${c.blob}) (20 bytes):`,
    );
    expect(line.match(/\(commit /g)).toHaveLength(1);
    expect(READ_COMMIT.exec(line)?.[1]).toBe(c.commit);
    expect(FOUND_WHOLE.test(line)).toBe(true);
  });

  it('a ranged read at the same commit answers the same id, both parentheticals before lines a-b of N', async () => {
    reply = () => new Response('one\ntwo\nthree\nfour\nfive', { status: 200 });
    const whole = outcomeOf(await callTool(fx.ctx, args()));
    const res = await callTool(fx.ctx, args({ startLine: 2, endLine: 4 }));
    expect(outcomeOf(res)['blobSha']).toBe(whole['blobSha']);
    expect(outcomeOf(res)['blobSha']).toBe(BLOB_SHA);
    const line = firstLine(res);
    expect(line).toBe(
      `"lib/x.ts" in acme/alpha at main (commit ${HEAD_SHA}) (blob ${BLOB_SHA}), lines 2-4 of 5:`,
    );
    expect(READ_COMMIT.exec(line)?.[1]).toBe(HEAD_SHA);
    expect(FOUND_RANGED.exec(line)?.slice(1, 3)).toEqual(['2', '4']);
  });

  const noBlob = (res: CallToolResult) => {
    const out = outcomeOf(res);
    expect(out['blobSha'] ?? null).toBeNull();
    expect(summaryOf(res)).not.toContain('(blob ');
    return out;
  };

  it('a directory, a missing path and a NUL-bearing blob carry no id', async () => {
    reply = () =>
      new Response(
        JSON.stringify([{ name: 'x.ts', path: 'lib/x.ts', type: 'file', sha: BLOB_SHA }]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    const dir = noBlob(await callTool(fx.ctx, args({ path: 'lib' })));
    expect(dir).toMatchObject({ outcome: 'directory', entries: [{ name: 'x.ts', type: 'file' }] });

    reply = () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    expect(noBlob(await callTool(fx.ctx, args()))).toMatchObject({ outcome: 'not_found' });

    // A NUL in the text is reported as binary: no text, and no id beside it.
    reply = () => new Response('a\u0000secret', { status: 200 });
    const nulRes = await callTool(fx.ctx, args());
    expect(noBlob(nulRes)).toMatchObject({ outcome: 'binary' });
    expect(outcomeOf(nulRes)).not.toHaveProperty('text');
    expect(JSON.stringify(nulRes)).not.toContain('secret');
  });

  it('every other non-found outcome through the tool carries no id', async () => {
    const cases: [string, () => void, Record<string, unknown>?][] = [
      [
        'ref_not_found',
        () => (resolveReply = () => new Response('{}', { status: 422 })),
        { ref: 'nope' },
      ],
      [
        'too_large',
        () =>
          (reply = () =>
            new Response(JSON.stringify({ errors: [{ code: 'too_large' }] }), { status: 403 })),
      ],
      [
        'unauthorized',
        () =>
          (reply = () =>
            new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 })),
      ],
      ['invalid_path', () => undefined, { path: '../secrets.env' }],
      [
        'unreachable',
        () =>
          (reply = () => {
            throw new TypeError('fetch failed');
          }),
      ],
    ];
    for (const [outcome, setup, extra] of cases) {
      setup();
      expect(noBlob(await callTool(fx.ctx, args(extra)))).toMatchObject({ outcome });
      resolveReply = (url) =>
        new Response(url.endsWith('/commits/feat%2Fx') ? FEAT_SHA : HEAD_SHA, { status: 200 });
    }
    vi.spyOn(repoFileReadService, 'readFile').mockResolvedValueOnce({
      outcome: 'repo_not_connected',
      repoRef: 'acme/alpha',
    });
    expect(noBlob(await callTool(fx.ctx, args()))).toMatchObject({ outcome: 'repo_not_connected' });
    vi.stubEnv('GITHUB_APP_ID', '');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', '');
    _resetInstallationTokenCache();
    expect(noBlob(await callTool(fx.ctx, args()))).toMatchObject({
      outcome: 'provider_unavailable',
    });
  });

  it('the serialized found result carries no token, no download_url and no request host', async () => {
    objectReply = (url, init) => {
      // A host answer padded with what GitHub's REST envelope would carry.
      const res = idByCommit(url, init) as Response;
      return res.json().then(
        (b) =>
          new Response(
            JSON.stringify({
              ...b,
              download_url: `https://raw.githubusercontent.com/acme/alpha/x?token=${TOKEN}`,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      );
    };
    const res = await callTool(fx.ctx, args());
    const serialized = JSON.stringify(res);
    expect(serialized).toContain(BLOB_SHA);
    for (const leak of [TOKEN, 'download_url', 'api.github.com', 'raw.githubusercontent.com']) {
      expect(serialized).not.toContain(leak);
    }
  });
});

describe('windowFileText (MOTIR-13063) — the same answers as motir-ai', () => {
  const file = (n: number) =>
    Array.from({ length: n }, (_, i) => `L${String(i + 1).padStart(4, '0')}`.padEnd(99, '.')).join(
      '\n',
    );

  it('returns a read under the cap whole and uncut', () => {
    expect(windowFileText(file(10))).toMatchObject({
      from: 1,
      to: 10,
      total: 10,
      cut: false,
      notice: '',
    });
  });

  it('cuts at a line boundary, names the shown lines, the count and the next startLine, and never says to read on', () => {
    const w = windowFileText(file(506));
    expect(w.body.length).toBeLessThanOrEqual(READ_FILE_CONTENT_CAP);
    expect(w.body.split('\n')).toHaveLength(w.to);
    expect(w.notice).toContain(`Lines 1-${w.to} of 506 are shown.`);
    expect(w.notice).toContain(
      `Lines ${w.to + 1}-506 are not shown; they start at startLine ${w.to + 1}.`,
    );
    expect(w.notice).not.toMatch(/read on|re-read|read the rest/i);
  });

  it('following each named startLine in turn returns the whole file, no line missing or repeated', () => {
    const whole = file(1500);
    const seen: string[] = [];
    let start = 1;
    for (;;) {
      const w = windowFileText(whole, start);
      seen.push(...w.body.split('\n'));
      if (!w.cut) break;
      start = w.to + 1;
    }
    expect(seen.join('\n')).toBe(whole);
  });

  it('cuts inside a range and names the remainder of the range', () => {
    const w = windowFileText(file(506), 245, 500);
    expect(w.from).toBe(245);
    expect(w.notice).toContain(
      `Lines ${w.to + 1}-500 are not shown; they start at startLine ${w.to + 1}.`,
    );
    expect(windowFileText(file(506), 10, 20)).toMatchObject({ from: 10, to: 20, cut: false });
  });

  it('cuts one over-long line, says so and names the next line; a last or range-final line names none', () => {
    const w = windowFileText(`${'x'.repeat(READ_FILE_CONTENT_CAP + 10)}\nsecond\nthird`);
    expect(w).toMatchObject({ from: 1, to: 1, total: 3, cut: true });
    expect(w.body).toHaveLength(READ_FILE_CONTENT_CAP);
    expect(w.notice).toContain('Lines 2-3 are not shown; they start at startLine 2.');
    expect(windowFileText(`a\n${'y'.repeat(READ_FILE_CONTENT_CAP + 1)}`, 2).notice).toContain(
      'No later line of the range asked for remains.',
    );
    expect(windowFileText(`${'z'.repeat(READ_FILE_CONTENT_CAP + 1)}\nnext`, 1, 1).notice).toContain(
      'No later line of the range asked for remains.',
    );
  });
});

describe('truncationMarker — still the marker of read_dependency_source', () => {
  it('names the character counts', () => {
    expect(truncationMarker(24_000, 30_000)).toContain('the first 24000 of 30000 characters');
  });
});
