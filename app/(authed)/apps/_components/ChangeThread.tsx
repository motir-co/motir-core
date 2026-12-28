'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import type { DirectChangeTurnDto } from '@/lib/dto/directChangeThread';
import { ChangeClarifyingQuestion } from './ChangeClarifyingQuestion';
import { ChangeScopeRefusalTurn } from './ChangeScopeRefusalTurn';
import { ChangeSummaryTurn } from './ChangeSummaryTurn';
import { MotirTurn, PersonTurn, ThinkingTurn } from './ChangeTurn';

export interface ChangeThreadProps {
  /** The id of the heading that names the conversation, which names the log too. */
  labelledBy: string;
  turns: DirectChangeTurnDto[];
  /** Motir has the person's newest turn and has not answered. */
  thinking: boolean;
  /** The summary that can be confirmed now, if any. */
  confirmableSummaryTurnId: string | null;
  /** The person may send, so the question still waiting offers its answers. */
  canAnswer: boolean;
  /** A call of this conversation is out. */
  busy: boolean;
  confirming: boolean;
  onAnswer: (answer: string) => void;
  onConfirm: (summaryTurnId: string) => void;
  /** The change run's status, drawn as the thread's last turn by the work that owns it. */
  runStatus?: ReactNode;
}

/**
 * The thread: Motir's opening line, then the persisted turns in their order. A turn is
 * drawn by its KIND, and a kind this page does not know is drawn as a plain Motir turn
 * with its text, never dropped and never as a neighbouring kind.
 */
export function ChangeThread({
  labelledBy,
  turns,
  thinking,
  confirmableSummaryTurnId,
  canAnswer,
  busy,
  confirming,
  onAnswer,
  onConfirm,
  runStatus,
}: ChangeThreadProps) {
  const t = useTranslations('apps.change');
  const ordered = [...turns].sort((a, b) => a.sequenceNumber - b.sequenceNumber);
  const newestId = ordered.at(-1)?.id ?? null;

  const drawn = (turn: DirectChangeTurnDto): ReactNode => {
    if (turn.role === 'user') return <PersonTurn>{turn.text}</PersonTurn>;
    switch (turn.kind) {
      case 'clarifying_question':
        return (
          <ChangeClarifyingQuestion
            turn={turn}
            onAnswer={canAnswer && turn.id === newestId ? onAnswer : undefined}
            disabled={busy}
          />
        );
      case 'change_summary':
        return (
          <ChangeSummaryTurn
            turn={turn}
            onConfirm={turn.id === confirmableSummaryTurnId ? () => onConfirm(turn.id) : undefined}
            confirming={confirming}
            disabled={busy}
          />
        );
      case 'change_scope_refusal':
        return <ChangeScopeRefusalTurn turn={turn} />;
      default:
        return (
          <MotirTurn kind={turn.kind}>
            <p className="whitespace-pre-wrap">{turn.text}</p>
          </MotirTurn>
        );
    }
  };

  return (
    <div
      role="log"
      aria-live="polite"
      aria-labelledby={labelledBy}
      data-testid="change-thread"
      className="flex flex-col gap-3"
    >
      <MotirTurn kind="opening">
        <p>{t('opening')}</p>
      </MotirTurn>
      {ordered.map((turn) => (
        <div key={turn.id} className="contents">
          {drawn(turn)}
        </div>
      ))}
      {thinking ? <ThinkingTurn /> : null}
      {runStatus}
    </div>
  );
}
