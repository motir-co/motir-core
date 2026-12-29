import { describe, expect, it } from 'vitest';
import type { RenderedChange } from '../../src/generation/change/changePlanFiles.js';
import {
  readChangeSnapshot,
  readFirstBuildSnapshot,
  SNAPSHOT_VERSION,
  writeChangeSnapshot,
  writeFirstBuildSnapshot,
  type ChangeWork,
  type FirstBuildWork,
} from '../../src/generation/runSnapshot.js';
import { builtManifest, builtPlan, reconciled } from './change/fixtures/builtApp.js';

const design: FirstBuildWork = { stage: 'writing_schema', plan: builtPlan };
const landed: FirstBuildWork = {
  stage: 'writing_screens',
  written: {
    commitSha: 'abc',
    entities: builtManifest.entities,
    screens: [],
    hasMultipleDestinations: true,
  },
};
const rendered: RenderedChange = {
  schemaWrites: [{ path: 'prisma/schema/domain.prisma', content: 'model A {}' }],
  screenWrites: [],
  logicWrites: [{ path: 'features/a.ts', content: '' }],
  deletions: ['app/(authed)/(domain)/old/page.tsx'],
  entities: builtManifest.entities,
  screens: builtManifest.screens,
};
const change: ChangeWork = {
  stage: 'change_screens',
  change: reconciled((reply) => void reply.screens.shift()),
  rendered,
};

describe('the saved work of a run', () => {
  it('reads back as it was written, for each stage that has any', () => {
    expect(readFirstBuildSnapshot(writeFirstBuildSnapshot(design), 'writing_schema')).toMatchObject(
      design,
    );
    expect(
      readFirstBuildSnapshot(writeFirstBuildSnapshot(landed), 'writing_screens'),
    ).toMatchObject(landed);
    const later: ChangeWork = { ...change, stage: 'change_domain_logic' };
    expect(readChangeSnapshot(writeChangeSnapshot(change), 'change_screens')).toMatchObject(change);
    expect(readChangeSnapshot(writeChangeSnapshot(later), 'change_domain_logic')).toMatchObject(
      later,
    );
  });

  it('reads back work of any size', () => {
    const content = 'x'.repeat(3_000_000);
    const large: ChangeWork = {
      ...change,
      rendered: { ...rendered, screenWrites: [{ path: 'app/a.tsx', content }] },
    };
    const read = readChangeSnapshot(writeChangeSnapshot(large), 'change_screens');
    expect(read?.rendered.screenWrites[0]?.content).toHaveLength(content.length);
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- edits one deep key of parsed JSON
  const edited = (snapshot: string, edit: (value: Record<string, any>) => void): string => {
    const value = JSON.parse(snapshot) as Record<string, unknown>;
    edit(value);
    return JSON.stringify(value);
  };

  it.each([
    ['is not JSON', '{'],
    ['is not an object', 'null'],
    ['is text', '"saved"'],
    [
      'is another version',
      edited(writeFirstBuildSnapshot(design), (v) => (v.version = SNAPSHOT_VERSION + 1)),
    ],
    ['names the other mode', edited(writeFirstBuildSnapshot(design), (v) => (v.mode = 'change'))],
    ['names another stage', writeFirstBuildSnapshot(landed)],
    ['has no design', edited(writeFirstBuildSnapshot(design), (v) => delete v.plan)],
    [
      'has a field of no known kind',
      edited(writeFirstBuildSnapshot(design), (v) => (v.plan.entities[0].fields[0].kind = 'blob')),
    ],
    [
      'has a screen with no list of entities',
      edited(writeFirstBuildSnapshot(design), (v) => (v.plan.screens[0].entityIds = 'x')),
    ],
  ])('is not read when it %s', (_label, snapshot) => {
    expect(readFirstBuildSnapshot(snapshot, 'writing_schema')).toBeNull();
  });

  it('is not read for a change when a write has no content', () => {
    const snapshot = edited(
      writeChangeSnapshot(change),
      (v) => delete v.rendered.schemaWrites[0].content,
    );
    expect(readChangeSnapshot(snapshot, 'change_screens')).toBeNull();
    expect(readChangeSnapshot(writeFirstBuildSnapshot(design), 'change_screens')).toBeNull();
  });
});
