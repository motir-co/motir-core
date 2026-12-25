import { describe, expect, it } from 'vitest';
import { PLAN_ITEM_PATCH_KEYS } from '@/lib/dto/plans';
import { DuplicatePlanTargetError } from '@/lib/plans/errors';
import { contestedBlockers, foldAppend, mergeModifyPatch } from '@/lib/plans/mergeModifyPatch';

// MOTIR-6051 — `agent-authored-plans.md` AMENDMENT 18 §2: a second `modify` of
// one committed card MERGES into the plan's one `modify`. The rule is stated
// per KEY CLASS, so these cases are too.

describe('mergeModifyPatch — per key class', () => {
  it('SCALAR: the later value wins per key, and an absent key keeps the earlier one', () => {
    expect(
      mergeModifyPatch({ title: 'A', priority: 'low' }, { priority: 'high', storyPoints: 3 }),
    ).toEqual({ title: 'A', priority: 'high', storyPoints: 3 });
  });

  it('NULLABLE: an explicit `null` in the later patch still CLEARS', () => {
    expect(
      mergeModifyPatch(
        { descriptionMd: 'Body', parentRef: 'wi_a' },
        { descriptionMd: null, parentRef: null },
      ),
    ).toEqual({
      descriptionMd: null,
      parentRef: null,
    });
  });

  it('EDGE LISTS: each is the de-duplicated union', () => {
    expect(
      mergeModifyPatch(
        { blockedByAdd: ['a', 'b'], blockedByRemove: ['x'] },
        { blockedByAdd: ['b', 'c'], blockedByRemove: ['y'] },
      ),
    ).toEqual({ blockedByAdd: ['a', 'b', 'c'], blockedByRemove: ['x', 'y'] });
  });

  it('a ref in BOTH lists cancels to NEITHER — whichever side added it', () => {
    expect(mergeModifyPatch({ blockedByAdd: ['a', 'k'] }, { blockedByRemove: ['a'] })).toEqual({
      blockedByAdd: ['k'],
    });
    expect(mergeModifyPatch({ blockedByRemove: ['a'] }, { blockedByAdd: ['a'] })).toEqual({});
  });

  describe('a blocker the card ALREADY has does not cancel — the later patch wins (MOTIR-13444)', () => {
    const committed = new Set(['a']);

    it('a remove after an add leaves the remove', () => {
      expect(
        mergeModifyPatch({ blockedByAdd: ['a', 'k'] }, { blockedByRemove: ['a'] }, committed),
      ).toEqual({ blockedByAdd: ['k'], blockedByRemove: ['a'] });
    });

    it('an add after a remove leaves the add', () => {
      expect(
        mergeModifyPatch({ blockedByRemove: ['a'] }, { blockedByAdd: ['a'] }, committed),
      ).toEqual({ blockedByAdd: ['a'] });
    });

    it('one patch naming it in BOTH lists keeps the remove, as approve would — earlier or later', () => {
      const both = { blockedByAdd: ['a'], blockedByRemove: ['a'] };
      expect(mergeModifyPatch({ title: 'T' }, both, committed)).toEqual({
        title: 'T',
        blockedByRemove: ['a'],
      });
      expect(mergeModifyPatch(both, { title: 'T' }, committed)).toEqual({
        title: 'T',
        blockedByRemove: ['a'],
      });
    });

    it('another ref still cancels, and so does a supersedes pair naming the same card', () => {
      expect(
        mergeModifyPatch(
          { blockedByAdd: ['b'], supersedesAdd: ['a'] },
          { blockedByRemove: ['b'], supersedesRemove: ['a'] },
          committed,
        ),
      ).toEqual({});
    });
  });

  it('is TOTAL over PLAN_ITEM_PATCH_KEYS — every key survives a merge from either side', () => {
    const edge = new Set([
      'blockedByAdd',
      'blockedByRemove',
      'supersedesAdd',
      'supersedesRemove',
      'supersededByAdd',
      'supersededByRemove',
    ]);
    for (const key of PLAN_ITEM_PATCH_KEYS) {
      const value = edge.has(key) ? ['r'] : `v-${key}`;
      expect(mergeModifyPatch({ [key]: value }, {}), key).toEqual({ [key]: value });
      expect(mergeModifyPatch({}, { [key]: value }), key).toEqual({ [key]: value });
    }
  });

  it('the SUPERSEDES lists (MOTIR-6630) are unioned, each add list cancelled only by its own remove list', () => {
    expect(
      mergeModifyPatch(
        { supersedesAdd: ['a', 'b'], supersededByAdd: ['n'] },
        { supersedesAdd: ['b', 'c'], supersededByRemove: ['m'], title: 'T' },
      ),
    ).toEqual({
      supersedesAdd: ['a', 'b', 'c'],
      supersededByAdd: ['n'],
      supersededByRemove: ['m'],
      title: 'T',
    });
    // A ref in `supersedesAdd` and `supersedesRemove` cancels to neither.
    expect(mergeModifyPatch({ supersedesAdd: ['a', 'k'] }, { supersedesRemove: ['a'] })).toEqual({
      supersedesAdd: ['k'],
    });
    expect(mergeModifyPatch({ supersededByRemove: ['a'] }, { supersededByAdd: ['a'] })).toEqual({});
    // The two SPELLINGS are different lists: `supersedesAdd: [a]` is not
    // cancelled by `supersededByRemove: [a]` (they name different rows), nor
    // a blocker edge by a supersedes one.
    expect(
      mergeModifyPatch(
        { supersedesAdd: ['a'], blockedByAdd: ['a'] },
        { supersededByRemove: ['a'], supersedesRemove: ['z'] },
      ),
    ).toEqual({
      supersedesAdd: ['a'],
      blockedByAdd: ['a'],
      supersededByRemove: ['a'],
      supersedesRemove: ['z'],
    });
  });

  it('DIFFICULTY (MOTIR-6133) merges as a scalar, exactly like storyPoints — later wins, `null` clears', () => {
    expect(
      mergeModifyPatch({ difficulty: 'medium', storyPoints: 3 }, { difficulty: 'high' }),
    ).toEqual({ difficulty: 'high', storyPoints: 3 });
    expect(mergeModifyPatch({ difficulty: 'medium' }, { title: 'T' })).toEqual({
      difficulty: 'medium',
      title: 'T',
    });
    expect(mergeModifyPatch({ difficulty: 'medium' }, { difficulty: null })).toEqual({
      difficulty: null,
    });
  });

  it('the OBSOLESCENCE mark and its note (MOTIR-6629) merge as scalars — later wins, `null` clears', () => {
    expect(
      mergeModifyPatch(
        { obsolescence: 'outdated', obsolescenceNoteMd: 'first' },
        { obsolescence: 'deprecated' },
      ),
    ).toEqual({ obsolescence: 'deprecated', obsolescenceNoteMd: 'first' });
    expect(mergeModifyPatch({ obsolescence: 'outdated' }, { obsolescenceNoteMd: 'why' })).toEqual({
      obsolescence: 'outdated',
      obsolescenceNoteMd: 'why',
    });
    expect(
      mergeModifyPatch(
        { obsolescence: 'outdated', obsolescenceNoteMd: 'why' },
        { obsolescence: null, obsolescenceNoteMd: null },
      ),
    ).toEqual({ obsolescence: null, obsolescenceNoteMd: null });
  });

  it('treats a missing patch on either side as empty', () => {
    expect(mergeModifyPatch(null, { title: 'T' })).toEqual({ title: 'T' });
    expect(mergeModifyPatch({ title: 'T' }, undefined)).toEqual({ title: 'T' });
  });
});

const NONE_COMMITTED = new Map<string, Set<string>>();

describe('foldAppend — which proposals become rows', () => {
  const row = (id: string, op: string, workItemId: string | null, patch: unknown = null) => ({
    id,
    op,
    workItemId,
    patch,
  });

  it('merges into the row the plan already holds, and keeps merging across the batch', () => {
    const fold = foldAppend(
      [row('r1', 'modify', 'X', { title: 'A' })],
      [
        { op: 'modify', workItemId: 'X', patch: { priority: 'high' } },
        { op: 'modify', workItemId: 'X', patch: { title: 'B' } },
        { op: 'add' },
      ],
      NONE_COMMITTED,
    );
    expect(fold.dispositions).toEqual([
      { kind: 'mergeExisting', rowId: 'r1' },
      { kind: 'mergeExisting', rowId: 'r1' },
      { kind: 'insert' },
    ]);
    expect(fold.mergedExisting.get('r1')).toEqual({ title: 'B', priority: 'high' });
  });

  it('folds an in-batch pair into the EARLIER proposal, which is inserted with the merged patch', () => {
    const fold = foldAppend(
      [],
      [
        { op: 'modify', workItemId: 'X', patch: { title: 'A' } },
        { op: 'modify', workItemId: 'X', patch: { blockedByAdd: ['b'] } },
      ],
      NONE_COMMITTED,
    );
    expect(fold.dispositions).toEqual([{ kind: 'insert' }, { kind: 'mergeBatch', index: 0 }]);
    expect(fold.mergedIncoming.get(0)).toEqual({ title: 'A', blockedByAdd: ['b'] });
  });

  it.each([
    ['modify', 'remove'],
    ['remove', 'modify'],
    ['remove', 'remove'],
  ])('still refuses %s then %s of one card — existing or in-batch', (first, second) => {
    expect(() =>
      foldAppend([row('r1', first, 'X')], [{ op: second, workItemId: 'X' }], NONE_COMMITTED),
    ).toThrow(DuplicatePlanTargetError);
    expect(() =>
      foldAppend(
        [],
        [
          { op: first, workItemId: 'X' },
          { op: second, workItemId: 'X' },
        ],
        NONE_COMMITTED,
      ),
    ).toThrow(DuplicatePlanTargetError);
  });

  it('ignores `add`s, which have no target until materialize', () => {
    const fold = foldAppend(
      [row('a1', 'add', null)],
      [{ op: 'add' }, { op: 'add' }],
      NONE_COMMITTED,
    );
    expect(fold.dispositions).toEqual([{ kind: 'insert' }, { kind: 'insert' }]);
  });

  it('judges each card by ITS OWN committed blockers, in the plan’s rows and across a batch', () => {
    const add = { blockedByAdd: ['b'] };
    const remove = { blockedByRemove: ['b'] };
    const fold = foldAppend(
      [row('r1', 'modify', 'X', add), row('r2', 'modify', 'Y', add)],
      [
        { op: 'modify', workItemId: 'X', patch: remove },
        { op: 'modify', workItemId: 'Y', patch: remove },
        { op: 'modify', workItemId: 'Z', patch: add },
        { op: 'modify', workItemId: 'Z', patch: remove },
        { op: 'modify', workItemId: 'Z', patch: add },
      ],
      new Map([
        ['X', new Set(['b'])],
        ['Z', new Set(['b'])],
      ]),
    );
    expect(fold.mergedExisting.get('r1')).toEqual(remove);
    expect(fold.mergedExisting.get('r2')).toEqual({});
    expect(fold.mergedIncoming.get(2)).toEqual(add);
  });
});

describe('contestedBlockers — the edges whose merge needs the tree read', () => {
  it('names, per card, the refs its `modify`s put in both lists, and nothing else', () => {
    expect(
      contestedBlockers(
        [
          { id: 'r1', op: 'modify', workItemId: 'X', patch: { blockedByAdd: ['b', 'c'] } },
          { id: 'r2', op: 'add', workItemId: null, patch: null },
          { id: 'r3', op: 'remove', workItemId: 'W', patch: null },
        ],
        [
          { op: 'modify', workItemId: 'X', patch: { blockedByRemove: ['b'] } },
          // The same ref on ANOTHER card is not a contest.
          { op: 'modify', workItemId: 'Y', patch: { blockedByRemove: ['c'] } },
          { op: 'modify', workItemId: 'Y', patch: { title: 'T' } },
          { op: 'modify', workItemId: 'V' },
        ],
      ),
    ).toEqual([{ workItemId: 'X', refs: ['b'] }]);
  });
});
