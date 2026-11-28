'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { KeyRound, RefreshCw, Trash2, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { Modal } from '@/components/ui/Modal';
import { Spinner } from '@/components/ui/Spinner';
import type {
  MintedScipUploadCredentialDto,
  ScipUploadCredentialDto,
} from '@/lib/dto/scipUploadCredentials';
import {
  LIVE_CREDENTIAL_LIMIT,
  MAX_CREDENTIAL_NAME_LENGTH,
  mintRefusalOf,
  uploadCredentialsClient,
  type MintRefusal,
} from './uploadCredentialsClient';
import { UploadCredentialTokenPanel } from './UploadCredentialTokenPanel';
import { UploadRecipeLink } from './UploadRecipeLink';

// AN IMPORTED REPOSITORY'S UPLOAD CREDENTIALS (Story MOTIR-12262 · MOTIR-12340;
// design `design/repository-set/design-notes.md` §20,
// `repositories-room--scip-upload-credentials.mock.html`).
//
// ONE dialog, three phases — manage (name + mint, the list), shown once (the token
// panel), revoke (its confirm) — the `CreateTokenModal` shape plus a revoke phase,
// so there is one focus trap, never a confirm stacked over the list (§20.2).
//
// ⚠️ ONLY AN IMPORTED REPOSITORY OPENS THIS. A Motir-hosted repository's credential
// is minted, installed and repaired by Motir (MOTIR-12357) and has no surface at
// all: no door, no status, no list (§20.1, the reviewer, 2026-11-28). The routes
// refuse a person's call on a hosted row too, so the door's absence is not the gate.
//
// ⚠️ THE LIST IS A CLIENT ISLAND, UPDATED IN PLACE. A mint adds its row and a
// revoke marks its row from the route's own answer, then the list is re-read to
// reconcile. Every read carries a sequence number and an answer a newer read or a
// mutation has overtaken is dropped, so a slow first read cannot erase a row the
// reader just minted (`WatchControl`'s guard).

export interface UploadCredentialsDialogProps {
  projectKey: string;
  /** The room row's id — the routes' `[rowId]`. */
  rowId: string;
  /** The repository's `owner/name`, as the title and every sentence name it. */
  repo: string;
  /** The user-docs guide, or null on a build that publishes no docs. */
  recipeHref: string | null;
  onClose: () => void;
  /** The control that opened the dialog, which gets focus back on close. */
  returnFocusTo?: HTMLElement | null;
}

type ListState =
  | { kind: 'loading' }
  | { kind: 'rows'; rows: ScipUploadCredentialDto[] }
  | { kind: 'error' }
  | { kind: 'notRegistered' };

type Phase =
  | { kind: 'manage' }
  | { kind: 'shown'; minted: MintedScipUploadCredentialDto }
  | { kind: 'revoke'; credential: ScipUploadCredentialDto };

type Notice =
  | { kind: MintRefusal; name: string }
  | { kind: 'mintFailed' }
  | { kind: 'revokeFailed'; name: string };

const GRID =
  'grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,0.8fr)_minmax(0,1fr)] items-center gap-3 px-(--spacing-control-x) py-(--spacing-control-y)';

/** What the list keeps of a mint's answer — never its token (§20.13). */
function listRowOf(minted: MintedScipUploadCredentialDto): ScipUploadCredentialDto {
  return {
    credentialId: minted.credentialId,
    name: minted.name,
    displayPrefix: minted.displayPrefix,
    createdAt: minted.createdAt,
    revokedAt: minted.revokedAt,
  };
}

export function UploadCredentialsDialog({
  projectKey,
  rowId,
  repo,
  recipeHref,
  onClose,
  returnFocusTo,
}: UploadCredentialsDialogProps) {
  const t = useTranslations('repositoryUploadCredentials');
  const format = useFormatter();
  const [list, setList] = useState<ListState>({ kind: 'loading' });
  const [phase, setPhase] = useState<Phase>({ kind: 'manage' });
  const [name, setName] = useState('');
  const [emptySubmitted, setEmptySubmitted] = useState(false);
  const [minting, setMinting] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  /** The shown phase's "I've copied what I need" tick, which enables `Done`. */
  const [understood, setUnderstood] = useState(false);
  const seq = useRef(0);
  const tokenCopyRef = useRef<HTMLButtonElement>(null);

  /** Read the list, and say what it answered — or null when a newer read or a
   *  mutation has overtaken it, so its answer is dropped. */
  const read = useCallback(async (): Promise<ListState | null> => {
    const mine = ++seq.current;
    const answer = await uploadCredentialsClient.list(projectKey, rowId);
    if (mine !== seq.current) return null;
    if (answer.ok) return { kind: 'rows', rows: answer.value };
    return answer.code === 'codegraph_repository_not_registered'
      ? { kind: 'notRegistered' }
      : { kind: 'error' };
  }, [projectKey, rowId]);

  /** A loud read (the first, and Try again): its failure replaces the list. */
  const load = useCallback(
    () =>
      read().then((next) => {
        if (next) setList(next);
      }),
    [read],
  );

  /** A reconcile after a mutation: only a success replaces the rows on screen. */
  const reconcile = () =>
    void read().then((next) => {
      if (next?.kind === 'rows') setList(next);
    });

  useEffect(() => {
    void load();
    // An unmounted dialog applies nothing a read answers late.
    return () => {
      seq.current += 1;
    };
  }, [load]);

  // The shown phase lands on the Token field's Copy button (§20.13).
  useEffect(() => {
    if (phase.kind === 'shown') tokenCopyRef.current?.focus();
  }, [phase.kind]);

  /** Apply a mutation's answer to the rows, overtaking any read in flight. */
  const putRows = (edit: (rows: ScipUploadCredentialDto[]) => ScipUploadCredentialDto[]) => {
    seq.current += 1;
    setList((current) => ({
      kind: 'rows',
      rows: edit(current.kind === 'rows' ? current.rows : []),
    }));
  };

  const trimmed = name.trim();
  const tooLong = trimmed.length > MAX_CREDENTIAL_NAME_LENGTH;
  const nameError = tooLong
    ? t('nameTooLong', { max: MAX_CREDENTIAL_NAME_LENGTH })
    : emptySubmitted && trimmed.length === 0
      ? t('nameEmpty')
      : undefined;

  const mint = async (credentialName: string) => {
    setMinting(true);
    setNotice(null);
    const answer = await uploadCredentialsClient.mint(projectKey, rowId, credentialName);
    setMinting(false);
    if (answer.ok) {
      const row = listRowOf(answer.value);
      putRows((rows) => [row, ...rows.filter((r) => r.credentialId !== row.credentialId)]);
      setName('');
      setEmptySubmitted(false);
      setUnderstood(false);
      setPhase({ kind: 'shown', minted: answer.value });
      reconcile();
      return;
    }
    const refusal = mintRefusalOf(answer.code, answer.retryable);
    setNotice(refusal ? { kind: refusal, name: credentialName } : { kind: 'mintFailed' });
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (minting || tooLong) return;
    if (trimmed.length === 0) {
      setEmptySubmitted(true);
      return;
    }
    void mint(trimmed);
  };

  const revoke = async (credential: ScipUploadCredentialDto) => {
    setPhase({ kind: 'manage' });
    setNotice(null);
    setRevokingId(credential.credentialId);
    const answer = await uploadCredentialsClient.revoke(projectKey, rowId, credential.credentialId);
    setRevokingId(null);
    if (answer.ok) {
      const revokedAt = new Date().toISOString();
      putRows((rows) =>
        rows.map((r) =>
          r.credentialId === credential.credentialId
            ? { ...r, revokedAt: r.revokedAt ?? revokedAt }
            : r,
        ),
      );
      reconcile();
      return;
    }
    setNotice({ kind: 'revokeFailed', name: credential.name });
  };

  const onOpenChange = (open: boolean) => {
    if (open) return;
    // The shown phase leaves only through Done; a pending mint would lose its token.
    if (phase.kind === 'shown' || minting) return;
    if (phase.kind === 'revoke') {
      setPhase({ kind: 'manage' });
      return;
    }
    onClose();
  };

  const onCloseAutoFocus = (event: Event) => {
    if (!returnFocusTo) return;
    event.preventDefault();
    returnFocusTo.focus();
  };

  const date = (iso: string) =>
    format.dateTime(new Date(iso), { day: 'numeric', month: 'short', year: 'numeric' });

  if (phase.kind === 'shown') {
    return (
      <Modal
        open
        onOpenChange={onOpenChange}
        onCloseAutoFocus={onCloseAutoFocus}
        hideClose
        size="lg"
        title={t('shownTitle')}
        className="max-w-[42rem]"
      >
        <Modal.Body>
          <UploadCredentialTokenPanel
            ref={tokenCopyRef}
            minted={phase.minted}
            repo={repo}
            recipeHref={recipeHref}
            understood={understood}
            onUnderstoodChange={setUnderstood}
          />
        </Modal.Body>
        <Modal.Footer className="shrink-0">
          <Button
            type="button"
            variant="primary"
            disabled={!understood}
            onClick={() => {
              setUnderstood(false);
              setPhase({ kind: 'manage' });
            }}
          >
            {t('done')}
          </Button>
        </Modal.Footer>
      </Modal>
    );
  }

  if (phase.kind === 'revoke') {
    return (
      <Modal
        open
        onOpenChange={onOpenChange}
        onCloseAutoFocus={onCloseAutoFocus}
        size="sm"
        title={t('revokeTitle', { name: phase.credential.name })}
      >
        <div className="flex flex-col gap-4" data-element="revoke-confirm">
          <div className="flex gap-3 rounded-(--radius-card) bg-(--el-tint-rose) p-(--spacing-card-padding)">
            <TriangleAlert
              aria-hidden
              className="mt-0.5 size-4 shrink-0 text-(--el-danger-on-surface)"
            />
            <p className="font-sans text-sm text-(--el-text-strong)">{t('revokeImported')}</p>
          </div>
          <Modal.Footer>
            <Button type="button" variant="ghost" onClick={() => setPhase({ kind: 'manage' })}>
              {t('cancel')}
            </Button>
            <Button
              type="button"
              variant="danger"
              leftIcon={<Trash2 className="size-4" aria-hidden />}
              onClick={() => void revoke(phase.credential)}
            >
              {t('revokeConfirm')}
            </Button>
          </Modal.Footer>
        </div>
      </Modal>
    );
  }

  return (
    <Modal
      open
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      size="lg"
      title={t('title', { repo })}
      description={t('hint')}
      className="max-w-[42rem]"
    >
      <Modal.Body className="gap-5" data-element="upload-credentials-section">
        <form className="flex flex-col gap-3" onSubmit={submit} noValidate>
          <div className="flex flex-wrap items-start gap-2">
            <div className="min-w-[14rem] flex-1">
              <Input
                label={t('nameLabel')}
                placeholder={t('namePlaceholder')}
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setEmptySubmitted(false);
                }}
                disabled={minting}
                helperText={nameError ? undefined : t('nameHelper')}
                error={nameError}
                autoComplete="off"
              />
            </div>
            <Button
              type="submit"
              variant="primary"
              className="mt-[1.625rem]"
              disabled={minting || nameError !== undefined}
              loading={minting}
              leftIcon={minting ? undefined : <KeyRound className="size-4 shrink-0" aria-hidden />}
            >
              {minting ? t('minting') : t('mint')}
            </Button>
          </div>
          {notice ? (
            <RefusalNotice
              notice={notice}
              repo={repo}
              retrying={minting}
              onRetry={notice.kind === 'unavailable' ? () => void mint(notice.name) : undefined}
            />
          ) : null}
        </form>

        <div className="flex flex-col gap-2" data-element="credentials-list">
          <h3 className="font-sans text-sm font-semibold text-(--el-text)">{t('listHeading')}</h3>
          <div className="rounded-(--radius-card) border border-(--el-border)">
            {list.kind === 'loading' ? (
              <p
                role="status"
                className="flex items-center gap-2 p-(--spacing-card-padding-12) font-sans text-sm text-(--el-text-secondary)"
              >
                <Spinner size="sm" />
                {t('loading')}
              </p>
            ) : list.kind === 'error' || list.kind === 'notRegistered' ? (
              <div
                role="alert"
                className="flex flex-wrap items-center justify-between gap-3 p-(--spacing-card-padding-12)"
              >
                <p className="flex min-w-0 items-start gap-2 font-sans text-sm text-(--el-text)">
                  <TriangleAlert
                    className="mt-0.5 size-4 shrink-0 text-(--el-danger-on-surface)"
                    aria-hidden
                  />
                  <span>
                    {list.kind === 'notRegistered'
                      ? t('refusedNotRegistered', { repo })
                      : t('loadFailed')}
                  </span>
                </p>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setList({ kind: 'loading' });
                    void load();
                  }}
                  leftIcon={<RefreshCw className="size-3.5 shrink-0" aria-hidden />}
                >
                  {t('tryAgain')}
                </Button>
              </div>
            ) : list.rows.length === 0 ? (
              <p className="p-(--spacing-card-padding-12) font-sans text-sm text-(--el-text-secondary)">
                {t('empty')}
              </p>
            ) : (
              <>
                <div
                  aria-hidden
                  className={`${GRID} border-b border-(--el-border-soft) font-sans text-xs font-medium text-(--el-text-secondary)`}
                >
                  <span>{t('colName')}</span>
                  <span>{t('colPrefix')}</span>
                  <span>{t('colCreated')}</span>
                  <span className="text-right">{t('colRevoked')}</span>
                </div>
                <ul className="divide-y divide-(--el-border-soft)">
                  {list.rows.map((c) => {
                    const revoked = c.revokedAt !== null;
                    const revoking = revokingId === c.credentialId;
                    return (
                      <li
                        key={c.credentialId}
                        data-element="credential-row"
                        data-credential-id={c.credentialId}
                        className={GRID}
                      >
                        <span
                          className={
                            revoked
                              ? 'truncate font-sans text-sm text-(--el-text-secondary) line-through'
                              : 'truncate font-sans text-sm font-medium text-(--el-text)'
                          }
                        >
                          {c.name}
                        </span>
                        <span className="min-w-0 truncate font-mono text-xs text-(--el-text-secondary)">
                          {c.displayPrefix}…
                        </span>
                        <span className="font-sans text-sm text-(--el-text-secondary)">
                          {date(c.createdAt)}
                        </span>
                        <span className="flex justify-end font-sans text-sm text-(--el-text-secondary)">
                          {revoked ? (
                            t('revokedOn', { date: date(c.revokedAt!) })
                          ) : (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={revoking || revokingId !== null}
                              loading={revoking}
                              aria-label={t('revokeLabel', { name: c.name })}
                              onClick={() => setPhase({ kind: 'revoke', credential: c })}
                              className="shrink-0 text-(--el-danger-on-surface) hover:bg-(--el-danger-surface)"
                            >
                              {revoking ? t('revoking') : t('revoke')}
                            </Button>
                          )}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>
        </div>
        <UploadRecipeLink href={recipeHref} />
      </Modal.Body>
    </Modal>
  );
}

function RefusalNotice({
  notice,
  repo,
  retrying,
  onRetry,
}: {
  notice: Notice;
  repo: string;
  retrying: boolean;
  onRetry?: () => void;
}) {
  const t = useTranslations('repositoryUploadCredentials');
  const text =
    notice.kind === 'notRegistered'
      ? t('refusedNotRegistered', { repo })
      : notice.kind === 'limit'
        ? t('refusedLimit', { repo, limit: LIVE_CREDENTIAL_LIMIT })
        : notice.kind === 'unavailable'
          ? t('refusedUnavailable')
          : notice.kind === 'revokeFailed'
            ? t('revokeFailed', { name: notice.name })
            : t('mintFailed');
  return (
    <div
      role="alert"
      data-element="refusal-notice"
      className="flex flex-wrap items-center gap-3 rounded-(--radius-card) bg-(--el-tint-rose) p-(--spacing-card-padding-12)"
    >
      <p className="flex min-w-0 flex-1 items-start gap-2 font-sans text-sm text-(--el-text-strong)">
        <TriangleAlert
          className="mt-0.5 size-4 shrink-0 text-(--el-danger-on-surface)"
          aria-hidden
        />
        <span>{text}</span>
      </p>
      {onRetry ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={retrying}
          onClick={onRetry}
          leftIcon={<RefreshCw className="size-3.5 shrink-0" aria-hidden />}
        >
          {t('retry')}
        </Button>
      ) : null}
    </div>
  );
}
