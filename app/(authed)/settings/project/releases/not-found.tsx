import { getTranslations } from 'next-intl/server';
import { FolderX } from 'lucide-react';
import { EmptyState } from '@/components/ui/EmptyState';
import { ReleasesHeader } from './_components/ReleasesHeader';

// The Releases room's NOT FOUND (Story MOTIR-7138 · MOTIR-13855, design
// `design/settings/releases.mock.html` P13): the project is not live, so it has no such
// room. Rendered by the page's `notFound()` before anything streams, so the answer is a
// 404, and the copy is never a permission refusal.

export default async function ReleasesNotFound() {
  const t = await getTranslations('settings.releases');
  return (
    <div className="flex flex-col gap-6">
      <ReleasesHeader />
      <EmptyState
        data-testid="releases-not-found"
        icon={<FolderX className="h-12 w-12" aria-hidden />}
        title={t('notFound.title')}
        description={t('notFound.body')}
      />
    </div>
  );
}
