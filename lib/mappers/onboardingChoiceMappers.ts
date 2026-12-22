import type { OnboardingChoice } from '@/generated/prisma/client';
import type { OnboardingChoiceDTO } from '@/lib/dto/onboardingChoice';

/** Row → DTO. Deliberately drops the workspace id and the creation timestamp. */
export function toOnboardingChoiceDTO(row: OnboardingChoice): OnboardingChoiceDTO {
  return {
    id: row.id,
    projectId: row.projectId,
    userId: row.userId,
    ideaText: row.ideaText,
    choice: row.choice,
    refusalCode: row.refusalCode,
    refusalMessage: row.refusalMessage,
  };
}
