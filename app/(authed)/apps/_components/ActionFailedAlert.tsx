'use client';

import { useEffect, useRef } from 'react';
import { TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';

/** A press that did not go through, said under its control, with the same call again. Focus
 *  lands on the retry, because the control that was pressed may be gone. */
export function ActionFailedAlert({
  message,
  retryLabel,
  onRetry,
}: {
  message: string;
  retryLabel: string;
  onRetry: () => void;
}) {
  const retryRef = useRef<HTMLButtonElement>(null);
  useEffect(() => retryRef.current?.focus(), []);
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-3 rounded-(--radius-card) border border-(--el-danger) bg-(--el-danger-surface) p-(--spacing-card-padding-12) text-(--el-text-strong)"
    >
      <TriangleAlert aria-hidden className="size-4 shrink-0 text-(--el-danger-on-surface)" />
      <span className="mr-auto text-sm">{message}</span>
      <Button ref={retryRef} variant="secondary" size="sm" onClick={onRetry}>
        {retryLabel}
      </Button>
    </div>
  );
}
