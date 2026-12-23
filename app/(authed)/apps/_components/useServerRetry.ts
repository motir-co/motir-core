'use client';

import { useTransition } from 'react';
import { useRouter } from 'next/navigation';

/** Read the server render again, with its pending state for the control that asked. */
export function useServerRetry(): { pending: boolean; retry: () => void } {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return { pending, retry: () => startTransition(() => router.refresh()) };
}
