'use client';

import { useTranslations } from 'next-intl';
import { recordChoiceAction } from '@/app/(onboarding)/onboarding/actions';
import type { CreateProjectOffer } from '@/lib/projects/createProjectOffer';
import { ChoicesUnread } from '@/components/onboarding/ChoicesUnread';
import {
  OnboardingChoiceTreatment,
  type ChoiceKind,
  type ChoiceRefusal,
} from '@/components/onboarding/OnboardingChoiceTreatment';

// The choice step on the onboarding entrance (Story MOTIR-8360 / MOTIR-13105): once an idea
// has arrived, the person picks Build it directly or Make a plan. The recommendation and the
// blocked refusal arrive already computed from the server page; this component classifies
// nothing and records nothing itself — a pick goes through `recordChoiceAction`, whose own
// redirect is the success path.
//
// Here only Build it directly creates a project (MOTIR-13490): Make a plan records a choice in
// the project the person is in, so it stays for someone who may not create one.

export interface OnboardingChoiceStepProps {
  ideaText: string;
  recommendation: ChoiceKind | null;
  blocked: ChoiceRefusal | null;
  canCreateProject: CreateProjectOffer;
}

export function OnboardingChoiceStep({
  ideaText,
  recommendation,
  blocked,
  canCreateProject,
}: OnboardingChoiceStepProps) {
  const entrance = useTranslations('onboarding.entrance');

  async function onPick(choice: ChoiceKind) {
    const form = new FormData();
    form.set('idea', ideaText);
    form.set('choice', choice);
    return recordChoiceAction(form);
  }

  return (
    <div
      data-surface="card"
      className="grid w-full gap-4 rounded-(--radius-card) border border-(--el-border) bg-(--el-card) p-(--spacing-card-padding) text-left shadow-(--shadow-elevated)"
    >
      <div role="group" aria-labelledby="onboarding-choice-recap-label" className="grid gap-2">
        <p
          id="onboarding-choice-recap-label"
          className="flex items-center gap-1.5 font-mono text-[11px] font-semibold tracking-[0.1em] text-(--el-text-secondary) uppercase"
        >
          {entrance('carriedLabel')}
        </p>
        <p className="text-[16px] leading-normal break-words whitespace-pre-wrap text-(--el-text)">
          {ideaText}
        </p>
      </div>
      {canCreateProject === null ? (
        <ChoicesUnread />
      ) : (
        <OnboardingChoiceTreatment
          canBuild={canCreateProject}
          recommendation={recommendation}
          blocked={blocked}
          onPick={onPick}
        />
      )}
    </div>
  );
}
