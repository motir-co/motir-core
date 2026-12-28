'use client';

import { useTranslations } from 'next-intl';
import type { DirectChangeTurnDto } from '@/lib/dto/directChangeThread';
import { MotirTurn } from './ChangeTurn';

const ANSWER =
  'inline-flex h-(--height-control-28) items-center rounded-(--radius-badge) border border-(--el-border) bg-(--el-page-bg) px-(--spacing-chip-x-8) text-left text-xs font-medium text-(--el-text) hover:bg-(--el-surface) focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none disabled:cursor-not-allowed disabled:opacity-60';

/**
 * Motir asks before it writes anything. A question Motir offered answers for carries them
 * as buttons, and pressing one sends it as the person's next turn. Only the question still
 * waiting on an answer offers them: an answered one is a record.
 */
export function ChangeClarifyingQuestion({
  turn,
  onAnswer,
  disabled,
}: {
  turn: DirectChangeTurnDto;
  /** Absent once the thread has moved past this question, or for a person who may not send. */
  onAnswer?: (answer: string) => void;
  disabled: boolean;
}) {
  const t = useTranslations('apps.change.question');
  const count = turn.questions.length;
  return (
    <MotirTurn kind="clarifying_question">
      {count > 0 ? <p>{t('lead', { count })}</p> : null}
      {count === 0 ? <p className="whitespace-pre-wrap">{turn.text}</p> : null}
      {turn.questions.map((question, index) => (
        <div key={index} className="flex flex-col items-start gap-2">
          <p className="font-medium">{question.text}</p>
          {onAnswer && question.suggestedAnswers.length > 0 ? (
            <div role="group" aria-label={t('suggestedAnswer')} className="flex flex-wrap gap-2">
              {question.suggestedAnswers.map((answer) => (
                <button
                  key={answer}
                  type="button"
                  className={ANSWER}
                  disabled={disabled}
                  onClick={() => onAnswer(answer)}
                >
                  {answer}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ))}
      {onAnswer ? <p className="text-(--el-text-secondary)">{t('waiting')}</p> : null}
    </MotirTurn>
  );
}
