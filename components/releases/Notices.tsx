'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { RefreshCw, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';

/** The server's answer to a change that did not happen: it says why, and offers no second attempt. */
export function Refusal({ children }: { children: ReactNode }) {
  return (
    <div
      role="alert"
      className="flex gap-2.5 rounded-(--radius-card) border border-(--el-border-soft) bg-(--el-tint-peach) px-(--spacing-card-padding-12) py-(--spacing-card-padding-8) text-xs leading-relaxed text-(--el-text-strong)"
    >
      <TriangleAlert className="mt-px size-[15px] shrink-0 text-(--el-text-strong)" aria-hidden />
      <p className="m-0 min-w-0">{children}</p>
    </div>
  );
}

/** Something that could work on a second attempt, and offers it. */
export function Failure({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  const t = useTranslations('releases');
  return (
    <div
      role="alert"
      className="flex flex-wrap items-center gap-x-2.5 gap-y-2 text-xs leading-relaxed text-(--el-text)"
    >
      <span className="flex min-w-0 items-start gap-2">
        <TriangleAlert
          className="mt-0.5 size-[14px] shrink-0 text-(--el-danger-on-surface)"
          aria-hidden
        />
        <span className="min-w-0">{children}</span>
      </span>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        leftIcon={<RefreshCw className="size-[13px]" aria-hidden />}
        onClick={onRetry}
      >
        {t('form.retry')}
      </Button>
    </div>
  );
}
