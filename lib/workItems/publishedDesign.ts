/**
 * READING WHAT "the published …" NAMES (MOTIR-13257).
 *
 * "the published" is a post-merge tell because a merge publishes a package, an
 * image or a page. A DESIGN is different: a finished blocker published it before
 * the work started, so a criterion that names one is satisfiable inside the pull
 * request. The noun decides which of the two a criterion means, and it is rarely
 * the next word — "the published progress design's element names", "the published
 * build page mock". So the noun PHRASE is read: word by word, until a design or
 * mock is named, or until the phrase ends. A word that can be part of a name
 * ("sign in", "runs") is judged by the words beside it.
 *
 * ⚠️ ONE RULE IN THREE HOMES. motir-ai `src/llm/treeGeneration/publishedDesign.ts`
 * and motir-core `lib/workItems/publishedDesign.ts` are the same file, and
 * motir-meta `prompts/plan.py` (`names_published_design`) is its twin. Change all
 * three together: each home's test holds the word lists and the same examples.
 */

/** The nouns that name a design. */
export const DESIGN_NOUNS = ['design', 'designs', 'mock', 'mocks', 'mockup', 'mockups'] as const;

/**
 * What a design noun does NOT name when one of these follows it directly: "design
 * system" and "mock server" are things a merge publishes. Reading goes on past
 * them, so "the published design system mock" still names a mock.
 */
export const NOT_A_DESIGN_HEADS = [
  'system',
  'systems',
  'package',
  'packages',
  'library',
  'libraries',
  'server',
  'servers',
  'service',
  'services',
  'api',
  'data',
] as const;

/**
 * The words that END the noun phrase wherever they stand: determiners, pronouns,
 * subordinators and auxiliaries. No name of a design holds one unhyphenated.
 */
export const PHRASE_ENDS = [
  ...['a', 'an', 'the', 'this', 'that', 'these', 'those', 'its', 'their', 'each', 'every'],
  ...['which', 'who', 'whose', 'it', 'they', 'if', 'when', 'where', 'while', 'once', 'until'],
  ...['because', 'so', 'but', 'nor', 'than', 'is', 'are', 'was', 'were', 'be', 'been', 'has'],
  ...['have', 'had', 'does', 'did', 'can', 'could', 'will', 'would', 'must', 'should', 'may'],
  ...['might'],
] as const;

/**
 * The words that can JOIN a name ("the sign in page design", "the approve and merge
 * design", "the terms of service design") or end the phrase ("the package in the
 * registry"). One ends it after something a merge publishes, and right before a
 * design noun, which it then makes a thing of its own ("a list of design tokens").
 * A comma reads the same way: "the board, list and calendar designs".
 */
export const JOINING_WORDS = [
  ...[',', 'and', 'or', 'of', 'in', 'on', 'at', 'to', 'for', 'from', 'by', 'with', 'without'],
  ...['as', 'into', 'under', 'over', 'after', 'before', 'against', 'through', 'per', 'via'],
  ...['beside', 'like', 'no', 'not', 'do'],
] as const;

/** Verbs a criterion's subject takes: one ends the phrase unless the phrase opens with it. */
export const VERBS = [
  ...['shows', 'renders', 'contains', 'carries', 'serves', 'includes', 'follows', 'boots'],
  ...['keeps', 'resolves', 'provides', 'gives', 'draws', 'reflects', 'prints'],
] as const;

/**
 * Verbs that are plural nouns as often ("the workspace runs page design"). One is a
 * verb after something a merge publishes, and before a design noun that goes on into
 * another ("the worker runs design checks").
 */
export const VERBS_OR_NOUNS = [
  ...['installs', 'matches', 'uses', 'loads', 'exports', 'displays', 'passes', 'runs', 'works'],
  ...['builds', 'holds', 'reads', 'returns', 'answers', 'opens', 'lists', 'names', 'links'],
  ...['ships', 'starts'],
] as const;

/** What a merge publishes and installs. What is ITS OWN is part of it: "the package's design tokens". */
export const ARTIFACTS = [
  ...['package', 'packages', 'image', 'images', 'library', 'libraries', 'bundle', 'bundles'],
  ...['binary', 'binaries', 'module', 'modules', 'artifact', 'artifacts', 'container'],
  ...['containers', 'release', 'releases', 'version', 'versions', 'sdk', 'cli'],
] as const;

/** What a merge publishes for people to open. A design is often OF one: "the page's mock". */
export const SURFACES = [
  ...['page', 'pages', 'site', 'sites', 'website', 'websites', 'app', 'apps', 'docs'],
  ...['documentation', 'post', 'posts', 'article', 'articles', 'storybook'],
] as const;

/** A Markdown link's target, or an aside in brackets: neither is part of the phrase. */
const LINK_TARGET_OR_ASIDE_RE = /\]?\([^()]*\)/g;
/** Quotes, link text brackets and inline markup a word can be wearing. */
const WORN_MARKUP_RE = /[[\]"“”`*]/g;
/** One word of the phrase, or a comma; any other punctuation ends it. */
const NEXT_WORD_RE = /\s*([\p{L}\p{N}_'’/-]+|,)/uy;

const setOf = (words: readonly string[]): ReadonlySet<string> => new Set(words);
const DESIGN_NOUN_SET = setOf(DESIGN_NOUNS);
const NOT_A_DESIGN_HEAD_SET = setOf(NOT_A_DESIGN_HEADS);
const PHRASE_END_SET = setOf(PHRASE_ENDS);
const JOINING_SET = setOf(JOINING_WORDS);
const VERB_SET = setOf(VERBS);
const VERB_OR_NOUN_SET = setOf(VERBS_OR_NOUNS);
const ARTIFACT_SET = setOf(ARTIFACTS);
const SURFACE_SET = setOf(SURFACES);
/** A design noun followed by one of these is still the design: "the design result". */
const DESIGN_RESULT_SET = setOf(['result', 'results']);

interface PhraseWord {
  text: string;
  possessive: boolean;
  /** Part of a hyphenated word: "sign-in" and "to-do" are names, never the end of one. */
  compound: boolean;
}

/** The words after "the published", up to the first punctuation. Hyphens and slashes split. */
function phraseWords(after: string): PhraseWord[] {
  const text = after
    .replace(LINK_TARGET_OR_ASIDE_RE, ' ')
    .replace(WORN_MARKUP_RE, '')
    .replace(/^[\s,;:.]*/, '');
  const words: PhraseWord[] = [];
  NEXT_WORD_RE.lastIndex = 0;
  for (let m = NEXT_WORD_RE.exec(text); m !== null; m = NEXT_WORD_RE.exec(text)) {
    const parts = (m[1] as string).toLowerCase().split(/[/-]/).filter(Boolean);
    for (const part of parts) {
      const bare = part.replace(/['’]s?$/, '');
      if (bare.length > 0)
        words.push({ text: bare, possessive: bare !== part, compound: parts.length > 1 });
    }
  }
  return words;
}

/** Whether the word at `i` names a design: "design system" and "mock server" do not. */
function isDesignAt(words: readonly PhraseWord[], i: number): boolean {
  const word = words[i];
  if (word === undefined || !DESIGN_NOUN_SET.has(word.text)) return false;
  const next = words[i + 1];
  return word.possessive || next === undefined || !NOT_A_DESIGN_HEAD_SET.has(next.text);
}

/** Whether the design at `i` is where its name ends, not the start of another ("design checks"). */
function endsNameAt(words: readonly PhraseWord[], i: number): boolean {
  const next = words[i + 1];
  if (words[i]!.possessive || next === undefined) return true;
  return [PHRASE_END_SET, JOINING_SET, VERB_SET, VERB_OR_NOUN_SET, DESIGN_RESULT_SET].some((s) =>
    s.has(next.text),
  );
}

/** Whether the noun phrase is over at the word at `i`: what follows is not what was published. */
function endsPhraseAt(words: readonly PhraseWord[], i: number): boolean {
  const { text, possessive, compound } = words[i]!;
  if (possessive) return ARTIFACT_SET.has(text);
  if (compound) return false;
  if (PHRASE_END_SET.has(text)) return true;
  const before = words[i - 1];
  const afterArtifact = before !== undefined && ARTIFACT_SET.has(before.text);
  const afterPublished = afterArtifact || (before !== undefined && SURFACE_SET.has(before.text));
  const designNext = DESIGN_NOUN_SET.has(words[i + 1]?.text ?? '');
  // "the home page and footer design" is one name; "the page in production" is not.
  if (text === 'and' || text === 'or') return afterArtifact || designNext;
  if (JOINING_SET.has(text)) return afterPublished || designNext;
  if (before === undefined) return false;
  if (VERB_SET.has(text)) return true;
  if (!VERB_OR_NOUN_SET.has(text)) return false;
  return afterPublished || (designNext && !endsNameAt(words, i + 1));
}

/**
 * Whether something a merge publishes stands before the design at `i` with more words
 * between. Those words can be any verb ("the package exposes design tokens"), so the
 * design is the phrase's own only when the name ends on it ("the package page design").
 * A surface right before it is the design's own: "the home page design states".
 */
function followsPublished(words: readonly PhraseWord[], i: number): boolean {
  return words
    .slice(0, i)
    .some(
      ({ text, compound }, at) =>
        !compound && (ARTIFACT_SET.has(text) || (SURFACE_SET.has(text) && at < i - 1)),
    );
}

/**
 * Whether the noun phrase right after "the published" names a design or a mock.
 * `after` is the text that follows the two words, to the end of the criterion.
 */
export function namesPublishedDesign(after: string): boolean {
  const words = phraseWords(after);
  for (let i = 0; i < words.length; i += 1) {
    if (endsPhraseAt(words, i)) return false;
    if (isDesignAt(words, i)) return endsNameAt(words, i) || !followsPublished(words, i);
  }
  return false;
}

/** A line that opens a list item of its own, at any indent. */
const LIST_ITEM_LINE_RE = /^\s*(?:[-*+]|\d+[.)])\s/;

/**
 * The lines a wrapped sentence goes on into after `lines[at]`, joined: up to the
 * first blank line, heading or list item. A noun phrase can end on the next line.
 */
export function wrappedText(lines: readonly string[], at: number): string {
  const out: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() === '' || line.startsWith('#') || LIST_ITEM_LINE_RE.test(line)) break;
    out.push(line);
  }
  return out.join(' ');
}
