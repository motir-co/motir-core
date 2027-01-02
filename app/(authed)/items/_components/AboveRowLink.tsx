'use client';

import type { MouseEvent, ReactNode } from 'react';
import { cn } from '@/lib/utils/cn';

/**
 * Text of a row that has a tooltip (MOTIR-13923). The row's link lies over the whole row and
 * would keep the pointer from it, so this is raised above the link and hands it every click,
 * with the key that was held.
 */
export function AboveRowLink({
  tooltip,
  className,
  children,
}: {
  tooltip: string;
  className?: string;
  children: ReactNode;
}) {
  const follow = (event: MouseEvent<HTMLElement>) => {
    const { ctrlKey, metaKey, shiftKey, altKey } = event;
    event.currentTarget
      .closest('[role="row"]')
      ?.querySelector('a[href]')
      ?.dispatchEvent(
        new window.MouseEvent('click', {
          bubbles: true,
          cancelable: true,
          ctrlKey,
          metaKey,
          shiftKey,
          altKey,
        }),
      );
  };
  return (
    <span
      title={tooltip}
      onClick={follow}
      className={cn('relative z-10 min-w-0 cursor-pointer', className)}
    >
      {children}
    </span>
  );
}
