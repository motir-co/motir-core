'use client';

import { useTranslations } from 'next-intl';
import { MoveUpRight } from 'lucide-react';

/**
 * The Recipe docs link (design §20.10) — `Read the CI recipe`, to the user-docs
 * guide. Absent, not dead, on a build that publishes no docs: the page resolves
 * the url from `MOTIR_DOCS_URL` and hands down null when there is none.
 */
export function UploadRecipeLink({ href }: { href: string | null }) {
  const t = useTranslations('repositoryUploadCredentials');
  if (!href) return null;
  return (
    <a
      data-element="recipe-docs-link"
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex w-fit items-center gap-1 font-sans text-sm font-medium text-(--el-link) underline underline-offset-2 hover:text-(--el-link-pressed)"
    >
      {t('recipe')}
      <MoveUpRight className="size-3.5" aria-hidden />
    </a>
  );
}
