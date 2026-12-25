#!/usr/bin/env node
// MOTIR-5035 — enumerate every PAGE-ROOTED strict locator under `tests/e2e/**`.
//
// ── The defect this measures ────────────────────────────────────────────────
// React keeps the PREVIOUS subtree mounted while the new one streams, and
// Playwright resolves locators BEFORE filtering on visibility. So a locator
// rooted at `page` can match a node the author never knew was there:
//
//   1. the transient VISIBLE double subtree        (MOTIR-3692)
//   2. the OUTGOING subtree on a navigation        (MOTIR-3737, MOTIR-5035)
//   3. React's hidden `S:0` SSR staging block      (MOTIR-3929)
//
// `getByRole` is immune to all three, because the accessibility tree excludes
// the hidden copy — `tests/e2e/_helpers/settle.ts` says so, and Playwright
// prints the role alias in its own failure text. Six sites have cost a
// merge-queue slot; a queue failure EJECTS the pull request with nothing red on
// it to explain why.
//
// ── Why this is a SCRIPT and not a number in a card ─────────────────────────
// A count is dated evidence; a predicate re-evaluates itself. The card that
// commissioned this sweep was sized from a figure in `motir-core/CLAUDE.md`
// ("30 assertions across 17 spec files") that measures something else entirely
// — how many assertions went red when ONE route-group boundary was added — and
// the real population is ~50x that. So the authority here is this file, and
// `tests/helpers/pageLocatorInventory.json` is its dated output.
//
//   node scripts/enumerate-page-locators.mjs --ref origin/main
//   node scripts/enumerate-page-locators.mjs --worktree --out tests/helpers/pageLocatorInventory.json
//
// ── TWO entry points, ONE predicate ─────────────────────────────────────────
// `--ref` reads a COMMIT (`git ls-tree` + `git show`), so a count cannot pick up
// uncommitted edits in whichever worktree it is run from — that is what makes a
// number in a card checkable, and it is why there is no directory-walk default.
//
// `--worktree` reads the CHECKED-OUT tree, and exists for MOTIR-5037's guard,
// which must rule on the merge commit CI built — a ref nobody can name in
// advance. Sharing this scanner is the point: two copies of the predicate is how
// the inventory and the guard come to disagree about what the population is.
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** The non-role `getBy*` family. Each addresses a node by something the DOM may
 *  legitimately carry twice while a page is mid-navigation or mid-stream.
 *
 *  ⚠️ `getByPlaceholder` is here and MOTIR-5035 did not originally name it. A
 *  placeholder is an accessible name of last resort, so the locator is page-level
 *  and strict in exactly the way the other three are — 63 sites the card's own
 *  predicate would have missed. Name the aliases, and let the union win.
 *
 *  ⚠️ `locator` is the FIFTH arm, and the family is no longer only `getBy*`
 *  (MOTIR-13432). A CSS selector matches React's hidden copy exactly as a test id
 *  does: `page.locator('[data-review-to-run]').filter({ hasText })` threw on the
 *  live row and its `S:0` copy (MOTIR-13430) while this list stayed silent. */
const METHODS = ['getByTestId', 'getByText', 'getByLabel', 'getByPlaceholder', 'locator'];

/** The FIFTH exemption: a selector for the document's own root. A document holds
 *  one `<html>` and one `<body>`, and React streams its copies INSIDE the body, so
 *  neither can resolve to two elements. Attributes, classes and an id on that one
 *  element change nothing; a combinator (`body > div`) selects something else and
 *  is ruled like any other selector. */
const DOCUMENT_ROOT = /^(['"`])(?:html|body)(?:[.#][\w-]+|\[[^\]]*\])*\1$/;

/** A chain that leaves the root behind. `page.locator('body').getByText(X)`
 *  resolves X, which doubles as it would from `page`, and `.or()` can add a second
 *  match. `.filter()` and `.and()` only narrow, so they stay on the one element. */
const NARROWS = /^\s*\.\s*(?:filter|and)\s*\(/;
const DESCENDS = /^\s*\.\s*(?:getBy[A-Z]\w*|locator|or)\s*\(/;

/** Is this call the document root itself, still the root at the end of its chain? */
function isDocumentRoot(method, arg, tail) {
  if (method !== 'locator' || arg === null || !DOCUMENT_ROOT.test(arg)) return false;
  let rest = skipTrivia(tail);
  while (NARROWS.test(rest)) {
    const end = endOfCall(rest, rest.indexOf('('));
    if (end === -1) return false;
    rest = skipTrivia(rest.slice(end));
  }
  return !DESCENDS.test(rest);
}

/** `.first()` / `.nth()` / `.last()` resolve to ONE element, so strict mode
 *  cannot fire on them. They are ENUMERATED and marked exempt rather than
 *  dropped, so this file and MOTIR-5037's guard cannot disagree about what the
 *  population is — the guard exempts the same three by name.
 *
 *  ⚠️ `.filter()` is NOT here, deliberately. It narrows the match set without
 *  guaranteeing one element, so a filtered locator still throws strict mode.
 *  `.filter(…).first()` does not: the builders before the resolver resolve nothing
 *  (see `CHAINED`), so `chainExemption` reads through them (MOTIR-13459). */
const RESOLVERS = ['first', 'nth', 'last'];

/** The FOURTH exemption, and it is the SAME mechanism as the three above rather
 *  than a new rule (MOTIR-5186). Strict mode fires when a locator that must
 *  resolve to ONE element resolves to several. `.first()` / `.nth()` / `.last()`
 *  are exempt because they pick one; **`toHaveCount` is exempt because it never
 *  asks for one** — the matcher resolves the WHOLE match set and asserts its
 *  size, so a duplicated subtree changes the NUMBER rather than throwing. There
 *  is nothing for strict mode to violate.
 *
 *  It was applied to three of its four instances for a period, and the fourth is
 *  the most common: 169 of 1189 ruled rows at `faeb26e61`. The cost of leaving it
 *  out was not cosmetic — the allow-list overstated the convertible debt by 14%,
 *  and a NEW absence assertion was UNWRITABLE, because the guard refused it as a
 *  new page-rooted site while `docs/decisions/page-rooted-locator-disposition.md`
 *  told its author to leave it page-rooted and the allow-list may only shrink.
 *
 *  ⚠️ Converting one would also make the test prove strictly LESS: the claim is
 *  that a string is absent from the DOCUMENT, and a role filter or a subtree
 *  scope narrows exactly the thing being quantified over.
 *
 *  ⚠️ Read on the PARSED TAIL, never on the raw line. A line regex reproduces the
 *  proxy this exemption's own population was first estimated with — it matches a
 *  neighbouring `toHaveCount` that belongs to a different locator, and misses one
 *  the formatter wrapped. `usageOf`'s own comment records the same limit. */
const COUNT_MATCHER = /^\s*\.\s*(?:not\s*\.\s*)?toHaveCount\s*\(/;

/** Locator BUILDERS, which compose lazily into one selector and resolve nothing.
 *  A chain of them before the matcher therefore cannot throw either, so the
 *  count check skips them — `page.getByTestId(X).getByText(Y)` counted is as
 *  immune as `page.getByText(Y)` counted. */
const CHAINED = [
  'getByRole',
  'getByTestId',
  'getByText',
  'getByLabel',
  'getByPlaceholder',
  'getByTitle',
  'getByAltText',
  'locator',
  'filter',
  'and',
  'or',
];

/** Is the locator that ends here the argument of a `toHaveCount` assertion?
 *
 *  `rest` starts right after the locator, so a `)` is `expect(`'s own close and a
 *  `,` starts its message — or the trailing comma the formatter adds when it wraps
 *  the argument. The close is WALKED to rather than searched for: the text runs to
 *  the end of the file, and a search would find a later statement's `toHaveCount`. */
function isCounted(rest) {
  if (!/^[,)]/.test(rest)) return false;
  const close = endOfCall(`(${rest}`, 0);
  return close !== -1 && COUNT_MATCHER.test(skipTrivia(rest.slice(close - 1)));
}

/** Why this locator's chain cannot throw, or null when it can.
 *
 *  Walks the builders and stops at the first thing that is not one, so a site is
 *  read the same however the formatter laid it out. These are all exempt:
 *    `page.getByText(X).first()`
 *    `page.locator(X).filter(Y).first()`
 *    `expect(page.getByText(X)).toHaveCount(0)`
 *    `expect(page.getByText(X), 'msg').toHaveCount(0)`
 *    `expect(page.getByTestId(X).getByText(Y)).toHaveCount(0)` */
function chainExemption(tail) {
  let rest = skipTrivia(tail);
  for (;;) {
    if (isCounted(rest)) return '.toHaveCount()';
    const hop = /^\.\s*([A-Za-z]\w*)\s*\(/.exec(rest);
    if (!hop) return null;
    if (RESOLVERS.includes(hop[1])) return `.${hop[1]}()`;
    if (!CHAINED.includes(hop[1])) return null;
    const end = endOfCall(rest, hop[0].length - 1);
    if (end === -1) return null;
    rest = skipTrivia(rest.slice(end));
  }
}

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const REF = argOf('--ref', 'HEAD');
const OUT = argOf('--out', null);
/** Scan the CHECKED-OUT tree instead of a ref.
 *
 *  ⚠️ This exists for MOTIR-5037, and it is not a convenience. A guard has to
 *  rule on the tree it is running against — the merge commit CI built, which is
 *  a ref nobody can name in advance — so a ref-only tool could not be shared
 *  with it, and the guard would have to grow a SECOND copy of this predicate.
 *  Two predicates for one rule is how the inventory and the guard come to
 *  disagree about what the population is. One scanner, two entry points. */
const WORKTREE = args.includes('--worktree');

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** Walk forward from the '(' of a call and return the index just past its
 *  matching ')'. Quote- and template-aware, so a paren inside a string literal
 *  does not close the call. Returns -1 when the text ends before the call does. */
function endOfCall(line, openIdx) {
  let depth = 0;
  let quote = null;
  let regex = false;
  let charClass = false;
  for (let i = openIdx; i < line.length; i++) {
    const c = line[i];

    // ⚠️ REGEX LITERALS COME FIRST, and they are not a nicety. Playwright specs
    // are full of `page.getByText(/It's yours\./)`, and an apostrophe inside a
    // pattern opens a phantom string that swallows the rest of the line — five
    // sites in this suite. A scanner that treats `'` as a quote everywhere
    // reports those rows with a null argument and an unstable key.
    if (regex) {
      if (c === '\\') i++;
      else if (c === '[') charClass = true;
      else if (c === ']') charClass = false;
      else if (c === '/' && !charClass) regex = false;
      continue;
    }
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }

    // A comment inside the call: an apostrophe in it is not a quote.
    if (c === '/' && (line[i + 1] === '/' || line[i + 1] === '*')) {
      const close = line[i + 1] === '/' ? line.indexOf('\n', i) : line.indexOf('*/', i + 2);
      if (close === -1) return -1;
      i = line[i + 1] === '/' ? close : close + 1;
      continue;
    }
    if (c === '/') {
      // A `/` opening an ARGUMENT is a pattern; a `/` after a value is
      // division. Only the first can occur where this scanner is looking.
      const prev = line.slice(openIdx, i).trimEnd().slice(-1);
      if (prev === '' || '(,=:[&|!?+{;'.includes(prev)) regex = true;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Whitespace, line breaks and comments: what the formatter may put between two
 *  links of a chain without changing it. */
const TRIVIA = String.raw`(?:\s|//[^\n]*\n|/\*[\s\S]*?\*/)*`;
const LEADING_TRIVIA = new RegExp(`^${TRIVIA}`);
const skipTrivia = (s) => s.replace(LEADING_TRIVIA, '');

/** Every call of one of these methods whose receiver is `page` itself, wherever
 *  the formatter put the line break.
 *
 *  ⚠️ OVER THE WHOLE SOURCE, NEVER LINE BY LINE (MOTIR-13459). Prettier breaks a
 *  chain that is too long right after its receiver, so `page` ends one line and
 *  `.locator(` starts the next. A scan for `page.locator(` within a line never saw
 *  those: 84 standing sites, and any new one passed the guard.
 *
 *  `page` must be the whole receiver: `subPage.getByText(` is a different object
 *  and is not necessarily page-rooted. */
const pageCalls = (methods) =>
  new RegExp(`(?<![\\w$.])page${TRIVIA}\\.\\s*(${methods.join('|')})\\(`, 'g');

/** A quoted string, a comment, or a line break with the space around it. The
 *  strings are listed so that nothing inside one is taken for the other two. */
const ARG_TOKEN =
  /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`|(?<=^|\s)\/\/[^\n]*(?=\n)|\/\*[\s\S]*?\*\/|,?\s*\n\s*/g;

/** Undo what wrapping an argument adds, so a call keys identically however it is
 *  laid out: the line breaks, the indentation, and the trailing comma before a
 *  closing bracket. An argument on one line is already in that form. */
function normalizeArg(raw) {
  const arg = raw.trim().replace(/,$/, '');
  if (!arg.includes('\n')) return arg.replace(/\s+/g, ' ');
  return arg
    .replace(ARG_TOKEN, (token, at) => {
      if (/^['"`]/.test(token)) return token;
      if (/^\/[/*]/.test(token)) return '';
      const next = arg[at + token.length];
      if (next === '}') return ' ';
      if (next === ')' || next === ']') return '';
      if (token.startsWith(',')) return ', ';
      return next === '.' || '(['.includes(arg[at - 1]) ? '' : ' ';
    })
    .replace(/\s+/g, ' ');
}

/** What the line DOES with the locator. Informational only — every row below is
 *  in the population regardless, because a locator bound to a `const` on one
 *  line is asserted or acted on a few lines later, and a per-line classifier
 *  cannot see that. Over-reporting is the safe direction here. */
function usageOf(before) {
  if (/\bexpect\(\s*$/.test(before)) return 'expect';
  const line = before.slice(before.lastIndexOf('\n') + 1);
  if (/\b(const|let|var|return)\b|=>\s*$/.test(line)) return 'binding';
  return 'other';
}

const ACTIONS =
  /^\s*\.\s*(click|fill|press|check|uncheck|selectOption|hover|focus|blur|type|tap|dblclick|setInputFiles|scrollIntoViewIfNeeded)\s*\(/;

const files = (
  WORKTREE
    ? git('ls-files', '--cached', '--others', '--exclude-standard', 'tests/e2e')
    : git('ls-tree', '-r', '--name-only', REF, 'tests/e2e')
)
  .split('\n')
  .filter((f) => f.endsWith('.ts'))
  .sort();

const readFile = (path) => (WORKTREE ? readFileSync(path, 'utf8') : git('show', `${REF}:${path}`));

const rows = [];
const alertRows = [];
/** Occurrence counter, so two identical locators in one file get stable,
 *  distinguishable keys. The key is deliberately NOT the line number: a line
 *  number rots the moment anyone inserts a line above it, and MOTIR-5037's
 *  allow-list is asserted tight in both directions — a key that rots turns the
 *  suite red on work that was correct. */
const seen = new Map();

for (const file of files) {
  const src = readFile(file);

  /** One call the scan matched: its argument, and the text after its `)`. A call
   *  that never closes has neither, and is counted in `totals.unresolved`. */
  const readCall = (match) => {
    const at = match.index;
    const open = at + match[0].length - 1;
    const end = endOfCall(src, open);
    const closed = end !== -1;
    return {
      line: src.slice(0, at).split('\n').length,
      before: src.slice(0, at),
      arg: closed ? normalizeArg(src.slice(open + 1, end - 1)) : null,
      tail: closed ? src.slice(end) : '',
      wrapped: src.slice(at, closed ? end : open).includes('\n'),
      unresolved: !closed,
    };
  };

  // The non-role family: the `getBy*` four and `page.locator(…)`.
  for (const match of src.matchAll(pageCalls(METHODS))) {
    const method = match[1];
    const { line, before, arg, tail, wrapped, unresolved } = readCall(match);
    const exempt =
      chainExemption(tail) ?? (isDocumentRoot(method, arg, tail) ? 'document root' : null);

    const key = `${file}::${method}::${arg ?? '<unresolved>'}`;
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);

    rows.push({
      id: `${key}::${n}`,
      file,
      method,
      arg,
      occurrence: n,
      line,
      exempt,
      usage: ACTIONS.test(tail) ? 'action' : usageOf(before),
      wrapped,
      unresolved,
    });
  }

  // The ALERT arm, different in mechanism and identical in shape to the family
  // above: Radix's `Toast.Provider` keeps an empty `role="alert"` live region
  // mounted for the life of the authed shell, so a PAGE-LEVEL
  // `toHaveCount(0)` against it can never pass.
  for (const match of src.matchAll(pageCalls(['getByRole']))) {
    const { line, arg, tail } = readCall(match);
    if (!arg || !/^['"`]alert['"`]/.test(arg)) continue;
    const chain = skipTrivia(tail);
    const hopEnd = endOfCall(chain, chain.indexOf('('));
    alertRows.push({
      file,
      line,
      arg,
      narrowed: /^\.\s*(filter|first|nth|last)\s*\(/.test(chain)
        ? chain.slice(0, hopEnd).replace(/\s+/g, ' ').slice(0, 40)
        : null,
      isCount: chainExemption(tail) === '.toHaveCount()',
    });
  }
}

const byMethod = Object.fromEntries(
  METHODS.map((m) => [
    m,
    {
      total: rows.filter((r) => r.method === m).length,
      ruled: rows.filter((r) => r.method === m && !r.exempt).length,
    },
  ]),
);

const inventory = {
  $schema: 'MOTIR-5035 page-locator inventory',
  generatedBy: 'scripts/enumerate-page-locators.mjs',
  command: WORKTREE
    ? 'node scripts/enumerate-page-locators.mjs --worktree'
    : `node scripts/enumerate-page-locators.mjs --ref ${REF}`,
  // After this file's own pull request has merged, `--ref origin/main`
  // reproduces it exactly; `base` is what it was generated ON TOP of.
  ref: WORKTREE ? 'working tree' : git('rev-parse', REF).trim(),
  base: git('rev-parse', WORKTREE ? 'HEAD' : REF).trim(),
  refName: WORKTREE ? 'working tree' : REF,
  note: [
    'DATED EVIDENCE, not a contract. The PREDICATE is the script named above;',
    'this file is what it returned at the ref named above. Re-run it rather than',
    'hand-editing a row. MOTIR-5037 seeds its allow-list from `rows` and asserts',
    'it tight in both directions, so a row that stops describing the tree must be',
    'REMOVED by whoever fixed the site — which is the ratchet.',
    '⚠️ THE COUNT ARM JOINED THE EXEMPTION ON 2026-09-11 (MOTIR-5186): a',
    'page-rooted locator whose parsed tail ends in a `toHaveCount` assertion is',
    'now `exempt: ".toHaveCount()"`, on the SAME mechanism as `.first()` /',
    '`.nth()` / `.last()` — the matcher resolves the whole match set instead of',
    'asking for one element, so strict mode has nothing to violate. It moved 169',
    'of 1189 ruled rows (14.2%, 78 files) out of the ruled set at faeb26e61;',
    '`totals.ruled` and `byMethod.*.ruled` drop by exactly that and `totals.rows`',
    'is unchanged, because an exempt row is enumerated rather than dropped.',
    '⚠️ `page.locator(…)` JOINED AS THE FIFTH ARM ON 2026-12-24 (MOTIR-13432),',
    'so counts taken before that date cover four arms and are not comparable. A',
    'selector for the document root (`html`, `body`) is `exempt: "document root"`.',
    '⚠️ A CHAIN THE FORMATTER WRAPS AFTER `page` IS SEEN SINCE 2026-12-24',
    '(MOTIR-13459), and its whole chain is read, so counts taken before that date',
    'miss those sites and are not comparable.',
  ].join(' '),
  remedy:
    "getByRole(<role>, { name }) — the accessibility tree excludes the streamed and outgoing copies. Where the node carries no role, scope to a live subtree instead (a dialog, a named region, page.getByRole('main')).",
  filesScanned: files.length,
  filesWithRows: new Set(rows.map((r) => r.file)).size,
  filesWithRuledRows: new Set(rows.filter((r) => !r.exempt).map((r) => r.file)).size,
  totals: {
    rows: rows.length,
    ruled: rows.filter((r) => !r.exempt).length,
    exempt: rows.filter((r) => r.exempt).length,
    wrapped: rows.filter((r) => r.wrapped).length,
    unresolved: rows.filter((r) => r.unresolved).length,
  },
  byMethod,
  alertAudit: {
    finding:
      'ZERO sites to fix, measured rather than assumed. Radix\'s Toast.Provider keeps an EMPTY role="alert" live region mounted for the life of the authed shell, so a page-level toHaveCount(0) against it can never pass. Every count site in the suite is already scoped to a container, several carrying comments that name this fact. The page-rooted uses that remain are .filter({ hasText }) narrowings, which are not counts.',
    pageRootedCounts: alertRows.filter((r) => r.isCount && !r.narrowed).length,
    rows: alertRows,
  },
  rows,
};

const json = `${JSON.stringify(inventory, null, 2)}\n`;
if (OUT) {
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, json);
  process.stderr.write(
    `${rows.length} rows (${inventory.totals.ruled} ruled, ${inventory.totals.exempt} exempt) ` +
      `across ${files.length} files at ${inventory.ref.slice(0, 9)} → ${OUT}\n`,
  );
} else {
  process.stdout.write(json);
}
