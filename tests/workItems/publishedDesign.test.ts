import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { firstPostMergeCriterion } from '@/lib/workItems/proseVsGraph';
import {
  ARTIFACTS,
  DESIGN_NOUNS,
  JOINING_WORDS,
  NOT_A_DESIGN_HEADS,
  PHRASE_ENDS,
  SURFACES,
  VERBS,
  VERBS_OR_NOUNS,
  namesPublishedDesign,
  wrappedText,
} from '@/lib/workItems/publishedDesign';

// The noun phrase after "the published" (MOTIR-13257). The examples file is the
// same in motir-ai, motir-core and motir-meta, so the three homes read alike.
const examples = JSON.parse(
  readFileSync(new URL('../fixtures/published-design-examples.json', import.meta.url), 'utf8'),
) as { namesADesign: string[]; namesSomethingElse: string[] };

const criteria = (...items: string[]): string =>
  ['## Acceptance criteria', '', ...items.map((c) => `- ${c}`)].join('\n');

describe('namesPublishedDesign', () => {
  it.each(examples.namesADesign)('a published design: %j', (after) => {
    expect(namesPublishedDesign(` ${after}`)).toBe(true);
    expect(
      firstPostMergeCriterion(criteria('It builds.', `It uses the published ${after}`)),
    ).toEqual(
      after.includes('the published image') ? { phrase: 'the published', criterionIndex: 2 } : null,
    );
  });

  it.each(examples.namesSomethingElse)('something a merge publishes: %j', (after) => {
    expect(namesPublishedDesign(` ${after}`)).toBe(false);
    expect(
      firstPostMergeCriterion(criteria('It builds.', `It uses the published ${after}`)),
    ).toEqual({
      phrase: 'the published',
      criterionIndex: 2,
    });
  });

  it('reads the two criteria that were cut wrongly', () => {
    for (const criterion of [
      "The step rows carry the published progress design's element names.",
      "A step runs for the published progress design's three minutes.",
    ])
      expect(firstPostMergeCriterion(criteria('It builds.', criterion))).toBeNull();
  });

  it('pins the word lists by value: a change here is a change in all three homes', () => {
    const read = [PHRASE_ENDS, JOINING_WORDS, VERBS, VERBS_OR_NOUNS, ARTIFACTS, SURFACES];
    expect([DESIGN_NOUNS, NOT_A_DESIGN_HEADS, ...read].map((l) => l.length)).toEqual([
      6, 12, 46, 28, 15, 20, 22, 15,
    ]);
    // Each word is read one way.
    expect(new Set(read.flat()).size).toBe(read.flat().length);
  });
});

describe('wrappedText', () => {
  it('ends at a blank line, a heading, a list item or the end', () => {
    expect(wrappedText(['a', '  b', '  c', '', 'd'], 0)).toBe('  b   c');
    expect(wrappedText(['a', '# b'], 0)).toBe('');
    expect(wrappedText(['a', '  - b'], 0)).toBe('');
    expect(wrappedText(['a', '2. b'], 0)).toBe('');
    expect(wrappedText(['a'], 0)).toBe('');
  });
});
