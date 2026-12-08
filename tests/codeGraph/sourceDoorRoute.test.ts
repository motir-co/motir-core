import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/code-graph/source/[token]/route';
import {
  CODE_GRAPH_SOURCE_DOOR_PATH,
  CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS,
  codeGraphHandoffSourceUrl,
  signSourceDoorToken,
  type SourceDoorTarget,
} from '@/lib/codeGraph/sourceDoor';
import { _resetInstallationTokenCache } from '@/lib/github/appAuth';
import { RepoTarballUrlNotRedirectedError } from '@/lib/git';
import { codeGraphSourceDoorService } from '@/lib/services/codeGraphSourceDoorService';
import { stubAppCredentials } from '../helpers/indexFleet';

// THE CODE-GRAPH SOURCE DOOR (MOTIR-12694), end to end over its route, with GitHub
// stubbed at the HTTP boundary.
//
// The defect: a handoff carried GitHub's own archive link, which lives about five
// minutes, and the code graph downloads when a worker claims the job — so a push
// that waited longer than that failed `fetch_failed` (HTTP 404) and its commit was
// never indexed. The stub below models that link exactly: every resolve mints a NEW
// link, and a link answers only for five minutes after it was minted.

const COMMIT = 'c0ffee'.padEnd(40, '1');
const TARGET: SourceDoorTarget = {
  provider: 'github',
  installationId: '4242',
  owner: 'moooon',
  name: 'motir-core',
  commit: COMMIT,
};
const HANDED_AT = new Date('2026-12-08T15:25:43.000Z');
/** GitHub's archive link lifetime, as the 2026-12-08 failures measured it. */
const LINK_LIFETIME_MS = 5 * 60_000;
const MINUTE = 60_000;

interface MintedLink {
  url: string;
  mintedAt: number;
}

const github: {
  /** What `/tarball/<ref>` answers: a redirect to a fresh link, or this status. */
  tarballStatus: number | null;
  links: MintedLink[];
  tarballRefs: string[];
} = { tarballStatus: null, links: [], tarballRefs: [] };

/** Would the host still serve `url` now? Only a link younger than five minutes. */
function linkAnswers(url: string): boolean {
  const link = github.links.find((l) => l.url === url);
  return link !== undefined && Date.now() - link.mintedAt < LINK_LIFETIME_MS;
}

const consoleLines: string[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(HANDED_AT);
  vi.stubEnv('BETTER_AUTH_SECRET', 'source-door-route-secret');
  vi.stubEnv('MOTIR_BASE_URL', 'https://app.motir.test');
  stubAppCredentials();
  _resetInstallationTokenCache();
  github.tarballStatus = null;
  github.links = [];
  github.tarballRefs = [];
  consoleLines.length = 0;
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map(String).join(' '));
    });
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string): Promise<Response> => {
      const parsed = new URL(String(url));
      if (parsed.pathname.endsWith('/access_tokens')) {
        return Response.json(
          {
            token: 'ghs_installation_token',
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          },
          { status: 201 },
        );
      }
      const tarball = /\/repos\/moooon\/motir-core\/tarball\/([^/]+)$/.exec(parsed.pathname);
      if (tarball) {
        github.tarballRefs.push(decodeURIComponent(tarball[1]!));
        if (github.tarballStatus !== null) {
          return Response.json({ message: 'Not Found' }, { status: github.tarballStatus });
        }
        const link = {
          url: `https://codeload.github.com/moooon/motir-core/legacy.tar.gz/${COMMIT}?token=link-${String(github.links.length + 1)}`,
          mintedAt: Date.now(),
        };
        github.links.push(link);
        return new Response(null, { status: 302, headers: { location: link.url } });
      }
      throw new Error(`unexpected fetch to ${parsed.href}`);
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** GET the door at `url`, the way the code graph's fetcher does. */
async function openDoor(url: string): Promise<Response> {
  const prefix = `https://app.motir.test${CODE_GRAPH_SOURCE_DOOR_PATH}/`;
  expect(url.startsWith(prefix)).toBe(true);
  const token = url.slice(prefix.length);
  return GET(new Request(url), { params: Promise.resolve({ token }) });
}

describe('a job claimed after its first link has expired is served a fresh one', () => {
  it('the handoff carries the door, and a worker claiming 30 minutes later is redirected to a live link', async () => {
    // The handoff: the preflight resolves GitHub's link once, and the URL handed
    // over is the door, not that link.
    const handed = await codeGraphHandoffSourceUrl(TARGET);
    expect(github.tarballRefs).toEqual([COMMIT]);
    const firstLink = github.links[0]!.url;
    expect(handed).not.toContain('codeload');
    expect(handed).not.toContain(firstLink);

    // Thirty minutes in the queue: the link GitHub gave at the handoff is dead.
    vi.setSystemTime(HANDED_AT.getTime() + 30 * MINUTE);
    expect(linkAnswers(firstLink)).toBe(false);

    const answer = await openDoor(handed);
    expect(answer.status).toBe(302);
    const location = answer.headers.get('location')!;
    expect(location).not.toBe(firstLink);
    expect(linkAnswers(location)).toBe(true);
    // Minted at the commit the handoff named, never at a branch.
    expect(github.tarballRefs).toEqual([COMMIT, COMMIT]);
    expect(answer.headers.get('cache-control')).toBe('no-store');
    expect(answer.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('every GET resolves afresh, so a fetch retried an hour later still gets a live link', async () => {
    const handed = await codeGraphHandoffSourceUrl(TARGET);
    vi.setSystemTime(HANDED_AT.getTime() + 10 * MINUTE);
    const first = (await openDoor(handed)).headers.get('location')!;
    vi.setSystemTime(HANDED_AT.getTime() + 70 * MINUTE);
    expect(linkAnswers(first)).toBe(false);
    const second = (await openDoor(handed)).headers.get('location')!;
    expect(second).not.toBe(first);
    expect(linkAnswers(second)).toBe(true);
  });

  it('serves the door until the last second of its day, and refuses it after', async () => {
    const handed = await codeGraphHandoffSourceUrl(TARGET);
    vi.setSystemTime(HANDED_AT.getTime() + (CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS - 1) * 1000);
    expect((await openDoor(handed)).status).toBe(302);
    vi.setSystemTime(HANDED_AT.getTime() + CODE_GRAPH_SOURCE_DOOR_TTL_SECONDS * 1000);
    const expired = await openDoor(handed);
    expect(expired.status).toBe(404);
    expect(await expired.json()).toEqual({ error: 'not_found' });
  });
});

describe('a source that really is missing still fails', () => {
  it.each([404, 410, 422, 451])('GitHub answering %i is a 404 from the door', async (status) => {
    const handed = await codeGraphHandoffSourceUrl(TARGET);
    github.tarballStatus = status;
    const answer = await openDoor(handed);
    expect(answer.status).toBe(404);
    expect(await answer.json()).toEqual({ error: 'not_found' });
  });

  it('a host that cannot be asked is a 502, which the same address survives on a retry', async () => {
    const handed = await codeGraphHandoffSourceUrl(TARGET);
    github.tarballStatus = 500;
    const unavailable = await openDoor(handed);
    expect(unavailable.status).toBe(502);
    expect(await unavailable.json()).toEqual({ error: 'source_unavailable' });

    github.tarballStatus = null;
    expect((await openDoor(handed)).status).toBe(302);
  });

  it('the preflight fails the handoff itself when GitHub has no archive at the commit', async () => {
    github.tarballStatus = 404;
    await expect(codeGraphHandoffSourceUrl(TARGET)).rejects.toBeInstanceOf(
      RepoTarballUrlNotRedirectedError,
    );
  });

  it('a network failure is a 502, logged without its detail', async () => {
    const handed = await codeGraphHandoffSourceUrl(TARGET);
    vi.mocked(fetch).mockRejectedValueOnce(new Error('connect ECONNRESET 140.82.112.3:443'));
    const answer = await openDoor(handed);
    expect(answer.status).toBe(502);
    expect(consoleLines.filter((l) => l.includes('ECONNRESET'))).toEqual([]);
  });

  it('a failure the door does not classify is not swallowed into a 404 or a 502', async () => {
    const handed = await codeGraphHandoffSourceUrl(TARGET);
    vi.spyOn(codeGraphSourceDoorService, 'open').mockRejectedValueOnce(new TypeError('boom'));
    await expect(openDoor(handed)).rejects.toThrow('boom');
  });

  it('a host with no archive capability is a 404, not a retry', async () => {
    const token = signSourceDoorToken({ ...TARGET, provider: 'gitlab' });
    const answer = await GET(new Request(`https://app.motir.test/x/${token}`), {
      params: Promise.resolve({ token }),
    });
    expect(answer.status).toBe(404);
    expect(github.tarballRefs).toEqual([]);
  });
});

describe('the door is opened by its token alone, and reaches only what it names', () => {
  it.each([
    ['forged', () => `${signSourceDoorToken(TARGET).split('.')[0]!}.${'A'.repeat(43)}`],
    ['malformed', () => 'not-a-token'],
  ])('a %s token is a 404 that asks GitHub nothing', async (_label, token) => {
    const raw = token();
    const answer = await GET(new Request(`https://app.motir.test/x/${raw}`), {
      params: Promise.resolve({ token: raw }),
    });
    expect(answer.status).toBe(404);
    expect(github.tarballRefs).toEqual([]);
  });

  it('a token for one repository and commit resolves that repository at that commit only', async () => {
    const other = 'beef'.padEnd(40, '2');
    const token = signSourceDoorToken({ ...TARGET, commit: other });
    await GET(new Request(`https://app.motir.test/x/${token}`), {
      params: Promise.resolve({ token }),
    });
    expect(github.tarballRefs).toEqual([other]);
  });

  it('no log line carries the door token or the link it redirects to', async () => {
    const handed = await codeGraphHandoffSourceUrl(TARGET);
    const token = handed.slice(handed.lastIndexOf('/') + 1);
    await openDoor(handed);
    github.tarballStatus = 500;
    await openDoor(handed);
    github.tarballStatus = 404;
    await openDoor(handed);
    await openDoor(
      `https://app.motir.test${CODE_GRAPH_SOURCE_DOOR_PATH}/forged.${token.split('.')[1]!}`,
    );
    expect(consoleLines.length).toBeGreaterThan(0);
    for (const line of consoleLines) {
      expect(line).not.toContain(token);
      expect(line).not.toContain(token.split('.')[1]!);
      expect(line).not.toContain('link-');
    }
  });
});
