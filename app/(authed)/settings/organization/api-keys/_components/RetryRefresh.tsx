'use client';

import { useRouter } from 'next/navigation';
import { ErrorState } from '@/components/ui/ErrorState';

// The unavailable state a section shows when its read failed, with the retry the
// design draws (P8 unavailable, P11 error). The sections render on the server, so
// a retry is a refresh of the route: it re-runs every read and nothing else.

export function RetryRefresh({ title, description }: { title: string; description: string }) {
  const router = useRouter();
  return <ErrorState title={title} description={description} retry={() => router.refresh()} />;
}
