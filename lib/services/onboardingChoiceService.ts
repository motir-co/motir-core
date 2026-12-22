import { OnboardingChoiceKind, Prisma } from '@/generated/prisma/client';
import { onboardingChoiceRepository } from '@/lib/repositories/onboardingChoiceRepository';
import { normalizePendingIdea } from '@/lib/onboarding/pendingIdea';
import {
  EmptyOnboardingIdeaError,
  InvalidOnboardingChoiceError,
  InvalidRefusalError,
  OnboardingChoiceNotFoundError,
} from '@/lib/onboarding/errors';
import { toOnboardingChoiceDTO } from '@/lib/mappers/onboardingChoiceMappers';
import type { CreatedOnboardingChoiceDTO, OnboardingChoiceDTO } from '@/lib/dto/onboardingChoice';
import {
  withWorkspaceContext,
  withWorkspaceServiceContext,
  type WorkspaceContext,
} from '@/lib/workspaces/context';

// Business logic for the onboarding choice record (Story MOTIR-8360 · MOTIR-13103). The
// one door onto `onboarding_choice`: each method owns ONE transaction, opened by this
// service inside a workspace context — never by a caller — so no unwrapped client can
// reach the table. The recommendation is never stored or read here; only the person's
// own pick and the refusal the build path writes against it.

const CHOICE_KINDS: readonly string[] = Object.values(OnboardingChoiceKind);

function isChoiceKind(value: unknown): value is OnboardingChoiceKind {
  return typeof value === 'string' && CHOICE_KINDS.includes(value);
}

export const onboardingChoiceService = {
  /**
   * Record the person's pick under the workspace. The idea text is normalised with the
   * same trim-and-clamp the carried-idea cookie enforces, so the row can never hold an
   * idea the screen did not show; an empty result or a value outside the enum writes
   * nothing. `projectId` is null for a pick made on the create-project question.
   */
  async createChoice(input: {
    workspaceId: string;
    projectId?: string | null;
    userId: string;
    ideaText: unknown;
    choice: unknown;
  }): Promise<CreatedOnboardingChoiceDTO> {
    const ideaText = normalizePendingIdea(input.ideaText);
    if (!ideaText) throw new EmptyOnboardingIdeaError();
    if (!isChoiceKind(input.choice)) throw new InvalidOnboardingChoiceError();
    const choice = input.choice;

    const ctx: WorkspaceContext = { userId: input.userId, workspaceId: input.workspaceId };
    const row = await withWorkspaceContext(ctx, (tx) =>
      onboardingChoiceRepository.create(
        {
          workspaceId: input.workspaceId,
          projectId: input.projectId ?? null,
          userId: input.userId,
          ideaText,
          choice,
        },
        tx,
      ),
    );
    return { id: row.id, choice: row.choice };
  },

  /** Read a pick back by id; null when the bound workspace cannot see it. */
  async getChoice(
    choiceId: string,
    context: WorkspaceContext,
  ): Promise<OnboardingChoiceDTO | null> {
    const row = await withWorkspaceContext(context, (tx) =>
      onboardingChoiceRepository.findById(choiceId, tx),
    );
    return row ? toOnboardingChoiceDTO(row) : null;
  },

  /**
   * Record the build path's refusal (no credit, exhausted budget) onto a pick. Opens its
   * own workspace-bound transaction from the id the build path holds, so it must be
   * awaited after the caller's own transaction commits. A blank code or message writes
   * nothing; an id the workspace cannot see throws the typed not-found.
   */
  async recordRefusal(
    choiceId: string,
    refusal: { code: string; message: string },
    scope: { workspaceId: string },
  ): Promise<OnboardingChoiceDTO> {
    const code = typeof refusal.code === 'string' ? refusal.code.trim() : '';
    const message = typeof refusal.message === 'string' ? refusal.message.trim() : '';
    if (!code || !message) throw new InvalidRefusalError();

    try {
      const row = await withWorkspaceServiceContext(scope.workspaceId, (tx) =>
        onboardingChoiceRepository.recordRefusal(choiceId, { code, message }, tx),
      );
      return toOnboardingChoiceDTO(row);
    } catch (err) {
      // P2025 = "record to update not found": the id is absent, or RLS hid it.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
        throw new OnboardingChoiceNotFoundError();
      }
      throw err;
    }
  },
};
