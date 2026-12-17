import { describe, expect, it } from 'vitest';
import { splitPlanBody } from '@/lib/markdown/planBody';
import {
  formatContextRef,
  repairDoubleWrappedContextRefs,
  topLevelSeparator,
} from '@/lib/workItems/sections/contextRef';
import { parseSections } from '@/lib/workItems/sections/parse';
import { renderSections } from '@/lib/workItems/sections/render';
import { fixture } from './helpers/sectionFixture';

const LINK =
  '[`refText`](https://github.com/motir-co/motir-core/blob/3d151e08c/lib/workItems/sections/render.ts#L65)';
const TARGET =
  'https://github.com/motir-co/motir-core/blob/3d151e08c/lib/workItems/sections/render.ts#L65';
const TWO_LINKS = `${LINK} in [\`parseContextRef\`](https://github.com/motir-co/motir-core/blob/3d151e08c/lib/workItems/sections/parse.ts#L145)`;

/** The shapes the criteria name, each as the ref a planner sends. */
const SHAPES: Array<[string, string]> = [
  ['a code link', LINK],
  ['a code span plus other text', '`lib/a.ts` lines 3-9'],
  ['two links joined by words', TWO_LINKS],
  ['a motir link', '[The card](motir:cmx1)'],
  ['one code span', '`lib/a.ts`'],
];

function body(ref: string): string {
  const base = fixture('task', 'code');
  return renderSections('task', 'code', {
    ...base,
    contextRefs: [{ ref, why: 'because — of `this`' }],
  });
}

describe('formatContextRef', () => {
  it.each(SHAPES)('leaves %s exactly as sent', (_name, ref) => {
    expect(formatContextRef(ref)).toBe(ref);
  });

  it('wraps a bare path as one code span', () => {
    expect(formatContextRef('lib/a.ts')).toBe('`lib/a.ts`');
    expect(formatContextRef('  lib/a.ts  ')).toBe('`lib/a.ts`');
  });
});

describe('a context ref through render, parse and the prompt ref', () => {
  it.each(SHAPES)('%s is stored as sent', (_name, ref) => {
    expect(body(ref)).toContain(`- ${ref} — because — of \`this\``);
  });

  it('a code link is read back by the run prompt as its target, never "["', () => {
    expect(splitPlanBody(body(LINK)).contextRefs).toEqual([TARGET]);
  });

  it('a bare path is still read back as the path', () => {
    expect(splitPlanBody(body('lib/a.ts')).contextRefs).toEqual(['lib/a.ts']);
  });

  it.each(SHAPES)(
    '%s parses back to the same ref and why, and renders again to the same text',
    (_name, ref) => {
      const once = body(ref);
      const parsed = parseSections(once, 'task', 'code');
      const refs = parsed.sections.contextRefs as { ref: string; why: string }[];
      expect(refs).toHaveLength(1);
      expect(refs[0]!.why).toBe('because — of `this`');
      // a lone code span is read back without its ticks and wrapped again on render
      expect(formatContextRef(refs[0]!.ref)).toBe(ref);
      const twice = renderSections('task', 'code', {
        ...fixture('task', 'code'),
        contextRefs: refs,
      });
      expect(twice).toBe(once);
    },
  );
});

describe('topLevelSeparator', () => {
  it('skips a separator inside a code span or a link', () => {
    expect(topLevelSeparator('`a — b` — why')).toEqual({ index: 7, end: 10 });
    expect(topLevelSeparator('[x](https://a/b - c) — why')?.index).toBe(20);
  });

  it('answers null when there is none', () => {
    expect(topLevelSeparator('`a.ts`')).toBeNull();
  });
});

describe('repairDoubleWrappedContextRefs', () => {
  const doubled = (ref: string) =>
    `## Context refs\n\n- \`${ref}\` — why\n- \`lib/b.ts\` — other\n`;

  it.each([
    ['a code link', LINK],
    ['a code span plus text', '`lib/a.ts` lines 3-9'],
    ['two links joined by words', TWO_LINKS],
  ])('repairs %s to the text the fixed renderer writes', (_name, ref) => {
    const fixed = repairDoubleWrappedContextRefs(doubled(ref));
    expect(fixed).toBe(`## Context refs\n\n- ${ref} — why\n- \`lib/b.ts\` — other\n`);
    expect(body(ref)).toContain(`- ${ref} — `);
  });

  it('is the identity on a second run', () => {
    const once = repairDoubleWrappedContextRefs(doubled(LINK));
    expect(repairDoubleWrappedContextRefs(once)).toBe(once);
  });

  it('leaves a correct body, a bare ref and a mixed ref alone', () => {
    const text = [
      '## Context refs',
      '',
      '- `lib/a.ts` — why `x`',
      '- `lib/a.ts` see `lib/b.ts` — why',
      `- ${LINK} — why`,
      '- [The card](motir:cmx1) — why',
      '',
    ].join('\n');
    expect(repairDoubleWrappedContextRefs(text)).toBe(text);
  });

  it('touches only the Context refs section', () => {
    const elsewhere = `## Notes\n\n- \`${LINK}\` — not a ref\n\n## Context refs\n\n- \`${LINK}\` — a ref\n\n## After\n\n- \`${LINK}\` — not a ref\n`;
    expect(repairDoubleWrappedContextRefs(elsewhere)).toBe(
      `## Notes\n\n- \`${LINK}\` — not a ref\n\n## Context refs\n\n- ${LINK} — a ref\n\n## After\n\n- \`${LINK}\` — not a ref\n`,
    );
  });

  it('repairs a bullet with no why', () => {
    expect(repairDoubleWrappedContextRefs(`## Context refs\n\n- \`${LINK}\`\n`)).toBe(
      `## Context refs\n\n- ${LINK}\n`,
    );
  });
});
