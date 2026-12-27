'use client';

import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/Button';
import type { DirectChangeTurnDto } from '@/lib/dto/directChangeThread';
import { MotirTurn } from './ChangeTurn';

/**
 * Motir states the change. The Confirm-and-write control is the ONLY thing that starts a
 * run, and it is drawn only on the summary the server says can be confirmed now: an older
 * summary, one whose change is running or written, and a reader's all read as a record.
 */
export function ChangeSummaryTurn({
  turn,
  onConfirm,
  confirming,
  disabled,
}: {
  turn: DirectChangeTurnDto;
  /** Absent when this summary cannot be confirmed now. */
  onConfirm?: () => void;
  confirming: boolean;
  /** Another call of this conversation is out. */
  disabled: boolean;
}) {
  const t = useTranslations('apps.change.summary');
  return (
    <MotirTurn kind="change_summary">
      <p>{t('lead')}</p>
      <p className="whitespace-pre-wrap">{turn.text}</p>
      {onConfirm ? (
        <>
          <Button
            size="sm"
            loading={confirming}
            disabled={confirming || disabled}
            onClick={onConfirm}
          >
            {t('confirm')}
          </Button>
          <p className="text-(--el-text-secondary)">{t('confirmHelper')}</p>
        </>
      ) : null}
    </MotirTurn>
  );
}
