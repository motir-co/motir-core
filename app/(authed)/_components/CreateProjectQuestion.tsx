'use client';

import { useMemo, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/Modal';
import { Textarea } from '@/components/ui/Textarea';
import { ChoicesUnread } from '@/components/onboarding/ChoicesUnread';
import {
  OnboardingChoiceTreatment,
  type ChoiceKind,
  type ChoiceRefusal,
} from '@/components/onboarding/OnboardingChoiceTreatment';
import { CreateProjectNotAllowed } from '@/components/projects/CreateProjectNotAllowed';
import { recommendChoice } from '@/lib/onboarding/recommendChoice';
import type { CreateProjectOffer } from '@/lib/projects/createProjectOffer';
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
  /** False: every way through this question ends in a new project, so all of them give way
   *  to who can create one. Null: that could not be read. */
  canCreateProject: CreateProjectOffer;
  /** The idea the question reopens with after a refused build. */
  initialIdea?: string;
  /** The refusal the question reopens with, shown beside Build it directly. */
  refusal?: ChoiceRefusal | null;
  /** The skip control: close the question and open the shipped create-project modal. */
  onSkip?: () => void;
}

function safeRecommendation(idea: string): ChoiceKind | null {
  try {
    return recommendChoice(idea);
  } catch {
    return null;
  }
}

function QuestionBody({
  canCreateProject,
  initialIdea,
  refusal,
  onSkip,
}: {
  canCreateProject: CreateProjectOffer;
  initialIdea: string;
  refusal: ChoiceRefusal | null;
  onSkip?: () => void;
}) {
  const t = useTranslations('onboarding.createProjectQuestion');
  const shell = useTranslations('shell.project');
  const [idea, setIdea] = useState(initialIdea);
  const recommendation = useMemo(() => safeRecommendation(idea), [idea]);
  const hasText = idea.trim().length > 0;

  async function onPick(choice: ChoiceKind) {
    return recordCreateProjectChoiceAction(idea, choice);
  }

  if (canCreateProject === null) return <ChoicesUnread />;
  if (!canCreateProject) return <CreateProjectNotAllowed message={shell('whoCanCreate')} />;

  return (
    <>
      <Textarea
        aria-label={t('prompt')}
        rows={3}
        value={idea}
        onChange={(e) => setIdea(e.target.value)}
        autoFocus
      />
      <OnboardingChoiceTreatment
        canBuild
        recommendation={hasText ? recommendation : null}
        blocked={refusal}
        onPick={onPick}
        size="md"
        disabled={!hasText}
      />
      {onSkip ? (
        // The Skip control: a plain client-side hand-off to the shipped create-project
        // modal. It submits no form, calls no server action and records no choice, so it
        // stays operable before any idea is typed and beside the Blocked notice.
        <div className="border-t border-(--el-border-soft) pt-3 text-center">
          <button
            type="button"
            onClick={onSkip}
            className="rounded-(--radius-control) text-[15px] font-semibold text-(--el-text) underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--focus-ring-color)"
          >
            {t('skip')}
          </button>
        </div>
      ) : null}
    </>
  );
}

export function CreateProjectQuestion({
  open,
  onOpenChange,
  canCreateProject,
  initialIdea = '',
  refusal = null,
  onSkip,
}: CreateProjectQuestionProps) {
  const t = useTranslations('onboarding.createProjectQuestion');
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={t('prompt')} size="md">
      {/* Mounted only while open (Radix unmounts the content), so each opening starts
          from `initialIdea` without a reset effect. */}
      <Modal.Body className="gap-4">
        <QuestionBody
          canCreateProject={canCreateProject}
          initialIdea={initialIdea}
          refusal={refusal}
          onSkip={onSkip}
        />
      </Modal.Body>
    </Modal>
  );
}
