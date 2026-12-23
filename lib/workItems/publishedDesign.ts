/**
 * READING WHAT "the published …" NAMES (MOTIR-13257).
 *
 * "the published" is a post-merge tell because a merge publishes a package, an
 * image or a page. A DESIGN is different: a finished blocker published it before
 * the work started, so a criterion that names one is satisfiable inside the pull
 * request. The noun decides which of the two a criterion means, and it is rarely
 * the next word — "the published progress design's element names", "the published
 * build page mock". So the noun PHRASE is read: word by word, until a design or
 * mock is named, or until the phrase ends.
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
 * The words that END the noun phrase: whatever comes after one is no longer what
 * was published. Determiners, prepositions, conjunctions, pronouns, auxiliaries,
 * and the verbs a criterion's own subject takes ("the published package installs
 * the design" is about the package).
 */
export const NOUN_PHRASE_ENDS = [
  ...['a', 'an', 'the', 'this', 'that', 'these', 'those', 'its', 'their', 'each', 'every', 'no'],
  ...['of', 'in', 'on', 'at', 'to', 'for', 'from', 'by', 'with', 'without', 'as', 'into', 'under'],
  ...['over', 'after', 'before', 'against', 'through', 'per', 'via', 'beside', 'like', 'than'],
  ...['and', 'or', 'but', 'nor', 'so', 'if', 'when', 'where', 'while', 'once', 'until', 'because'],
  ...['which', 'who', 'whose', 'it', 'they', 'not', 'is', 'are', 'was', 'were', 'be', 'been'],
  ...['has', 'have', 'had', 'does', 'do', 'did', 'can', 'could', 'will', 'would', 'must', 'should'],
  ...['may', 'might', 'installs', 'shows', 'renders', 'matches', 'contains', 'carries', 'uses'],
  ...['loads', 'serves', 'exports', 'includes', 'displays', 'follows', 'boots', 'passes', 'runs'],
  ...['works', 'builds', 'keeps', 'holds', 'reads', 'returns', 'answers', 'opens', 'resolves'],
  ...['lists', 'names', 'links', 'ships', 'starts', 'provides', 'gives', 'draws', 'reflects'],
] as const;

/** A Markdown link's target, or an aside in brackets: neither is part of the phrase. */
const LINK_TARGET_OR_ASIDE_RE = /\]?\([^()]*\)/g;
/** Quotes, link text brackets and inline markup a word can be wearing. */
const WORN_MARKUP_RE = /[[\]"“”`*]/g;
/** One word of the phrase; anything else but white space is punctuation, which ends it. */
const NEXT_WORD_RE = /\s*([\p{L}\p{N}_'’/-]+)/uy;
/** "the published and approved design": a second participle beside "published". */
const JOINED_PARTICIPLE_RE = /^(?:and|or)\s+/i;

const DESIGN_NOUN_SET: ReadonlySet<string> = new Set(DESIGN_NOUNS);
const NOT_A_DESIGN_HEAD_SET: ReadonlySet<string> = new Set(NOT_A_DESIGN_HEADS);
const NOUN_PHRASE_END_SET: ReadonlySet<string> = new Set(NOUN_PHRASE_ENDS);

interface PhraseWord {
  text: string;
  possessive: boolean;
}

/** The words after "the published", up to the first punctuation. Hyphens and slashes split. */
function phraseWords(after: string): PhraseWord[] {
  const text = after
    .replace(LINK_TARGET_OR_ASIDE_RE, ' ')
    .replace(WORN_MARKUP_RE, '')
    .replace(/^[\s,;:.]*/, '')
    .replace(JOINED_PARTICIPLE_RE, '');
  const words: PhraseWord[] = [];
  NEXT_WORD_RE.lastIndex = 0;
  for (let m = NEXT_WORD_RE.exec(text); m !== null; m = NEXT_WORD_RE.exec(text)) {
    for (const part of (m[1] as string).toLowerCase().split(/[/-]/)) {
      const bare = part.replace(/['’]s?$/, '');
      if (bare.length > 0) words.push({ text: bare, possessive: bare !== part });
    }
  }
  return words;
}

/**
 * Whether the noun phrase right after "the published" names a design or a mock.
 * `after` is the text that follows the two words, to the end of the criterion.
 */
export function namesPublishedDesign(after: string): boolean {
  const words = phraseWords(after);
  for (const [i, word] of words.entries()) {
    if (NOUN_PHRASE_END_SET.has(word.text)) return false;
    if (!DESIGN_NOUN_SET.has(word.text)) continue;
    const next = words[i + 1];
    if (word.possessive || next === undefined || !NOT_A_DESIGN_HEAD_SET.has(next.text)) return true;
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
