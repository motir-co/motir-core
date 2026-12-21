import type { Prisma } from '@/generated/prisma/client';
import { approvalGateRepository } from '@/lib/repositories/approvalGateRepository';

// A PLAN THAT RE-SCOPES A WORK ITEM WITHDRAWS EVERY QUESTION STILL WAITING ON IT
// (MOTIR-13135).
//
// Approving a plan whose `modify` changes what a work item asks for — its title,
// its description or the repository it ships in — walks a card that claims built
// work back to Blocked, To Do or In Progress (MOTIR-10102). That move is a system
// write straight through the repository, so the funnel's pull-back rule
// (`applyStatusTransition`, rule 6) never sees it, and the design, decision,
// acceptance, merge and review questions kept asking about work the plan had just
// replaced. At To Do or Blocked the person could not even approve them (no declared
// edge to Done); at In Progress an Approve closed the card as Done on the old body.
//
// Every kind alike, through the all-kinds supersede: a per-kind list would leave the
// next registered kind awaiting on a re-scoped card. The cause is `replanned`, the one
// the manual-work question already took for the same reason. The old subject is
// remembered by that cause: the predicate (`resolveGateSet`) does not raise a question
// over the very subject a re-plan withdrew, so moving the card forward again does not
// bring it back — a NEW design, receipt or commit set is asked as new.
//
// ⚠️ CALL IT BEFORE THE CARD'S ROW IS LOCKED. The decide door locks its gate and then
// transitions the card, so the gates are locked first here too — the funnel's rule 8
// lock order. Taking them after the card would deadlock against an approval pressed at
// the same moment: it either lands first (a decided gate is untouched), or waits and
// meets a superseded one and is refused.

/** Lock and withdraw every `awaiting` gate on a work item a plan is re-scoping.
 *  Returns how many questions were withdrawn. */
export async function withdrawQuestionsOnRescope(
  workItemId: string,
  tx: Prisma.TransactionClient,
): Promise<number> {
  const awaiting = await approvalGateRepository.lockAwaitingByWorkItem(workItemId, tx);
  if (awaiting.length === 0) return 0;
  return approvalGateRepository.supersedeAllAwaitingByWorkItem(workItemId, 'replanned', tx);
}
