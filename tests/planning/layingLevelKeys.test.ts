import { describe, expect, it } from 'vitest';
import { layingLevelKeys, ROOT_LEVEL_KEY } from '@/lib/planning/livePane';
import { planReviewItem } from '../helpers/planReview';

// MOTIR-12970 — which levels the planner is LAYING right now, for the canvas's
// auto-scale. Only a live `lay` counts.
const story = planReviewItem({ planItemId: 'ps', nodeId: 'ps', title: 'Story', kind: 'story' });
const task = planReviewItem({ planItemId: 'pt', nodeId: 'pt', parentNodeId: 'ps', title: 'Task' });
const items = [story, task];

describe('layingLevelKeys', () => {
  it('names the level a targeted lay is laying the children of', () => {
    expect([...layingLevelKeys(items, [{ kind: 'lay', targetNodeId: 'ps' }], 'New')]).toEqual([
      'ps',
    ]);
  });

  it('names the top level for an untargeted lay', () => {
    expect([...layingLevelKeys(items, [{ kind: 'lay', targetNodeId: null }], 'New')]).toEqual([
      ROOT_LEVEL_KEY,
    ]);
  });

  it('ignores every other step kind: authoring, the final check, amend, repair, settle', () => {
    const steps = (['author', 'check', 'amend', 'repair', 'settle'] as const).map((kind) => ({
      kind,
      targetNodeId: 'ps',
    }));
    expect(layingLevelKeys(items, steps, 'New').size).toBe(0);
  });

  it('leaves out a lay whose level the plan cannot place yet (no child proposed)', () => {
    expect(layingLevelKeys(items, [{ kind: 'lay', targetNodeId: 'pt' }], 'New').size).toBe(0);
  });

  it('collects several levels', () => {
    const keys = layingLevelKeys(
      items,
      [
        { kind: 'lay', targetNodeId: 'ps' },
        { kind: 'lay', targetNodeId: null },
      ],
      'New',
    );
    expect([...keys].sort()).toEqual(['ps', ROOT_LEVEL_KEY]);
  });
});
