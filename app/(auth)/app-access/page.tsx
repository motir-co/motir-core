import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { Lock } from 'lucide-react';
import { Pill } from '@/components/ui/Pill';
import { buttonVariants } from '@/components/ui/Button';
import { getSession } from '@/lib/auth';
import { assertTwoFactorCompliance } from '@/lib/auth/twoFactorGate';
import { APP_ACCESS_PATH } from '@/lib/hosting/appGate';
import { appGateService } from '@/lib/services/appGateService';
import { cn } from '@/lib/utils/cn';
import { SwitchAccountButton } from './_components/SwitchAccountButton';

// `/app-access` — the app gate's door on app.motir.co (Story MOTIR-9817 · Subtask
// MOTIR-13613).
//
// A members-only application's motir.site address sends every visitor without a gate
// cookie here with `host` and `return`. Signing in happens HERE, on Motir's real domain,
// never on the app's:
//
//   signed out                       → the shipped sign-in, which returns here
//   held for 2FA enrolment           → the enrolment screen, which returns here
//   a member of the app's workspace  → no page: a single-use admission and a redirect to
//                                      the app host, in the same response
//   anyone else                      → the not-a-member page — and so is a host that names
//                                      no application, so the page reveals nothing
//
// `return` is never followed here: it is made safe and sealed inside the admission, and
// the app host is where it is resolved.

export const dynamic = 'force-dynamic';

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

function first(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? '';
}

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('appGate');
  return { title: t('refused.metaTitle'), robots: { index: false } };
}

export default async function AppAccessPage({ searchParams }: { searchParams: SearchParams }) {
  const params = await searchParams;
  const host = first(params.host);
  const returnPath = first(params.return) || '/';
  const self = `${APP_ACCESS_PATH}?${new URLSearchParams({ host, return: returnPath }).toString()}`;

  const session = await getSession();
  if (!session) redirect(`/sign-in?${new URLSearchParams({ next: self }).toString()}`);

  // The 2FA hold applies here as on every signed-in surface. This group is exempt from the
  // layout-level gate, so the page asks, and sends the person back HERE once enrolled.
  if (!session.impersonation) await assertTwoFactorCompliance(session.user.id, self);

  const result = await appGateService.admit({ userId: session.user.id, host, returnPath });
  if (result.admitted) redirect(result.url);

  const t = await getTranslations('appGate');
  return (
    <section className="flex flex-col gap-8">
      <header className="flex flex-col gap-3">
        <Pill severity="info" className="gap-1 self-start">
          <Lock className="h-3 w-3" aria-hidden />
          {t('refused.pill')}
        </Pill>
        <h1 className="font-serif text-3xl leading-tight font-semibold tracking-tight text-(--el-text)">
          {t('refused.title')}
        </h1>
        <p className="font-sans text-base text-(--el-text-secondary)">{t('refused.body')}</p>
      </header>
      <div className="flex flex-col gap-3">
        <p className="font-sans text-sm text-(--el-text-secondary)">
          {t.rich('refused.signedInAs', {
            email: session.user.email,
            strong: (chunks) => (
              <strong className="font-semibold text-(--el-text)">{chunks}</strong>
            ),
          })}
        </p>
        <Link href="/" className={cn(buttonVariants({ variant: 'primary', size: 'md' }), 'w-full')}>
          {t('refused.home')}
        </Link>
      </div>
      <footer className="flex flex-col items-start gap-2 border-t border-(--el-border) pt-(--spacing-md)">
        <SwitchAccountButton label={t('refused.switch')} next={self} />
        <span className="font-sans text-xs text-(--el-text-secondary)">
          {t('refused.switchHint')}
        </span>
      </footer>
    </section>
  );
}
