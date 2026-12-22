'use client';

import { useEffect, useId, useState, useTransition } from 'react';
import { useTranslations } from 'next-intl';
import { Check, CircleAlert, FolderX, Info, Plus, Undo2, X } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { Pill } from '@/components/ui/Pill';
import { Spinner } from '@/components/ui/Spinner';
import {
  folderListInForce,
  folderNameError,
  splitFolderLists,
  type FolderNameError,
} from '@/lib/codeGraph/skippedFolders';
import type { SkippedFoldersViewDTO } from '@/lib/dto/codeContext';
import {
  loadSkippedFoldersAction,
  saveSkippedFoldersAction,
  type LoadSkippedFoldersResult,
} from '../_actions';

// WHICH FOLDERS PRECISE READING SKIPS — the dialog (MOTIR-13140 · design MOTIR-13138,
// design/code-context §20, `code-context--precise-skip-folders.mock.html`).
//
// ONE `Modal size="lg"` per repository: the folder names (add, stop skipping, remove),
// then what the latest indexed commit did with them. It loads its list when it opens
// (panel 8b), and a change is a SAVE of the whole list — the code graph replaces it as a
// whole — so edits stay local until `Save changes` and a failed save loses none of them.
//
// ⚠️ A SKIPPED FOLDER IS TOLD APART BY A GLYPH AND A SENTENCE, NEVER BY COLOUR (§20.7):
// every row says `Skipped` or `Not skipped`, and a stopped default is also struck through.

/** At most this many roots of a commit's group are listed; the rest are counted (§20.6 panel 10). */
export const COMMIT_ROWS_SHOWN = 5;

/** The short sha the commit heading shows, at git's own length. */
const SHORT_SHA_LENGTH = 7;

const FIELD_ERROR_KEY = {
  empty: 'errEmpty',
  path: 'errPath',
  dots: 'errDots',
  duplicate: 'errDuplicate',
  defaultOff: 'errDefaultOff',
} as const satisfies Record<FolderNameError, string>;

type Load =
  | { phase: 'loading' }
  | { phase: 'failed' }
  | { phase: 'ready'; view: SkippedFoldersViewDTO };

/** Why a save did not go through, as the one callout the footer draws (panel 5c). */
type SaveFailure = { kind: 'failed' } | { kind: 'forbidden' } | { kind: 'refused'; detail: string };

const monoName = 'font-mono text-sm text-(--el-text)';

function CommitSection({ view, pending }: { view: SkippedFoldersViewDTO; pending: boolean }) {
  const t = useTranslations('code.repositories.preciseSkip');
  const commit = view.latestCommit;
  if (commit === null) {
    return <p className="font-sans text-sm text-(--el-text-secondary)">{t('noCommit')}</p>;
  }
  const sha = commit.sha.slice(0, SHORT_SHA_LENGTH);
  const groups = [
    {
      key: 'skipped',
      heading: t('skippedGroup', { count: commit.skipped.length }),
      icon: <FolderX className="h-3.5 w-3.5 shrink-0 text-(--el-warning)" aria-hidden />,
      empty: t('noneSkipped'),
      rows: commit.skipped.map((s) => ({
        root: s.root,
        note: t('rowSkipped', { folder: s.folder }),
      })),
    },
    {
      key: 'read',
      heading: t('readGroup', { count: commit.read.length }),
      icon: <Check className="h-3.5 w-3.5 shrink-0 text-(--el-success)" aria-hidden />,
      empty: t('noneRead'),
      rows: commit.read.map((r) => ({
        root: r.root,
        note: t('rowRead', { indexer: r.indexer }),
      })),
    },
  ];
  return (
    <section className="flex flex-col gap-2" aria-labelledby="skipped-commit-heading">
      <h3
        id="skipped-commit-heading"
        className="font-sans text-sm font-medium text-(--el-text-strong)"
      >
        {t('commitHeading', { sha })}
      </h3>
      {pending ? (
        <p className="font-sans text-sm text-(--el-text-secondary)">
          {t('commitPending', { sha })}
        </p>
      ) : null}
      {groups.map((group) => (
        <div key={group.key} className="flex flex-col gap-1">
          <p className="flex items-center gap-1.5 font-sans text-sm font-medium text-(--el-text-strong)">
            {group.icon}
            {group.heading}
          </p>
          {group.rows.length === 0 ? (
            <p className="font-sans text-sm text-(--el-text-secondary)">{group.empty}</p>
          ) : (
            <ul
              aria-label={group.heading}
              className="flex flex-col divide-y divide-(--el-border-soft) rounded-(--radius-card) border border-(--el-border)"
            >
              {group.rows.slice(0, COMMIT_ROWS_SHOWN).map((row, i) => (
                <li
                  key={`${row.root}-${i}`}
                  className="flex flex-wrap items-center justify-between gap-x-3 px-(--spacing-control-x-12) py-(--spacing-control-y-8)"
                >
                  <span className={`${monoName} min-w-0 truncate`}>{row.root || '.'}</span>
                  <span className="font-sans text-sm text-(--el-text-secondary)">{row.note}</span>
                </li>
              ))}
              {group.rows.length > COMMIT_ROWS_SHOWN ? (
                <li className="px-(--spacing-control-x-12) py-(--spacing-control-y-8) font-sans text-sm text-(--el-text-secondary)">
                  {t('more', { count: group.rows.length - COMMIT_ROWS_SHOWN })}
                </li>
              ) : null}
            </ul>
          )}
        </div>
      ))}
    </section>
  );
}

function NameRow({
  name,
  tag,
  skipped,
  unsaved,
  action,
}: {
  name: string;
  tag: 'default' | 'added';
  skipped: boolean;
  unsaved: boolean;
  action: React.ReactNode;
}) {
  const t = useTranslations('code.repositories.preciseSkip');
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-1 px-(--spacing-control-x-12) py-(--spacing-control-y-8)">
      <span className={`${monoName} min-w-0 ${skipped ? '' : 'line-through'}`}>{name}</span>
      <Pill tone="neutral">{tag === 'default' ? t('tagDefault') : t('tagAdded')}</Pill>
      <span className="flex items-center gap-1 font-sans text-sm text-(--el-text-secondary)">
        {skipped ? (
          <FolderX className="h-3.5 w-3.5" aria-hidden />
        ) : (
          <Check className="h-3.5 w-3.5" aria-hidden />
        )}
        {skipped ? t('stateSkipped') : t('stateNotSkipped')}
      </span>
      {unsaved ? (
        <span className="font-sans text-sm text-(--el-text-secondary)">{t('notSaved')}</span>
      ) : null}
      {action ? <span className="ml-auto">{action}</span> : null}
    </li>
  );
}

/** The loaded dialog body: the editor (or its read-only reading) and the commit section. */
function ReadyBody({
  repoRef,
  view,
  onSaved,
  onClose,
}: {
  repoRef: string;
  view: SkippedFoldersViewDTO;
  onSaved: () => void;
  onClose: () => void;
}) {
  const t = useTranslations('code.repositories.preciseSkip');
  const fieldId = useId();
  const base = splitFolderLists(view.folders, view.defaults);
  const [stopped, setStopped] = useState<string[]>(base.stopped);
  const [added, setAdded] = useState<string[]>(base.added);
  const [draft, setDraft] = useState('');
  const [fieldError, setFieldError] = useState<{ key: FolderNameError; name: string } | null>(null);
  const [failure, setFailure] = useState<SaveFailure | null>(null);
  const [saving, startSaving] = useTransition();

  const inForce = folderListInForce(view.defaults, stopped, added);
  const dirty =
    stopped.length !== base.stopped.length ||
    added.length !== base.added.length ||
    stopped.some((n) => !base.stopped.includes(n)) ||
    added.some((n) => !base.added.includes(n));

  function addName() {
    const name = draft.trim();
    const error = folderNameError(name, { defaults: view.defaults, inForce });
    if (error !== null) return setFieldError({ key: error, name });
    setAdded([...added, name]);
    setDraft('');
    setFieldError(null);
  }

  function save() {
    setFailure(null);
    startSaving(async () => {
      const result = await saveSkippedFoldersAction(repoRef, inForce);
      if (result.ok) return onSaved();
      // A state update after an await leaves the transition unless wrapped again.
      startSaving(() => {
        if (result.reason === 'invalid') {
          setFieldError({ key: result.error, name: result.name });
        } else if (result.reason === 'refused') {
          setFailure({ kind: 'refused', detail: result.detail });
        } else {
          setFailure({ kind: result.reason === 'forbidden' ? 'forbidden' : 'failed' });
        }
      });
    });
  }

  const canManage = view.canManage;
  return (
    <>
      <Modal.Body>
        <div className="flex flex-col gap-4">
          {!canManage ? (
            <p className="flex gap-2 rounded-(--radius-control) bg-(--el-tint-sky) px-(--spacing-control-x-12) py-(--spacing-control-y-8) text-sm text-(--el-text-strong)">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-(--el-info)" aria-hidden />
              <span>{t('readOnly')}</span>
            </p>
          ) : null}

          <section className="flex flex-col gap-2">
            <h3 className="font-sans text-sm font-medium text-(--el-text-strong)">
              {t('listHeading')}
            </h3>
            <p className="font-sans text-sm text-(--el-text-secondary)">{t('listHint')}</p>
            <ul
              aria-label={t('listHeading')}
              className="flex flex-col divide-y divide-(--el-border-soft) rounded-(--radius-card) border border-(--el-border)"
            >
              {view.defaults.map((name) => {
                const isStopped = stopped.includes(name);
                return (
                  <NameRow
                    key={`default-${name}`}
                    name={name}
                    tag="default"
                    skipped={!isStopped}
                    unsaved={isStopped !== base.stopped.includes(name)}
                    action={
                      canManage ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          aria-label={
                            isStopped
                              ? t('skipAgainLabel', { name })
                              : t('stopSkippingLabel', { name })
                          }
                          leftIcon={
                            isStopped ? (
                              <Undo2 className="h-3.5 w-3.5" aria-hidden />
                            ) : (
                              <X className="h-3.5 w-3.5" aria-hidden />
                            )
                          }
                          onClick={() =>
                            setStopped(
                              isStopped ? stopped.filter((n) => n !== name) : [...stopped, name],
                            )
                          }
                        >
                          {isStopped ? t('skipAgain') : t('stopSkipping')}
                        </Button>
                      ) : null
                    }
                  />
                );
              })}
              {added.map((name) => (
                <NameRow
                  key={`added-${name}`}
                  name={name}
                  tag="added"
                  skipped
                  unsaved={!base.added.includes(name)}
                  action={
                    canManage ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label={t('removeLabel', { name })}
                        leftIcon={<X className="h-3.5 w-3.5" aria-hidden />}
                        onClick={() => setAdded(added.filter((n) => n !== name))}
                      >
                        {t('remove')}
                      </Button>
                    ) : null
                  }
                />
              ))}
            </ul>
            {canManage ? (
              <form
                className="flex items-start gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  addName();
                }}
              >
                <div className="min-w-0 flex-1">
                  <Input
                    id={fieldId}
                    label={t('addLabel')}
                    placeholder={t('addPlaceholder')}
                    helperText={t('addHelper')}
                    value={draft}
                    autoComplete="off"
                    spellCheck={false}
                    error={
                      fieldError
                        ? t(FIELD_ERROR_KEY[fieldError.key], { name: fieldError.name })
                        : undefined
                    }
                    onChange={(event) => {
                      setDraft(event.target.value);
                      setFieldError(null);
                    }}
                  />
                </div>
                <Button
                  type="submit"
                  variant="secondary"
                  size="sm"
                  className="mt-6"
                  leftIcon={<Plus className="h-3.5 w-3.5" aria-hidden />}
                  disabled={draft.trim() === '' || fieldError !== null}
                >
                  {t('add')}
                </Button>
              </form>
            ) : null}
          </section>

          <CommitSection view={view} pending={dirty} />
        </div>
      </Modal.Body>
      <Modal.Footer>
        <div className="flex w-full flex-col gap-3">
          {failure !== null ? (
            <p
              role="alert"
              className="flex gap-2 rounded-(--radius-control) bg-(--el-tint-rose) px-(--spacing-control-x-12) py-(--spacing-control-y-8) text-sm text-(--el-text-strong)"
            >
              <CircleAlert
                className="mt-0.5 h-4 w-4 shrink-0 text-(--el-danger-on-surface)"
                aria-hidden
              />
              <span>
                {failure.kind === 'refused'
                  ? t('saveRefused', { detail: failure.detail })
                  : failure.kind === 'forbidden'
                    ? t('saveForbidden')
                    : t('saveFailed')}
              </span>
            </p>
          ) : null}
          <p className="font-sans text-sm text-(--el-text-secondary)">{t('applyNote')}</p>
          <div className="flex justify-end gap-2">
            {canManage ? (
              <>
                <Button variant="ghost" onClick={onClose} disabled={saving}>
                  {t('cancel')}
                </Button>
                <Button onClick={save} disabled={!dirty} loading={saving}>
                  {saving ? t('saving') : t('save')}
                </Button>
              </>
            ) : (
              <Button variant="secondary" onClick={onClose}>
                {t('close')}
              </Button>
            )}
          </div>
        </div>
      </Modal.Footer>
    </>
  );
}

/**
 * The skipped-folders dialog of one repository. It loads when it opens and is mounted
 * only while open, so its edit state starts fresh from the saved list every time.
 */
export function SkippedFoldersDialog({
  repoRef,
  open,
  onOpenChange,
  onSaved,
}: {
  repoRef: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The list was saved: the row re-reads and says so. */
  onSaved: () => void;
}) {
  const t = useTranslations('code.repositories.preciseSkip');
  const [load, setLoad] = useState<Load>({ phase: 'loading' });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open) return;
    let current = true;
    void loadSkippedFoldersAction(repoRef).then((result: LoadSkippedFoldersResult) => {
      if (current) setLoad(result.ok ? { phase: 'ready', view: result.view } : { phase: 'failed' });
    });
    return () => {
      current = false;
      // Each close or retry starts the next read from "loading".
      setLoad({ phase: 'loading' });
    };
  }, [open, repoRef, attempt]);

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      size="lg"
      title={t('title', { repo: repoRef })}
      description={t('explain')}
    >
      {load.phase === 'loading' ? (
        <Modal.Body>
          <p
            role="status"
            className="flex items-center gap-2 font-sans text-sm text-(--el-text-secondary)"
          >
            <Spinner size="sm" />
            {t('loading')}
          </p>
        </Modal.Body>
      ) : load.phase === 'failed' ? (
        <Modal.Body>
          <div
            role="alert"
            className="flex flex-wrap items-center gap-3 rounded-(--radius-control) bg-(--el-tint-rose) px-(--spacing-control-x-12) py-(--spacing-control-y-8) text-sm text-(--el-text-strong)"
          >
            <CircleAlert className="h-4 w-4 shrink-0 text-(--el-danger-on-surface)" aria-hidden />
            <span className="min-w-0 flex-1">{t('loadFailed')}</span>
            <Button variant="secondary" size="sm" onClick={() => setAttempt((n) => n + 1)}>
              {t('tryAgain')}
            </Button>
          </div>
        </Modal.Body>
      ) : (
        <ReadyBody
          repoRef={repoRef}
          view={load.view}
          onSaved={onSaved}
          onClose={() => onOpenChange(false)}
        />
      )}
    </Modal>
  );
}
