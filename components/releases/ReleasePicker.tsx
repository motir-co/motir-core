'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { RefreshCw } from 'lucide-react';
import { useProjectAccess } from '@/app/(authed)/_components/ProjectAccessProvider';
import { Button } from '@/components/ui/Button';
import { Combobox, type ComboboxOption } from '@/components/ui/Combobox';
import type { CardReleaseDto, ProjectReleaseDto } from '@/lib/dto/releases';
import type { Locale } from '@/lib/i18n/locales';
import { releasesClient } from '@/lib/releases/client';
import { formatDate } from '@/lib/utils/datetime';

// THE ONE CONTROL FOR CHOOSING A RELEASE (Story MOTIR-7139 · MOTIR-13915), drawn by
// `design/releases/releases--add-cards.mock.html` panel 3: the project's open releases,
// soonest first, and a way to clear.

/** The option that clears. A release's id is never this. */
const CLEAR = '__no_release__';
/** From this many open releases on, the list can be searched. */
const SEARCH_FROM = 8;

export interface PickerReleases {
  state: 'ready' | 'reading' | 'failed';
  releases: ProjectReleaseDto[];
  retry: () => void;
}

/** The project's releases, read when the picker mounts and again when `readAgain` changes. */
export function useReleases(
  projectKey: string,
  needed: boolean,
  readAgain: number,
): PickerReleases {
  const [attempt, setAttempt] = useState(0);
  const [read, setRead] = useState<{ for: string; releases: ProjectReleaseDto[] | null }>();
  const wanted = `${projectKey}:${readAgain}:${attempt}`;
  useEffect(() => {
    if (!needed) return;
    let stale = false;
    void releasesClient.list(projectKey).then((result) => {
      if (!stale) setRead({ for: wanted, releases: result.ok ? result.data : null });
    });
    return () => {
      stale = true;
    };
  }, [projectKey, needed, wanted]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  if (!needed) return { state: 'ready', releases: [], retry };
  if (read?.for !== wanted) return { state: 'reading', releases: [], retry };
  if (read.releases === null) return { state: 'failed', releases: [], retry };
  return { state: 'ready', releases: read.releases, retry };
}

export function ReleasePicker({
  projectKey,
  value,
  current = null,
  clearable = true,
  clearOnly = false,
  excludeId,
  placeholder,
  trigger,
  autoOpen,
  disabled,
  readAgain = 0,
  source,
  onPick,
  onClose,
}: {
  projectKey: string;
  /** The release that is set, marked in the list. Null marks the way to clear. */
  value: string | null;
  /** That release itself: it is not among the choices when it is no longer open. */
  current?: CardReleaseDto | null;
  clearable?: boolean;
  /** A card that is done: its release can only be cleared. */
  clearOnly?: boolean;
  /** A release that is not offered. */
  excludeId?: string;
  placeholder?: string;
  /** Draws the control as an action over many cards, with no choice marked. */
  trigger?: { icon: ReactNode; label: string };
  autoOpen?: boolean;
  disabled?: boolean;
  /** Changing it reads the releases again. */
  readAgain?: number;
  /** The releases, when what holds the picker has read them itself with `useReleases`. */
  source?: PickerReleases;
  onPick: (release: ProjectReleaseDto | null) => void;
  onClose?: () => void;
}) {
  const t = useTranslations('cardRelease');
  const tr = useTranslations('releases');
  const locale = useLocale() as Locale;
  const canCreate = useProjectAccess().can('project:administer');
  const own = useReleases(projectKey, !clearOnly && !source, readAgain);
  const { state, releases, retry } = source ?? own;

  const open = releases.filter((release) => release.open && release.id !== excludeId);
  const options: ComboboxOption<string>[] = [
    ...(clearable ? [{ value: CLEAR, label: t('none') }] : []),
    ...open.map((release) => ({
      value: release.id,
      label: release.version,
      secondary: formatDate(release.releaseDate, locale),
    })),
  ];
  const unlisted = current && !open.some(({ id }) => id === current.id) ? current : null;

  const noneOpen = canCreate
    ? t.rich('picker.noneOpenAdmin', {
        link: (text) => (
          <Link href="/releases" className="text-(--el-link) underline underline-offset-2">
            {text}
          </Link>
        ),
      })
    : t('picker.noneOpen');
  const failure = (
    <span role="alert" className="flex flex-wrap items-center gap-2 text-(--el-text)">
      {t('picker.readFailed')}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        leftIcon={<RefreshCw className="size-[13px]" aria-hidden />}
        onClick={retry}
      >
        {tr('form.retry')}
      </Button>
    </span>
  );

  // What cannot be chosen, and why: under the choices, or in their place when there are none.
  const instead = state === 'failed' ? failure : open.length === 0 ? noneOpen : null;
  const footer = clearOnly
    ? t('picker.doneCard')
    : state === 'reading'
      ? null
      : options.length > 0 && instead
        ? instead
        : unlisted
          ? t('picker.currentClosed', { version: unlisted.version })
          : null;

  return (
    <Combobox
      options={options}
      value={value ?? (trigger || !clearable ? null : CLEAR)}
      onChange={(picked) =>
        onPick(picked === CLEAR ? null : (open.find(({ id }) => id === picked) ?? null))
      }
      label={trigger?.label ?? t('field')}
      placeholder={trigger?.label ?? placeholder ?? unlisted?.version ?? t('none')}
      triggerIcon={trigger?.icon}
      className={
        trigger
          ? 'w-auto font-medium text-(--el-text) [&>span.truncate]:text-(--el-text)'
          : undefined
      }
      searchable={open.length >= SEARCH_FROM}
      searchPlaceholder={t('picker.search')}
      emptyText={options.length === 0 ? instead : t('picker.noMatch')}
      loading={state === 'reading'}
      loadingText={t('picker.reading')}
      footer={footer}
      autoOpen={autoOpen}
      disabled={disabled}
      onClose={onClose}
    />
  );
}
