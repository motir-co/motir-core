// ── A DRAFT write of an `add` proposal (Story MOTIR-13288 · MOTIR-13289) ──────
//
// A planner's author session writes a card part by part: the boundary once it is
// settled, the criteria once they are, the points once they are judged. Each
// part is one `draft: true` write on the deepen door, which stores a body that
// still lacks required sections. This is the ONE place its refusals live, so the
// internal route and the MCP tool cannot disagree about them.
//
// PURE: no DB, no `tx`. The caller holds the plan row lock and has read the
// proposal under it.

import type { PlanItemProposedFields, UpdateProposalInput } from '@/lib/dto/plans';
import { InvalidProposalError } from '@/lib/plans/errors';

/** True when the write stores a PART of the card, not the finished card. */
export function isDraftWrite(input: { draft?: unknown }): boolean {
  return input.draft === true;
}

/**
 * Refuse a draft write that contradicts itself or the card it lands on:
 *
 * - on a card whose `authorFinished` is `true` — the card is written, so an edit
 *   of it is a rewrite, judged on the whole section set like any other;
 * - beside `authorFinished: true` — one call cannot say both that the card is
 *   incomplete and that its author finished it;
 * - beside `descriptionMd` — a draft's parts are named sections, and a free-text
 *   body has no part a later write could be merged into.
 *
 * A write that is not a draft passes untouched.
 */
export function assertDraftWriteLegal(
  current: PlanItemProposedFields,
  input: UpdateProposalInput,
  label: string,
): void {
  if (!isDraftWrite(input)) return;
  if (input.authorFinished === true) {
    throw new InvalidProposalError(
      `${label}: \`draft: true\` and \`authorFinished: true\` cannot be sent together — a draft ` +
        'is a part of a card whose author has not finished.',
    );
  }
  if (current.authorFinished === true) {
    throw new InvalidProposalError(
      `${label}: \`draft: true\` is refused — the card is already written (\`authorFinished\` is ` +
        'true). Send the edit without `draft`.',
    );
  }
  if (input.descriptionMd !== undefined) {
    throw new InvalidProposalError(
      `${label}: \`draft: true\` stores named \`sections\`, not a \`descriptionMd\`.`,
    );
  }
}

/**
 * Refuse `draft` at the CORRECTION door. A correction repairs a card that is
 * already there; writing one part by part is the deepen door's act.
 */
export function assertNoDraftOnCorrection(input: { draft?: unknown }): void {
  if (!isDraftWrite(input)) return;
  throw new InvalidProposalError(
    '`draft: true` writes a part of a card on the deepen door (`update_plan_item`); a correction ' +
      'takes no `draft`.',
  );
}
