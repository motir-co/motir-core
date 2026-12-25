import { PLAN_ITEM_PATCH_KEYS, type PlanItemPatch } from '@/lib/dto/plans';
import { DuplicatePlanTargetError, type PlanTargetOp } from '@/lib/plans/errors';
import { mergeProposalLanguages } from '@/lib/plans/validateProposedLanguages';

// A second `modify` of one committed card MERGES into the plan's one `modify`
// (MOTIR-6051 · `agent-authored-plans.md` AMENDMENT 18 §2). PURE: the append
// (`plansService.addProposals`) calls it under the plan's row lock, which is
// what makes the read-then-write safe; nothing here reads or writes.

/**
 * The edge lists — unioned, never overwritten. Every other key is scalar. Each
 * ADD list is paired with the REMOVE list that cancels it: the blocker pair, and
 * (MOTIR-6630) the two `supersedes` spellings.
 */
const EDGE_PAIRS = [
  ['blockedByAdd', 'blockedByRemove'],
  ['supersedesAdd', 'supersedesRemove'],
  ['supersededByAdd', 'supersededByRemove'],
] as const;
const EDGE_KEYS: readonly string[] = EDGE_PAIRS.flat();

const NO_REFS: ReadonlySet<string> = new Set();

/** One edge list of a patch, absent read as empty. */
function refsIn(patch: Record<string, unknown> | null | undefined, key: string): string[] {
  return (patch?.[key] as string[] | undefined) ?? [];
}

/**
 * Whether a COMMITTED blocker named in both lists ends as an add: only when the
 * later patch adds it back. One patch naming it in both lists says no order, and
 * the removal stands, which is what approve does with that patch unmerged (it
 * applies the adds, then the removes).
 */
function keepsCommittedAdd(later: Record<string, unknown>, ref: string): boolean {
  return (
    refsIn(later, 'blockedByAdd').includes(ref) && !refsIn(later, 'blockedByRemove').includes(ref)
  );
}

/**
 * Merge an incoming `modify` patch INTO the one the plan already holds for the
 * same card, per AMENDMENT 18 §2:
 *
 *  - every SCALAR key of {@link PLAN_ITEM_PATCH_KEYS} (`parentRef` included):
 *    the incoming value wins when the key is PRESENT — an explicit `null` still
 *    clears — and an absent key leaves the existing value;
 *  - `blockedByAdd` / `blockedByRemove`, and the `supersedes` pairs
 *    `supersedesAdd` / `supersedesRemove` and `supersededByAdd` /
 *    `supersededByRemove` (MOTIR-6630): each list is the de-duplicated UNION of
 *    the two, and a ref that ends up in BOTH lists of a pair cancels to neither
 *    (add-then-remove of one edge in one plan is no change to it). An empty list
 *    is omitted;
 *  - EXCEPT a `blocked_by` edge the card ALREADY has (`committedBlockers`,
 *    MOTIR-13444). There an add only restates the edge, to give it a reason, so
 *    cancelling would drop the real change: the LATER patch wins instead. See
 *    {@link keepsCommittedAdd}.
 *
 * `baseRevision` is not a patch key: the caller keeps the EARLIER row's anchor.
 */
export function mergeModifyPatch(
  existing: PlanItemPatch | null | undefined,
  incoming: PlanItemPatch | null | undefined,
  committedBlockers: ReadonlySet<string> = NO_REFS,
): PlanItemPatch {
  const a: Record<string, unknown> = { ...(existing ?? {}) };
  const b: Record<string, unknown> = { ...(incoming ?? {}) };
  const merged: Record<string, unknown> = {};

  for (const key of PLAN_ITEM_PATCH_KEYS) {
    if (EDGE_KEYS.includes(key)) continue;
    if (Object.prototype.hasOwnProperty.call(b, key)) merged[key] = b[key];
    else if (Object.prototype.hasOwnProperty.call(a, key)) merged[key] = a[key];
  }

  const union = (key: string): string[] => [...new Set([...refsIn(a, key), ...refsIn(b, key)])];
  for (const [addKey, removeKey] of EDGE_PAIRS) {
    const adds = union(addKey);
    const removes = union(removeKey);
    const both = new Set(adds.filter((ref) => removes.includes(ref)));
    const committed = addKey === 'blockedByAdd' ? committedBlockers : NO_REFS;
    const keptAdds = adds.filter(
      (ref) => !both.has(ref) || (committed.has(ref) && keepsCommittedAdd(b, ref)),
    );
    const keptRemoves = removes.filter(
      (ref) => !both.has(ref) || (committed.has(ref) && !keepsCommittedAdd(b, ref)),
    );
    if (keptAdds.length > 0) merged[addKey] = keptAdds;
    if (keptRemoves.length > 0) merged[removeKey] = keptRemoves;
  }

  // The LANGUAGES annotation (MOTIR-8743) — outside the constant, folded per key:
  // the incoming patch's statement wins key by key, and a field it rewrites
  // without naming a language drops the earlier patch's claim about that field.
  const languages = mergeProposalLanguages(
    (existing ?? {}).languages,
    incoming ?? {},
    (incoming ?? {}).languages,
  );
  if (languages) merged.languages = languages;

  return merged as PlanItemPatch;
}

/** What the append does with ONE incoming proposal. */
export type AppendDisposition =
  /** A new row. */
  | { kind: 'insert' }
  /** Folded into a row the plan ALREADY holds. */
  | { kind: 'mergeExisting'; rowId: string }
  /** Folded into an EARLIER proposal of the same batch, which becomes one row. */
  | { kind: 'mergeBatch'; index: number };

export interface AppendFold {
  /** One disposition per incoming proposal, in input order. */
  dispositions: AppendDisposition[];
  /** The merged patch each existing `modify` row ends with, keyed by row id. */
  mergedExisting: Map<string, PlanItemPatch>;
  /** The merged patch an INSERTED `modify` carries when a later proposal of the
   *  batch folded into it, keyed by its batch index. Absent ⇒ its own patch. */
  mergedIncoming: Map<number, PlanItemPatch>;
}

interface ExistingRow {
  id: string;
  op: string;
  workItemId: string | null;
  patch: unknown;
}

interface IncomingProposal {
  op: string;
  workItemId?: string | null;
  patch?: PlanItemPatch | null;
}

/**
 * The `blocked_by` edges whose merge depends on whether the card already has them
 * (MOTIR-13444): per target, each ref its `modify`s name in BOTH blocker lists.
 * The append reads which of these are committed and hands them to
 * {@link foldAppend}. Empty for almost every append, which then reads nothing.
 */
export function contestedBlockers(
  existing: readonly ExistingRow[],
  incoming: readonly IncomingProposal[],
): Array<{ workItemId: string; refs: string[] }> {
  const named = new Map<string, { adds: Set<string>; removes: Set<string> }>();
  for (const row of [...existing, ...incoming]) {
    if (row.op !== 'modify' || !row.workItemId) continue;
    const patch = row.patch as Record<string, unknown> | null | undefined;
    const held = named.get(row.workItemId) ?? { adds: new Set(), removes: new Set() };
    refsIn(patch, 'blockedByAdd').forEach((ref) => held.adds.add(ref));
    refsIn(patch, 'blockedByRemove').forEach((ref) => held.removes.add(ref));
    named.set(row.workItemId, held);
  }
  return [...named].flatMap(([workItemId, { adds, removes }]) => {
    const refs = [...adds].filter((ref) => removes.has(ref));
    return refs.length > 0 ? [{ workItemId, refs }] : [];
  });
}

/**
 * Decide, for a whole append, which proposals become rows and which merge
 * (AMENDMENT 18 §2). ONE PROPOSAL PER EXISTING TARGET still holds — this is what
 * keeps `@@unique([planId, workItemId])` true — and the only pairing that no
 * longer refuses is `modify` + `modify`, which folds, in batch order, into the
 * earliest row for the card. Every other pairing on one target (`modify` +
 * `remove` either way, two `remove`s) throws {@link DuplicatePlanTargetError}
 * exactly as before.
 *
 * `committedBlockers` holds, per target, the {@link contestedBlockers} it is
 * already `blocked_by` in the tree. Required, so a caller cannot forget the read.
 */
export function foldAppend(
  existing: readonly ExistingRow[],
  incoming: readonly IncomingProposal[],
  committedBlockers: ReadonlyMap<string, ReadonlySet<string>>,
): AppendFold {
  const holder = new Map<
    string,
    { op: PlanTargetOp; at: { kind: 'existing'; rowId: string } | { kind: 'batch'; index: number } }
  >();
  const mergedExisting = new Map<string, PlanItemPatch>();
  const mergedIncoming = new Map<number, PlanItemPatch>();
  const patchOfExisting = new Map<string, PlanItemPatch | null>();

  for (const row of existing) {
    if (row.op === 'add' || !row.workItemId) continue;
    holder.set(row.workItemId, {
      op: row.op as PlanTargetOp,
      at: { kind: 'existing', rowId: row.id },
    });
    patchOfExisting.set(row.id, (row.patch as PlanItemPatch | null) ?? null);
  }

  const dispositions: AppendDisposition[] = incoming.map((p, index) => {
    if (p.op === 'add' || !p.workItemId) return { kind: 'insert' };
    const op = p.op as PlanTargetOp;
    const held = holder.get(p.workItemId);
    if (!held) {
      holder.set(p.workItemId, { op, at: { kind: 'batch', index } });
      return { kind: 'insert' };
    }
    if (held.op !== 'modify' || op !== 'modify') {
      throw new DuplicatePlanTargetError(p.workItemId, held.op, op);
    }
    const committed = committedBlockers.get(p.workItemId);
    if (held.at.kind === 'existing') {
      const rowId = held.at.rowId;
      const base = mergedExisting.get(rowId) ?? patchOfExisting.get(rowId) ?? {};
      mergedExisting.set(rowId, mergeModifyPatch(base, p.patch, committed));
      return { kind: 'mergeExisting', rowId };
    }
    const first = held.at.index;
    const base = mergedIncoming.get(first) ?? incoming[first]!.patch;
    mergedIncoming.set(first, mergeModifyPatch(base, p.patch, committed));
    return { kind: 'mergeBatch', index: first };
  });

  return { dispositions, mergedExisting, mergedIncoming };
}
