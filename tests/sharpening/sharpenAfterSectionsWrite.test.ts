import { describe, expect, it } from 'vitest';
import { applySectionsInput } from '@/lib/plans/applySectionsInput';
import {
  renderSharpenedBlock,
  SHARPENED_BLOCK_END,
  SHARPENED_BLOCK_START,
  upsertSharpenedBlock,
} from '@/lib/sharpening/managedBlock';
import { parseSections } from '@/lib/workItems/sections/parse';

// Bug MOTIR-13504 — Sharpen, a sections write over the stored body, then Sharpen
// again. The sections write used to put the start marker inside a bullet, and the
// second Sharpen left that bullet behind with nothing but the marker in it.

const SECTIONS = [
  ['Acceptance criteria', 'acceptanceCriteria'],
  ['Assumptions', 'assumptions'],
] as const;

const EMPTY_BULLET = /^\s*[-*+]\s*(?:<!--[^>]*-->)?\s*$/m;

/** A sections write that sends one OTHER section, so the sharpened one is kept. */
function writeSections(body: string): string {
  return applySectionsInput({
    label: 'proposal',
    kind: 'task',
    type: 'code',
    descriptionMd: undefined,
    currentBody: body,
    sections: { approach: 'Carefully.' },
    draft: true,
  });
}

describe.each(SECTIONS)('Sharpen → sections write → Sharpen, under ## %s', (heading, name) => {
  const listed = `## ${heading}\n\n- It parses.\n`;
  const items = (body: string) => parseSections(body, 'task', 'code').sections[name];

  it('the sections write keeps the block as Sharpen wrote it', () => {
    const sharpened = upsertSharpenedBlock(listed, heading, '- Settled one.');
    const written = writeSections(sharpened);
    expect(written).toContain(`- It parses.\n\n${renderSharpenedBlock('- Settled one.')}\n`);
    expect(writeSections(written)).toBe(written);
  });

  it('the second Sharpen leaves exactly the listed items and no marker-only bullet', () => {
    const written = writeSections(upsertSharpenedBlock(listed, heading, '- Settled one.'));
    const again = upsertSharpenedBlock(written, heading, '- Settled one.\n- Settled four.');
    expect(again).not.toMatch(EMPTY_BULLET);
    expect(again).toContain(
      `- It parses.\n\n${renderSharpenedBlock('- Settled one.\n- Settled four.')}\n`,
    );
    expect(items(again)).toHaveLength(3);
    expect(items(writeSections(again))).toEqual(items(again));
  });

  it('holds when the block is the whole section, and when an item follows it', () => {
    const alone = writeSections(upsertSharpenedBlock('', heading, '- Settled one.'));
    expect(upsertSharpenedBlock(alone, heading, '- A.\n- B.')).toContain(
      `## ${heading}\n\n${renderSharpenedBlock('- A.\n- B.')}\n`,
    );

    const followed = `## ${heading}\n\n${renderSharpenedBlock('- Settled one.')}\n- Added later.\n`;
    const again = upsertSharpenedBlock(writeSections(followed), heading, '- A.\n- B.');
    expect(again).not.toMatch(EMPTY_BULLET);
    expect(items(again)).toHaveLength(3);
    expect(again).toContain(`${SHARPENED_BLOCK_END}\n- Added later.`);
  });

  // Bodies stored before the fix still hold the marker inside a bullet.
  it.each(['- ', '* ', '1. '])('repairs a stored body whose marker sits after "%s"', (marker) => {
    const stored =
      `## ${heading}\n\n- It parses.\n${marker}${SHARPENED_BLOCK_START}\n` +
      `  Settled one.\n  ${SHARPENED_BLOCK_END}\n`;
    const again = upsertSharpenedBlock(stored, heading, '- Settled one.\n- Settled four.');
    expect(again).toBe(
      `## ${heading}\n\n- It parses.\n${renderSharpenedBlock('- Settled one.\n- Settled four.')}\n`,
    );
    expect(items(again)).toHaveLength(3);
  });

  it('a sections write drops a marker-only bullet that is already stored', () => {
    const stored =
      `## ${heading}\n\n- It parses.\n- ${SHARPENED_BLOCK_START}\n` +
      `- Settled one.\n- Settled four.\n${SHARPENED_BLOCK_END}\n`;
    const written = writeSections(stored);
    expect(written).not.toMatch(EMPTY_BULLET);
    expect(items(written)).toHaveLength(3);
  });

  it('text before the marker that is not a list marker is kept', () => {
    const stored = `## ${heading}\n\nSee ${renderSharpenedBlock('- Old.')}\n`;
    expect(upsertSharpenedBlock(stored, heading, '- New.')).toBe(
      `## ${heading}\n\nSee ${renderSharpenedBlock('- New.')}\n`,
    );
  });
});
