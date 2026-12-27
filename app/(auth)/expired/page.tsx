import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { buttonVariants } from '@/components/ui/Button';
import type { PublicHostExpiredApplicationDto } from '@/lib/dto/publicAddresses';
import { ONBOARDING_ENTRY_PATH } from '@/lib/navigation/landing';
import { PublicAddressesUnavailableError } from '@/lib/publicAddresses/errors';
import {
  PublicHostNotFoundError,
  publicAddressesService,
} from '@/lib/services/publicAddressesService';
import { CHOOSE_PLAN_HREF } from '@/lib/settings/choosePlanHref';
import { cn } from '@/lib/utils/cn';
import { AuthShell } from '../_components/AuthShell';

// `/expired?host=<host>`: where the address of an app Motir took down at its expiry sends a
// visitor (Story MOTIR-8365 · MOTIR-13398, drawn by MOTIR-13401).
//
// It is Motir's page, not the app's: it needs no session, and it speaks the reader's own
// Motir language, which `i18n/request.ts` resolves. The query names a host and nothing else.
// Whose app it was and how long it was kept are read back from the host's own resolution,
// and a host that is not expired is Motir's not-found.

export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('expiredApp');
  return { title: t('metaTitle'), robots: { index: false, follow: false } };
}

async function readExpired(host: string): Promise<PublicHostExpiredApplicationDto | null> {
  try {
    const answer = await publicAddressesService.resolveHost(host);
    return answer.kind === 'expired_application' ? answer : null;
  } catch (err) {
    if (err instanceof PublicHostNotFoundError || err instanceof PublicAddressesUnavailableError) {
      return null;
    }
    throw err;
  }
}

export default async function ExpiredAppPage({ searchParams }: { searchParams: SearchParams }) {
  const { host } = await searchParams;
  const expired = typeof host === 'string' ? await readExpired(host) : null;
  if (!expired) notFound();

  const t = await getTranslations('expiredApp');
  const hours = expired.keptForHours;
  // Whole days as days; anything else in hours, never rounded up to a day.
  const duration =
    hours % 24 === 0 ? t('duration.days', { n: hours / 24 }) : t('duration.hours', { n: hours });

  return (
    <AuthShell
      headline={t('heading')}
      subhead={t('body', { duration })}
      eyebrow={
        <p className="font-sans text-sm font-medium break-words text-(--el-text-secondary)">
          {expired.workspace.name}
        </p>
      }
    >
      <div className="flex flex-col gap-3">
        <Link
          href={ONBOARDING_ENTRY_PATH}
          className={cn(buttonVariants({ variant: 'primary', size: 'lg' }), 'w-full')}
        >
          {t('startAgain')}
        </Link>
        <Link
          href={CHOOSE_PLAN_HREF}
          className={cn(buttonVariants({ variant: 'secondary', size: 'lg' }), 'w-full')}
        >
          {t('choosePlan')}
        </Link>
      </div>
    </AuthShell>
  );
}
