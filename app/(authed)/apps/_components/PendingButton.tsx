'use client';

import { forwardRef } from 'react';
import { useTranslations } from 'next-intl';
import { Button, type ButtonProps } from '@/components/ui/Button';
import { usePrefersReducedMotion } from '@/lib/hooks/usePrefersReducedMotion';

/** A button whose request can be out. A person who asked for less motion reads the shipped
 *  loading word in place of the spinner. */
export const PendingButton = forwardRef<
  HTMLButtonElement,
  Omit<ButtonProps, 'loading'> & { pending: boolean }
>(function PendingButton({ pending, disabled, children, ...rest }, ref) {
  const tc = useTranslations('common');
  const reduced = usePrefersReducedMotion();
  const still = pending && reduced;
  return (
    <Button
      {...rest}
      ref={ref}
      loading={pending && !still}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
    >
      {still ? tc('loading') : children}
    </Button>
  );
});
