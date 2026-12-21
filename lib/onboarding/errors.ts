// Typed errors for the onboarding choice step (Story MOTIR-8360 · MOTIR-13103). The
// action and the page translate each to what the screen shows; the service throws them
// so a raw Prisma or validation failure never escapes the boundary.

/** The idea text was empty (or whitespace-only) once normalised. */
export class EmptyOnboardingIdeaError extends Error {
  readonly code = 'EMPTY_ONBOARDING_IDEA';
  constructor() {
    super('The idea is empty.');
    this.name = 'EmptyOnboardingIdeaError';
  }
}

/** The pick was not one of the two `OnboardingChoiceKind` members. */
export class InvalidOnboardingChoiceError extends Error {
  readonly code = 'INVALID_ONBOARDING_CHOICE';
  constructor() {
    super('The choice is not one of the offered choices.');
    this.name = 'InvalidOnboardingChoiceError';
  }
}

/** A refusal's code or message was blank once trimmed. */
export class InvalidRefusalError extends Error {
  readonly code = 'INVALID_REFUSAL';
  constructor() {
    super('A refusal needs a code and a message.');
    this.name = 'InvalidRefusalError';
  }
}

/** The choice id resolves to no row in the bound workspace. */
export class OnboardingChoiceNotFoundError extends Error {
  readonly code = 'ONBOARDING_CHOICE_NOT_FOUND';
  constructor() {
    super('The onboarding choice was not found.');
    this.name = 'OnboardingChoiceNotFoundError';
  }
}
