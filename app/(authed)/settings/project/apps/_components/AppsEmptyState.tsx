import Link from 'next/link';
import { getTranslations } from 'next-intl/server';
import { AppWindow } from 'lucide-react';
import { buttonVariants } from '@/components/ui/Button';
import { EmptyState } from '@/components/ui/EmptyState';
import { ONBOARDING_ENTRY_PATH } from '@/lib/navigation/landing';

// The No apps yet state (Story MOTIR-13080 · MOTIR-13361, design MOTIR-13079
// panel 3): the read succeeded and the project has no running app. Its one
// control is a link — starting from an idea is navigation, and it writes nothing.
export async function AppsEmptyState() {
  const t = await getTranslations('settings.apps');
  return (
    <EmptyState
      data-testid="apps-empty"
      icon={<AppWindow aria-hidden />}
      title={t('empty.title')}
      description={t('empty.body')}
      action={
        <Link
          href={ONBOARDING_ENTRY_PATH}
          className={buttonVariants({ variant: 'primary', size: 'sm' })}
        >
          {t('empty.action')}
        </Link>
      }
    />
  );
}
