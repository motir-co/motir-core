import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { stripComments } from '../../helpers/importGraph';

// THE GUARD on every `/api/gateway` route (Story MOTIR-12632 · Subtask
// MOTIR-12645). The gateway website's door is bearer-only, and what makes a
// bearer good there is one of the two access helpers: `requireGatewayPerson`
// (a live gateway token for a person who may use it) or `requireGatewayOrg`
// (that, plus the org they chose). A route added under `app/api/gateway` that
// forgets them would serve whoever asks — so every exported method handler of
// every route file there must call one, in its own body, with comments
// stripped so a commented-out call does not count.
//
// The scan is bounded to `app/api/gateway` (a handful of files, never the tree).
// It fails on a route that does not call a helper, on a handler it cannot read
// (a re-export), and on finding no routes at all — an empty scan proves
// nothing, and is what a moved folder would look like.

const GATEWAY_API = resolve(__dirname, '../../../app/api/gateway');
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
const HELPERS = /\b(?:requireGatewayPerson|requireGatewayOrg)\s*\(/;

function routeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const at = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...routeFiles(at));
    else if (entry.name === 'route.ts' || entry.name === 'route.tsx') out.push(at);
  }
  return out.sort();
}

/** The method handlers a route source exports, each with its own body text —
 * from its `export` to the next top-level `export` (or the end). */
function handlersOf(source: string): Array<{ method: string; body: string | null }> {
  const code = stripComments(source);
  const found: Array<{ method: string; body: string | null }> = [];
  const starts = [...code.matchAll(/^[ \t]*export\s/gm)].map((m) => m.index!);
  for (const method of METHODS) {
    const decl = new RegExp(
      `^[ \\t]*export\\s+(?:async\\s+)?(?:function\\s+${method}\\b|(?:const|let|var)\\s+${method}\\b)`,
      'm',
    ).exec(code);
    if (decl) {
      const end = starts.find((s) => s > decl.index) ?? code.length;
      found.push({ method, body: code.slice(decl.index, end) });
      continue;
    }
    // `export { GET } …` / `export { handler as GET }`: the body is elsewhere.
    if (new RegExp(`^[ \\t]*export\\s*\\{[^}]*\\b${method}\\b[^}]*\\}`, 'm').test(code)) {
      found.push({ method, body: null });
    }
  }
  return found;
}

/** Every unguarded handler under `root`, as `<file> <METHOD>`, and the routes seen. */
function scan(root: string): { routes: string[]; unguarded: string[] } {
  const routes = routeFiles(root);
  const unguarded: string[] = [];
  for (const file of routes) {
    const name = relative(root, file);
    const handlers = handlersOf(readFileSync(file, 'utf8'));
    if (handlers.length === 0) unguarded.push(`${name} (no method handler found)`);
    for (const { method, body } of handlers) {
      if (body === null) unguarded.push(`${name} ${method} (re-exported: body not checked)`);
      else if (!HELPERS.test(body)) unguarded.push(`${name} ${method}`);
    }
  }
  return { routes, unguarded };
}

/** The guard's verdict, as the test asserts it. */
function assertEveryGatewayRouteGuarded(root: string): string[] {
  const { routes, unguarded } = scan(root);
  expect(routes.length, `no route files under ${root}`).toBeGreaterThan(0);
  expect(unguarded, 'gateway routes that call neither access helper').toEqual([]);
  return routes;
}

const temps: string[] = [];
function fakeGatewayApi(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'gateway-route-guard-'));
  temps.push(root);
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}
afterAll(() => {
  for (const root of temps) rmSync(root, { recursive: true, force: true });
});

const GUARDED = `
export async function GET(req: Request) {
  const person = await requireGatewayPerson(req);
  return Response.json(person);
}
`;

describe('every /api/gateway route calls a gateway access helper', () => {
  it('holds for the routes in the tree', () => {
    const routes = assertEveryGatewayRouteGuarded(GATEWAY_API);
    expect(routes.map((r) => relative(GATEWAY_API, r))).toContain('account/route.ts');
  });

  it('fails on a made-up route that calls neither helper', () => {
    const root = fakeGatewayApi({
      'account/route.ts': GUARDED,
      'usage/route.ts': `
        // requireGatewayOrg(req) — a comment is not a call
        export async function GET(req: Request) {
          return Response.json({ open: true });
        }
        export const POST = async (req: Request) => {
          const { person, org } = await requireGatewayOrg(req, { billing: true });
          return Response.json({ person, org });
        };
      `,
    });
    expect(scan(root).unguarded).toEqual(['usage/route.ts GET']);
    expect(() => assertEveryGatewayRouteGuarded(root)).toThrow();
  });

  it('fails on a handler whose body is somewhere else', () => {
    const root = fakeGatewayApi({
      'plans/route.ts': `
        import { handler } from './handler';
        export { handler as DELETE };
      `,
    });
    expect(scan(root).unguarded).toEqual(['plans/route.ts DELETE (re-exported: body not checked)']);
  });

  it('fails on a route file with no handler it can read', () => {
    const root = fakeGatewayApi({ 'empty/route.ts': `export const dynamic = 'force-dynamic';\n` });
    expect(scan(root).unguarded).toEqual(['empty/route.ts (no method handler found)']);
  });

  it('fails when it finds no routes at all', () => {
    const root = fakeGatewayApi({ 'README.md': 'nothing here' });
    expect(() => assertEveryGatewayRouteGuarded(root)).toThrow(/no route files/);
  });
});
