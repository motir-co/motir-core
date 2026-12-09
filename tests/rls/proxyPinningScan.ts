import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { classifyPinning, classifyPinningCalls, type PinningKind } from './proxyPinning';

// The proxy-pinning scanner (MOTIR-12708): every piece of SQL the web app, the
// job worker and the terminal relay can send, classified against RDS Proxy's
// pinning list (`./proxyPinning.ts`).
//
// ── What it reads ───────────────────────────────────────────────────────────
// Two layers, because SQL reaches Postgres two ways in this tree:
//
//   * a SQL-BEARING node — a `$queryRaw` / `$executeRaw` / `Prisma.sql` tagged
//     template, or the first argument of `$queryRawUnsafe` / `$executeRawUnsafe`
//     / `Prisma.raw` / a pg client's `.query(…)`. Its text is classified in
//     full (statement-start kinds like SET and LISTEN included), with each
//     `${…}` hole read as a bind parameter. An identifier argument is followed
//     to a same-file `const` initialiser.
//   * EVERY other string in the file, for the call-shaped kinds only
//     (`set_config(`, `nextval(`, `pg_advisory_lock(` …), which prose never
//     contains — so SQL built in a constant and passed along by name is seen
//     too.
//
// ── What it deliberately does NOT read ──────────────────────────────────────
// Comments (a comment explaining why `set_config` is not called is not a
// call), test files, and code the web, worker and relay never run: the
// migrations (applied over the direct address, `DATABASE_URL_UNPOOLED`), the
// operator scripts and the benches.

/** The trees the web app, the worker bundle and the relay bundle are built from. */
const SCAN_ROOTS = ['lib', 'app', 'packages'];
/** The entry files outside those trees. */
const SCAN_FILES = ['scripts/worker.ts', 'scripts/relay.ts', 'instrumentation.ts', 'proxy.ts'];

const SQL_TAGS = new Set(['$queryRaw', '$executeRaw', 'sql']);
const SQL_CALLS = new Set(['$queryRawUnsafe', '$executeRawUnsafe', 'raw', 'query']);

export interface PinningSite {
  /** repo-relative, forward slashes */
  file: string;
  line: number;
  kind: PinningKind;
  /** the SQL the kind was read off */
  statement: string;
}

/** A template's text with each `${…}` hole read as a bind parameter. */
function templateText(node: ts.TemplateLiteral): string {
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  let text = node.head.text;
  node.templateSpans.forEach((span, i) => {
    text += `$${i + 1}${span.literal.text}`;
  });
  return text;
}

function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) return templateText(node);
  return null;
}

function tagName(expr: ts.Expression): string | null {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

/** Same-file `const NAME = '<sql>'` initialisers, for an argument passed by name. */
function constStrings(sf: ts.SourceFile): Map<string, string> {
  const out = new Map<string, string>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const text = literalText(node.initializer);
      if (text !== null) out.set(node.name.text, text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Every pinning site in one source text. Exported so the guard can drive it on synthetic code. */
export function scanSourceForPinning(file: string, source: string): PinningSite[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const consts = constStrings(sf);
  const sites: PinningSite[] = [];
  const claimed = new Set<ts.Node>();
  const lineOf = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  // The site carries the SQL as written (shortened), not the classifier's
  // stripped copy, so a failure names the statement a reader will grep for.
  const push = (node: ts.Node, text: string, hits: ReturnType<typeof classifyPinning>) => {
    const statement = text.trim().replace(/\s+/g, ' ').slice(0, 200);
    for (const { kind } of hits) sites.push({ file, line: lineOf(node), kind, statement });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isTaggedTemplateExpression(node)) {
      const tag = tagName(node.tag);
      if (tag && SQL_TAGS.has(tag)) {
        claimed.add(node.template);
        const text = templateText(node.template);
        push(node, text, classifyPinning(text));
      }
    } else if (ts.isCallExpression(node)) {
      const callee = tagName(node.expression);
      const [first] = node.arguments;
      if (callee && SQL_CALLS.has(callee) && first) {
        let text = literalText(first);
        if (text !== null) claimed.add(first);
        else if (ts.isIdentifier(first)) text = consts.get(first.text) ?? null;
        if (text !== null) push(node, text, classifyPinning(text));
      }
    } else if (
      (ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateExpression(node)) &&
      !claimed.has(node)
    ) {
      const text = literalText(node) ?? '';
      push(node, text, classifyPinningCalls(text));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return sites;
}

function isScannedSource(rel: string): boolean {
  if (!/\.tsx?$/.test(rel) || rel.endsWith('.d.ts')) return false;
  if (/\.(test|spec)\.tsx?$/.test(rel)) return false;
  // packages/<name>/src only — their tests, fixtures and build output are not shipped code.
  if (rel.startsWith('packages/') && !/^packages\/[^/]+\/src\//.test(rel)) return false;
  return !rel.split('/').some((seg) => seg === '__tests__' || seg === '__fixtures__');
}

function* walk(dir: string): Generator<string> {
  for (const entry of readdirSync(dir).sort()) {
    if (entry === 'node_modules' || entry === '.next' || entry === 'dist') continue;
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) yield* walk(full);
    else yield full;
  }
}

/** Every file the scan reads, repo-relative. */
export function pinningScanFiles(root = process.cwd()): string[] {
  const files: string[] = [];
  for (const scanRoot of SCAN_ROOTS) {
    const abs = path.join(root, scanRoot);
    try {
      statSync(abs);
    } catch {
      continue;
    }
    for (const full of walk(abs)) {
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (isScannedSource(rel)) files.push(rel);
    }
  }
  for (const file of SCAN_FILES) {
    try {
      statSync(path.join(root, file));
      files.push(file);
    } catch {
      // an entry file this tree does not have
    }
  }
  return files;
}

const cache = new Map<string, PinningSite[]>();

/** Every pinning site in the code the web app, worker and relay run. Memoised per root. */
export function scanTreeForPinning(root = process.cwd()): PinningSite[] {
  const cached = cache.get(root);
  if (cached) return cached;
  const sites = pinningScanFiles(root).flatMap((file) =>
    scanSourceForPinning(file, readFileSync(path.join(root, file), 'utf8')),
  );
  cache.set(root, sites);
  return sites;
}
