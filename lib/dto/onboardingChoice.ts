// DTOs for the onboarding choice record (Story MOTIR-8360 · MOTIR-13103). They define
// exactly what crosses the service boundary: no Prisma model, and neither the workspace
// id nor the creation timestamp.
import type { OnboardingChoiceKind } from '@/generated/prisma/client';

/** `createChoice` → the id the build path is addressed by, and the pick as stored. */
export interface CreatedOnboardingChoiceDTO {
  id: string;
  choice: OnboardingChoiceKind;
}

/** A recorded pick, with the refusal the build path wrote against it (both null if none). */
export interface OnboardingChoiceDTO {
  id: string;
  projectId: string | null;
  userId: string;
  ideaText: string;
  choice: OnboardingChoiceKind;
  refusalCode: string | null;
  refusalMessage: string | null;
}
