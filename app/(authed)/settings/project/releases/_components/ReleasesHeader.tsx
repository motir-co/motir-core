import { getTranslations } from 'next-intl/server';

/** The Releases room's title and lede, on the page and on its not-found. */
export async function ReleasesHeader() {
  const t = await getTranslations('settings.releases');
  return (
    <header className="flex flex-col gap-1">
      <h1 className="font-serif text-3xl font-semibold text-(--el-text)">{t('title')}</h1>
      <p className="font-sans text-sm text-(--el-text-secondary)">{t('pageDescription')}</p>
    </header>
  );
}
