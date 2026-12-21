'use client';

import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/Modal';
import { Textarea } from '@/components/ui/Textarea';
import {
  OnboardingChoiceTreatment,
  type ChoiceKind,
  type ChoiceRefusal,
} from '@/components/onboarding/OnboardingChoiceTreatment';
import { recommendChoice } from '@/lib/onboarding/recommendChoice';
import { recordCreateProjectChoiceAction } from '../_project-actions';

// The create-project question (Story MOTIR-8360 / MOTIR-13109, designed by MOTIR-9818 in
// `design/onboarding-entrance/create-project-question.mock.html`): the same two choices
// as the onboarding entrance, asked in a dialog after the project dropdown's Create
// project row. The idea typed here feeds the shared pure classifier, re-evaluated on every
// change (a throw is no recommendation); the choices render in the shared treatment and
// stay inert until the field holds text. A pick goes through ONE server action whose own
// redirect is the success path.

export interface CreateProjectQuestionProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The idea the question reopens with after a refused build. */
  initialIdea?: string;
  /** The refusal the question reopens with, shown beside Build it directly. */
  refusal?: ChoiceRefusal | null;
}

function safeRecommendation(idea: string): ChoiceKind | null {
  try {
    return recommendChoice(idea);
  } catch {
    return null;
  }
}

function QuestionBody({
  initialIdea,
  refusal,
}: {
  initialIdea: string;
  refusal: ChoiceRefusal | null;
}) {
  const t = useTranslations('onboarding.createProjectQuestion');
  const [idea, setIdea] = useState(initialIdea);
  const recommendation = useMemo(() => safeRecommendation(idea), [idea]);
  const hasText = idea.trim().length > 0;

  async function onPick(choice: ChoiceKind) {
    return recordCreateProjectChoiceAction(idea, choice);
  }

  return (
    <Modal.Body className="gap-4">
      <Textarea
        aria-label={t('prompt')}
        rows={3}
        value={idea}
        onChange={(e) => setIdea(e.target.value)}
        autoFocus
      />
      <OnboardingChoiceTreatment
        recommendation={hasText ? recommendation : null}
        blocked={refusal}
        onPick={onPick}
        size="md"
        disabled={!hasText}
      />
    </Modal.Body>
  );
}

export function CreateProjectQuestion({
  open,
  onOpenChange,
  initialIdea = '',
  refusal = null,
}: CreateProjectQuestionProps) {
  const t = useTranslations('onboarding.createProjectQuestion');
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={t('prompt')} size="md">
      {/* Mounted only while open (Radix unmounts the content), so each opening starts
          from `initialIdea` without a reset effect. */}
      <QuestionBody initialIdea={initialIdea} refusal={refusal} />
    </Modal>
  );
}
