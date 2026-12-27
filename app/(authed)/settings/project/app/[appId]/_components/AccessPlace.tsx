'use client';

import { useCallback, useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useTranslations } from 'next-intl';
import { CircleAlert, CircleCheck, Lock } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { ErrorState } from '@/components/ui/ErrorState';
import { Spinner } from '@/components/ui/Spinner';
import type { ApplicationAccessDto } from '@/lib/dto/applicationAccess';
import { applicationAccessClient } from '@/lib/hosting/applicationAccessClient';
import type { ApplicationAccess } from '@/lib/publicAddresses/applicationAccess';
import { AccessBadge, AccessBadgeLoading } from './AccessBadge';
import { MakePublicConfirmation } from './MakePublicConfirmation';

// The app's own surface's ACCESS PLACE (Story MOTIR-13134 · MOTIR-13452, design MOTIR-13133
// §16.3), filled with who can open the app (Story MOTIR-9817 · MOTIR-13610, design MOTIR-9815
// §17): the Access heading, the Access badge and the Access setting, with the Make-public
// confirmation between choosing Public and storing it.
//
// ⚠️ THE BADGE AND THE SENTENCES SAY WHAT IS STORED. The place reads the stored access in the
// browser when it mounts and replaces it only from the route's own answer: a change is never
// shown as made before the route says so, and a read that fails shows no value at all. Two of
// the catalogue's lines are worded for one direction, so each is drawn only where it is true:
// the saved line once Public is stored, the save-failed line while Members only still is.
//
// One sequence counter over the read and the writes, so a late answer never lands over a newer
// one.

export interface AccessPlaceProps {
  projectKey: string;
  /** The app's repository row; null when the build record names none. */
  repositoryId: string | null;
  /** The app's production address, without a scheme; null when it is not known. */
  address: string | null;
}

type AccessView =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | ({ kind: 'ready' } & ApplicationAccessDto);

/** What the last thing the person did came to; it stands until they do the next one. */
type Outcome =
  | { kind: 'saved' }
  | { kind: 'cancelled' }
  | { kind: 'failed'; wanted: ApplicationAccess };

const NO_APPLICATION: AccessView = { kind: 'ready', access: null, editable: false };

const OPTIONS = [
  { value: 'members_only', word: 'value.membersOnly', hint: 'setting.membersOnlyHint' },
  { value: 'public', word: 'value.public', hint: 'setting.publicHint' },
] as const;

/** The stored access, and everything that changes it. */
function useApplicationAccess(projectKey: string, repositoryId: string | null) {
  const [view, setView] = useState<AccessView>(repositoryId ? { kind: 'loading' } : NO_APPLICATION);
  const [pending, setPending] = useState<ApplicationAccess | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const seq = useRef(0);

  const read = useCallback(async () => {
    if (!repositoryId) return;
    const mine = ++seq.current;
    const result = await applicationAccessClient.read(projectKey, repositoryId);
    if (mine !== seq.current) return;
    setView(result.ok ? { kind: 'ready', ...result.data } : { kind: 'failed' });
  }, [projectKey, repositoryId]);

  useEffect(() => {
    void read();
    return () => {
      seq.current += 1;
    };
  }, [read]);

  const retryRead = () => {
    setView({ kind: 'loading' });
    void read();
  };

  const write = async (wanted: ApplicationAccess) => {
    if (!repositoryId) return;
    const mine = ++seq.current;
    setPending(wanted);
    setOutcome(null);
    const result = await applicationAccessClient.write(projectKey, repositoryId, wanted);
    if (mine !== seq.current) return;
    setPending(null);
    if (!result.ok) {
      setOutcome({ kind: 'failed', wanted });
      return;
    }
    setView({ kind: 'ready', ...result.data });
    setOutcome(result.data.access === 'public' ? { kind: 'saved' } : null);
  };

  return { view, pending, outcome, setOutcome, retryRead, write };
}

function focusChosen(setting: HTMLElement | null) {
  const chosen = setting?.querySelector('input:checked') as HTMLInputElement | null;
  chosen?.focus();
}

/** The place's own behaviour: what may be chosen, the confirmation, and where the focus goes. */
function useAccessPlace(
  { projectKey, repositoryId, address }: AccessPlaceProps,
  setting: RefObject<HTMLDivElement | null>,
) {
  const state = useApplicationAccess(projectKey, repositoryId);
  const { view, pending, setOutcome, write } = state;
  const [confirming, setConfirming] = useState(false);
  const stored = view.kind === 'ready' ? view.access : null;
  const changeable =
    view.kind === 'ready' &&
    view.editable &&
    stored !== null &&
    address !== null &&
    pending === null;

  // The control a write was started from is disabled or gone while it is saved, so the focus
  // falls out of the page or stays on an option that is no longer the chosen one; it comes
  // back to the chosen option once the answer is drawn. Focus anywhere else is left alone.
  const [answered, setAnswered] = useState(0);
  useEffect(() => {
    const active = document.activeElement;
    if (answered > 0 && (active === document.body || setting.current?.contains(active)))
      focusChosen(setting.current);
  }, [answered, setting]);

  const store = async (wanted: ApplicationAccess) => {
    await write(wanted);
    setConfirming(false);
    setAnswered((n) => n + 1);
  };
  const choose = (wanted: ApplicationAccess) => {
    if (!changeable || wanted === stored) return;
    if (wanted === 'members_only') {
      void store(wanted);
      return;
    }
    setOutcome(null);
    setConfirming(true);
  };
  const cancel = () => {
    setConfirming(false);
    setOutcome({ kind: 'cancelled' });
  };
  return { ...state, stored, changeable, confirming, store, choose, cancel };
}

export function AccessPlace(props: AccessPlaceProps) {
  const t = useTranslations('settings.appSurface');
  const { address } = props;
  const setting = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const place = useAccessPlace(props, setting);
  const { view, stored } = place;
  return (
    <div
      role="region"
      aria-label={t('accessPlace')}
      data-testid="app-surface-access-place"
      className="flex flex-col gap-3 border-t border-(--el-border) pt-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={headingId} className="font-serif text-lg font-semibold text-(--el-text)">
          {t('access.heading')}
        </h2>
        {view.kind === 'loading' ? <AccessBadgeLoading /> : null}
        {stored ? <AccessBadge access={stored} /> : null}
      </div>
      {view.kind === 'loading' ? <SettingLoading /> : null}
      {view.kind === 'failed' ? (
        <ErrorState
          title={t('access.setting.readError')}
          retry={place.retryRead}
          retryLabel={t('access.setting.retry')}
          data-testid="app-access-read-error"
        />
      ) : null}
      {view.kind === 'ready' ? (
        <AccessSetting
          ref={setting}
          place={place}
          headingId={headingId}
          address={address}
          readOnly={stored !== null && !view.editable}
        />
      ) : null}
      {address ? (
        <MakePublicConfirmation
          open={place.confirming}
          saving={place.pending !== null}
          address={address}
          onCancel={place.cancel}
          onConfirm={() => void place.store('public')}
          onClosed={() => focusChosen(setting.current)}
        />
      ) : null}
    </div>
  );
}

/** The setting once it is read: the two options, the address, and what the last change came to. */
function AccessSetting({
  ref,
  place,
  headingId,
  address,
  readOnly,
}: {
  ref: RefObject<HTMLDivElement | null>;
  place: ReturnType<typeof useAccessPlace>;
  headingId: string;
  address: string | null;
  readOnly: boolean;
}) {
  const t = useTranslations('settings.appSurface.access.setting');
  const { pending, stored, changeable } = place;
  return (
    <>
      <div
        ref={ref}
        role="radiogroup"
        aria-labelledby={headingId}
        aria-disabled={!changeable || undefined}
        className="flex flex-col gap-2"
        data-testid="app-access-setting"
      >
        {OPTIONS.map((option) => (
          <AccessOption
            key={option.value}
            option={option}
            group={headingId}
            checked={(pending ?? stored) === option.value}
            disabled={!changeable}
            onChoose={place.choose}
          />
        ))}
      </div>
      {address ? (
        <p className="text-xs break-words text-(--el-text-secondary)">
          {t('address', { address })}
        </p>
      ) : null}
      {readOnly ? (
        <p role="note" className="flex items-start gap-1.5 text-xs text-(--el-text)">
          <Lock className="mt-px size-3.5 shrink-0" aria-hidden />
          {t('readOnly')}
        </p>
      ) : null}
      <SettingState
        pending={pending !== null}
        outcome={place.outcome}
        stored={stored}
        onRetry={(wanted) => void place.store(wanted)}
      />
    </>
  );
}

function SettingLoading() {
  const t = useTranslations('settings.appSurface.access.setting');
  return (
    <div aria-busy="true" className="flex flex-col gap-2" data-testid="app-access-loading">
      <p role="status" className="flex items-center gap-2 text-sm text-(--el-text-secondary)">
        <Spinner size="sm" aria-hidden />
        {t('loading')}
      </p>
      <span className="block h-(--height-control-48) w-full rounded-(--radius-control) bg-(--el-muted)" />
      <span className="block h-(--height-control-48) w-full rounded-(--radius-control) bg-(--el-muted)" />
    </div>
  );
}

/** One option: the shipped drawn-face radio tile, named by its word and described by its hint. */
function AccessOption({
  option: { value, word, hint },
  group,
  checked,
  disabled,
  onChoose,
}: {
  option: (typeof OPTIONS)[number];
  group: string;
  checked: boolean;
  disabled: boolean;
  onChoose: (access: ApplicationAccess) => void;
}) {
  const t = useTranslations('settings.appSurface.access');
  const id = `${group}-${value}`;
  return (
    <label
      className={`relative flex items-start gap-3 rounded-(--radius-card) border px-(--spacing-card-padding-12) py-(--spacing-control-y-8) has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-(--focus-ring-color) ${
        disabled ? 'cursor-default' : 'cursor-pointer hover:bg-(--el-surface)'
      } ${checked ? 'border-(--el-accent) bg-(--el-surface)' : 'border-(--el-border)'}`}
    >
      <input
        type="radio"
        name={group}
        value={value}
        checked={checked}
        disabled={disabled}
        onChange={() => onChoose(value)}
        aria-labelledby={id}
        aria-describedby={`${id}-hint`}
        className="sr-only"
      />
      <span
        aria-hidden
        className={`mt-1 flex size-4 shrink-0 items-center justify-center rounded-full border-2 ${
          checked ? 'border-(--el-accent)' : 'border-(--el-border-strong)'
        }`}
      >
        {checked ? <span className="size-2 rounded-full bg-(--el-accent)" /> : null}
      </span>
      <span className="flex min-w-0 flex-col">
        <span id={id} className="text-sm font-medium text-(--el-text)">
          {t(word)}
        </span>
        <span id={`${id}-hint`} className="text-xs text-(--el-text-secondary)">
          {t(hint)}
        </span>
      </span>
    </label>
  );
}

/** The one line under the setting: saving, or what the last change came to. */
function SettingState({
  pending,
  outcome,
  stored,
  onRetry,
}: {
  pending: boolean;
  outcome: Outcome | null;
  stored: ApplicationAccess | null;
  onRetry: (wanted: ApplicationAccess) => void;
}) {
  const t = useTranslations('settings.appSurface.access');
  if (pending) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-(--el-text)">
        <Spinner size="sm" aria-hidden />
        {t('setting.saving')}
      </p>
    );
  }
  if (outcome === null) return null;
  if (outcome.kind === 'failed') {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center gap-2 text-sm text-(--el-danger-on-surface)"
        data-testid="app-access-save-failed"
      >
        <CircleAlert className="size-4 shrink-0" aria-hidden />
        {/* The sentence names Members only, so it is said only while that is what is stored. */}
        {stored === 'members_only' ? <span>{t('setting.saveFailed')}</span> : null}
        <Button variant="secondary" size="sm" onClick={() => onRetry(outcome.wanted)}>
          {t('setting.retry')}
        </Button>
      </div>
    );
  }
  return (
    <p role="status" className="flex items-center gap-1.5 text-sm text-(--el-text)">
      {outcome.kind === 'saved' ? <CircleCheck className="size-4 shrink-0" aria-hidden /> : null}
      {t(outcome.kind === 'saved' ? 'setting.saved' : 'confirm.cancelled')}
    </p>
  );
}
