import { useTranslations } from 'next-intl';

// THE LINKS ROW (MOTIR-12485 · design/api-keys P17): the model API terms and the
// developer page, at the foot of the section stack. Each link is present only when
// its URL is configured — a self-hosted build has neither, and a door pointing
// nowhere is worse than no door — and the row itself is absent when both are.
// The URLs are resolved on the server (`lib/legal/links.ts`, `lib/docs/links.ts`)
// and arrive as props; this component never reads the environment.

export function ApiLinksRow({
  termsUrl,
  developerUrl,
}: {
  termsUrl: string | null;
  developerUrl: string | null;
}) {
  const t = useTranslations('apiKeys');
  if (!termsUrl && !developerUrl) return null;
  const linkClass = 'font-medium text-(--el-link) underline underline-offset-2';
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 font-sans text-sm" data-testid="api-links-row">
      {termsUrl ? (
        <a href={termsUrl} target="_blank" rel="noopener noreferrer" className={linkClass}>
          {t('termsLink')}
        </a>
      ) : null}
      {developerUrl ? (
        <a href={developerUrl} target="_blank" rel="noopener noreferrer" className={linkClass}>
          {t('developerPageLink')}
        </a>
      ) : null}
    </div>
  );
}
