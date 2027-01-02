'use client';

import {
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { History, Info, MessageSquare, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/Button';
import type { MentionCandidate } from '@/components/ui/MarkdownEditor';
import { useToast } from '@/components/ui/Toast';
import type {
  PageAnchorVerdicts,
  PageEditorHostPassageComment,
  PagePassage,
  PageSaveStatus,
} from '@/components/pages/PageEditorHost';
import {
  PageArchivedBanner,
  type ArchivedPageInfo,
} from '@/components/pages/archive/PageArchivedBanner';
import type { PageParentDto, RestorePageVersionResultDto } from '@/lib/dto/pages';
import type { LevelKey } from '@/components/pages/tree/pageTreeRow';
import type { PageCommentDto } from '@/lib/pages';
import type { WorkItemRefMap } from '@/lib/dto/workItems';
import { IssueQuickViewController } from '@/app/(authed)/items/_components/IssueQuickViewController';
import { cn } from '@/lib/utils/cn';
import { HistoryNotice, PageHistoryPanel } from './PageHistoryPanel';
import { LinkedWorkItemsStrip } from './LinkedWorkItemsStrip';
import { PageActionsMenu } from './PageActionsMenu';
import {
  PageDiscussionPanel,
  type PageThreadArrival,
  type PostedPageThread,
} from './PageDiscussionPanel';
import { shallowPush, shallowReplace } from '@/lib/navigation/shallowUrl';
import { createPageComment, type PageCommentRefusal } from './pageCommentsClient';
import { PageVersionRestore, type RestoreRefusal } from './PageVersionRestore';
import { PageVersionView } from './PageVersionView';

const RESTORE_NOTE_ID = 'page-restore-note';

// The page at its own address (Story MOTIR-5752 · MOTIR-7280), drawn by
// `design/pages/page.mock.html` states 6–10: the title, then the editor. The
// "← Pages" link sits ABOVE this view in `page.tsx`, outside the boundary,
// because it is static (state 11).
//
// ⚠️ THE EDITOR IS LOADED LAZILY, and that is what the route's in-page
// `<Suspense>` waits on. The page's server read is its GATE — it decides
// existence, so it must settle before anything streams or a missing page would
// 404 under a 200 (CLAUDE.md § A `loading.tsx` may NOT sit above a route that
// decides existence). What is left to wait for after the gate is the editor's own
// code (Tiptap, ProseMirror and Yjs), so that is what the frame covers.
const PageEditorHost = lazy(() => import('@/components/pages/PageEditorHost'));

/** What the view needs of the page — `PageDto`, minus what it does not draw. */
export interface PageViewPage {
  id: string;
  title: string;
  /** The stored Yjs state, base64. */
  bodyState: string;
  canEdit: boolean;
  /**
   * The archive state (Story MOTIR-5755 · MOTIR-7423): set for an archived page,
   * which renders read-only under the archived banner. `null` / omitted: live.
   */
  archived?: (Omit<ArchivedPageInfo, 'id' | 'title'> & { subPageCount: number }) | null;
  /** `page:delete` — the ⋯ menu ends with Delete… (MOTIR-13838). */
  canDelete?: boolean;
  /** Where the page sits (`null`: it could not be read), and the tree rows on the way there. */
  currentParent?: PageParentDto | null;
  placePath?: LevelKey[];
  /** Its parent's title (the breadcrumb's last page), for the restored-elsewhere reason. */
  parentTitle?: string | null;
  /** `PageDto.projectId` — the one project the work-item picker searches (MOTIR-7574). */
  projectId?: string;
  /** `PageDto.workItemRefs` — the live data of every work item the body mentions. */
  workItemRefs?: WorkItemRefMap;
  /**
   * `work_item:edit` on the page's project (MOTIR-9200) — the Linked work items strip's
   * own capability. NOT `canEdit` (that is `page:edit`): it decides whether the strip
   * paints before its read answers, and the write re-checks the pair.
   */
  canLinkWorkItems?: boolean;
}

export interface PageViewProps {
  page: PageViewPage;
  /** The reader's user id, so their own versions read "You" in the history. */
  viewerId: string;
  /** The reader's display name — the discussion composer's avatar. */
  viewerName?: string;
  /**
   * The mention picker's roster for the discussion (MOTIR-10874) — the project's
   * members, handed only to a reader who holds `comment:add` on a live page.
   */
  mentionCandidates?: MentionCandidate[];
  /**
   * `comment:add` on a LIVE page (MOTIR-10900) — the editor offers the Selection
   * action only when it is set; otherwise no action is drawn, never a disabled one.
   */
  mayComment?: boolean;
  /** Open threads on the page, read on the server, for the Discussion control's chip. */
  openThreadCount?: number;
  /**
   * The page's open ANCHORED roots, read on the server (MOTIR-10899) — handed to
   * the LIVE editor only, which washes each one's passage. The History column's
   * version is given none, so it draws no wash.
   */
  inlineThreads?: PageCommentDto[];
  /** `PAGE_TITLE_MAX_LENGTH`, handed down so this client file imports no package. */
  titleMaxLength: number;
}

/** Quiet before a title edit is sent (the card: "after 800 ms of quiet"). */
export const TITLE_RENAME_QUIET_MS = 800;

/** The heading's size and place, shared by the field and the read-only `<h1>`. */
const TITLE_CLASS = 'block w-full font-serif text-2xl leading-8 font-semibold text-(--el-text)';

/** No roster: the reader holds no `comment:add` here, or the page is archived. */
const EMPTY_ROSTER: MentionCandidate[] = [];

/** No anchored threads on the page. */
const NO_INLINE_THREADS: PageCommentDto[] = [];

/** A passage to bring into view, and whether it takes focus (Show in page). */
interface PassageRequest {
  readonly threadId: string;
  readonly seq: number;
  readonly focus: boolean;
}

/**
 * Scroll a washed passage into view — only when it is not already, instantly
 * under reduced motion — and, for the keyboard route, move focus onto it.
 */
function revealPassage(wash: HTMLElement, focus: boolean): void {
  const box = wash.getBoundingClientRect();
  const height = window.innerHeight || document.documentElement.clientHeight;
  if (box.top < 0 || box.bottom > height) {
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    wash.scrollIntoView({ block: 'center', behavior: reduced ? 'auto' : 'smooth' });
  }
  if (focus) wash.focus({ preventScroll: true });
}

type RenameError = { kind: 'tooLong'; limit: number } | { kind: 'failed' } | null;

export function PageView({
  page,
  viewerId,
  viewerName = '',
  mentionCandidates = EMPTY_ROSTER,
  mayComment = false,
  openThreadCount = 0,
  inlineThreads = NO_INLINE_THREADS,
  titleMaxLength,
}: PageViewProps) {
  const t = useTranslations('pages');
  const [savedTitle, setSavedTitle] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const historyButtonRef = useRef<HTMLButtonElement>(null);
  const discussionButtonRef = useRef<HTMLButtonElement>(null);

  // ── History (Story MOTIR-5754 · MOTIR-7387) ──────────────────────────────
  // The panel's open state, the version shown in compare, and the "version is
  // gone" notice live here, because the title row's control, the compare split
  // and the panel all read them. A page opens with history closed; `page.tsx`
  // keys this view by page id, so navigating to another page closes it.
  // A link to ONE VERSION — `?version=<n>`, which the decision port's *Open page* and
  // *Compare with current* use (MOTIR-7436) — opens with History open on that version's
  // compare view, because the live page may have moved past what was decided.
  const searchParams = useSearchParams();
  const linkedVersion = (() => {
    const raw = Number(searchParams?.get('version'));
    return Number.isInteger(raw) && raw > 0 ? raw : null;
  })();
  // A link to ONE THREAD — `?thread=<rootCommentId>` (MOTIR-10902) — opens the
  // discussion at it instead, and wins over a version link: the two share a column.
  const linkedThread = searchParams?.get('thread') || null;
  const [historyOpen, setHistoryOpen] = useState(linkedVersion !== null && linkedThread === null);
  const [selected, setSelected] = useState<number | null>(
    linkedThread === null ? linkedVersion : null,
  );
  const [goneNumber, setGoneNumber] = useState<number | null>(null);
  const [listKey, setListKey] = useState(0);

  // ── Restore (MOTIR-7388) ─────────────────────────────────────────────────
  // The live editor's state and its GENERATION, the host's `key`: a restore
  // adopts the server's resulting state and bumps the generation, so the editor
  // REMOUNTS on the restored document instead of carrying on with a stale one.
  // The save status is what holds Restore while edits are unsaved.
  const { toast } = useToast();
  const [bodyState, setBodyState] = useState(page.bodyState);
  const [generation, setGeneration] = useState(0);
  const [saveStatus, setSaveStatus] = useState<PageSaveStatus>('saved');
  const [restoring, setRestoring] = useState(false);
  const [refusal, setRefusal] = useState<{
    kind: Exclude<RestoreRefusal, 'gone'>;
    number: number;
  } | null>(null);
  /** The row a restore just added, tinted until the next press. */
  const [freshNumber, setFreshNumber] = useState<number | null>(null);

  // ── Discussion (Story MOTIR-10866 · MOTIR-10874) ─────────────────────────
  // The panel shares History's right-hand column, and only one of the two is
  // open at a time: opening either closes the other. The control's open count
  // is owned here, seeded by the server's read, so the panel's writes move it.
  const [discussionOpen, setDiscussionOpen] = useState(linkedThread !== null);
  const [openCount, setOpenCount] = useState(openThreadCount);

  // ── Inline threads (Story MOTIR-10867 · MOTIR-10899 · MOTIR-10901) ────────
  // The ONE list of anchored roots the live editor washes, owned here because
  // this view is the nearest owner of both the editor and the panel: seeded from
  // the server's read, kept in step with it, and changed by the panel's reports
  // (an upsert by id; a deleted root, or one with no anchor, leaves the list).
  // The editor answers each root's verdict after a pass; a root answered `null`
  // is gone, and a root with no answer yet is NOT — the editor is lazy, and the
  // History column's version is handed no roots at all.
  const [seededThreads, setSeededThreads] = useState(inlineThreads);
  const [inlineRoots, setInlineRoots] = useState<PageCommentDto[]>(inlineThreads);
  if (seededThreads !== inlineThreads) {
    setSeededThreads(inlineThreads);
    setInlineRoots(inlineThreads);
  }
  const [verdicts, setVerdicts] = useState<PageAnchorVerdicts>({});
  const goneThreadIds = useMemo(
    () =>
      new Set(
        Object.entries(verdicts)
          .filter(([, range]) => range === null)
          .map(([id]) => id),
      ),
    [verdicts],
  );
  const onInlineThreadChange = useCallback((rootId: string, thread: PageCommentDto | null) => {
    setInlineRoots((prev) => {
      const rest = prev.filter((root) => root.id !== rootId);
      if (thread === null || thread.anchor === null) return rest;
      const at = prev.findIndex((root) => root.id === rootId);
      if (at < 0) return [...prev, thread];
      return prev.map((root) => (root.id === rootId ? thread : root));
    });
  }, []);

  // ── Comment on a passage (MOTIR-10900) ────────────────────────────────────
  // The editor's Inline composer posts through here: the thread joins the roots
  // the editor washes at once, the Discussion count moves, and an open panel puts
  // it on top of Open. A refusal is the composer's own line, its words kept.
  const tDiscussion = useTranslations('pages.discussion');
  const tComments = useTranslations('comments');
  const [postedThread, setPostedThread] = useState<PostedPageThread | null>(null);
  const passageRefusal = useCallback(
    (refusal: PageCommentRefusal): string => {
      switch (refusal.code) {
        case 'PAGE_COMMENT_ANCHOR_INVALID':
        case 'BAD_REQUEST':
          return tDiscussion('inline.anchorRefused');
        case 'PAGE_ARCHIVED':
          return tDiscussion('writeFailed.archived');
        case 'PAGE_COMMENT_BODY_EMPTY':
          return tComments('errors.empty');
      }
      if (refusal.status === 403) return tComments('errors.forbidden');
      return tDiscussion('writeFailed.post');
    },
    [tDiscussion, tComments],
  );
  const onPassageSubmit = useCallback(
    async (anchor: PagePassage, bodyMd: string): Promise<string | null> => {
      const res = await createPageComment(page.id, bodyMd, anchor);
      if (!res.ok) return passageRefusal(res);
      const { workItemRefs: refs, ...thread } = res.data;
      const { replies: _replies, ...root } = thread;
      onInlineThreadChange(root.id, root);
      // An open panel counts the thread it is handed; a closed one is not there to.
      if (!discussionOpen) setOpenCount((count) => count + 1);
      setPostedThread({ thread, workItemRefs: refs });
      return null;
    },
    [page.id, passageRefusal, onInlineThreadChange, discussionOpen],
  );
  const passageComment = useMemo<PageEditorHostPassageComment | undefined>(
    () =>
      mayComment && !page.archived ? { mentionCandidates, onSubmit: onPassageSubmit } : undefined,
    [mayComment, page.archived, mentionCandidates, onPassageSubmit],
  );

  /** History closed, with its compare and notices — focus is the caller's. */
  const resetHistory = useCallback(() => {
    setHistoryOpen(false);
    setSelected(null);
    setGoneNumber(null);
    setRefusal(null);
    setFreshNumber(null);
  }, []);

  const closeHistory = useCallback(() => {
    resetHistory();
    historyButtonRef.current?.focus();
  }, [resetHistory]);

  // ── Focus both ways and the thread link (MOTIR-10902) ─────────────────────
  // The thread in focus is ONE value here: the panel rings and focuses it, the
  // editor emphasises its passage, and the address names it. An ARRIVAL is a
  // request for the panel to land on a thread (the address, or a click on a
  // wash); a PASSAGE REQUEST asks for the passage to be brought into view once
  // the editor has answered where it is. Every write to the address is a shallow
  // push, and `writtenThread` is the last one this tab wrote — so reading our own
  // push back is never mistaken for a new link.
  const [focusedThreadId, setFocusedThreadId] = useState<string | null>(linkedThread);
  /** The focused thread holds KEYBOARD focus in the panel (see `onThreadFocus`). */
  const [threadRing, setThreadRing] = useState(false);
  const [arrival, setArrival] = useState<PageThreadArrival | null>(
    linkedThread === null ? null : { threadId: linkedThread, seq: 1 },
  );
  const [passageRequest, setPassageRequest] = useState<PassageRequest | null>(
    linkedThread === null ? null : { threadId: linkedThread, seq: 1, focus: false },
  );
  const [writtenThread, setWrittenThread] = useState<string | null>(linkedThread);
  const [seenLinkedThread, setSeenLinkedThread] = useState<string | null>(linkedThread);
  if (linkedThread !== seenLinkedThread) {
    // The address changed under us — a link followed on this page, or Back.
    setSeenLinkedThread(linkedThread);
    if (linkedThread !== null && linkedThread !== writtenThread) {
      resetHistory();
      setDiscussionOpen(true);
      setArrival({ threadId: linkedThread, seq: (arrival?.seq ?? 0) + 1 });
      setPassageRequest({
        threadId: linkedThread,
        seq: (passageRequest?.seq ?? 0) + 1,
        focus: false,
      });
      setFocusedThreadId(linkedThread);
      setWrittenThread(linkedThread);
    }
  }

  /** Name `threadId` in the address — a new history entry, only when it changes. */
  const writeAddress = useCallback((threadId: string | null) => {
    const url = new URL(window.location.href);
    if ((url.searchParams.get('thread') || null) !== threadId) {
      if (threadId === null) {
        url.searchParams.delete('thread');
        // Closing is not somewhere Back should return to.
        shallowReplace(`${url.pathname}${url.search}${url.hash}`);
      } else {
        url.searchParams.set('thread', threadId);
        shallowPush(`${url.pathname}${url.search}${url.hash}`);
      }
    }
    setWrittenThread(threadId);
  }, []);

  const requestPassage = useCallback((threadId: string, focus: boolean) => {
    setPassageRequest((prev) => ({ threadId, seq: (prev?.seq ?? 0) + 1, focus }));
  }, []);

  const closeDiscussion = useCallback(() => {
    setDiscussionOpen(false);
    setThreadRing(false);
    setArrival(null);
    setFocusedThreadId(null);
    // A closed panel shows no thread, so the address names none.
    writeAddress(null);
    discussionButtonRef.current?.focus();
  }, [writeAddress]);

  /** A click (or Enter) on a wash: the panel opens at that thread. */
  const onInlineThreadClick = useCallback(
    (threadId: string) => {
      resetHistory();
      setDiscussionOpen(true);
      setArrival((prev) => ({ threadId, seq: (prev?.seq ?? 0) + 1 }));
      setFocusedThreadId(threadId);
      writeAddress(threadId);
    },
    [resetHistory, writeAddress],
  );

  /**
   * A thread focused in the panel: its passage comes into view, emphasised. From
   * the keyboard it also draws the Wash focus ring and tooltip (focus stays in
   * the panel), for as long as focus is in that thread.
   */
  const onThreadFocus = useCallback(
    (threadId: string, keyboard: boolean) => {
      setThreadRing(keyboard);
      if (threadId === focusedThreadId) return;
      setFocusedThreadId(threadId);
      requestPassage(threadId, false);
      writeAddress(threadId);
    },
    [focusedThreadId, requestPassage, writeAddress],
  );
  const onThreadBlur = useCallback(() => setThreadRing(false), []);

  /** Below 1280px: the sheet closes and the passage is brought into view, focused. */
  const onShowInPage = useCallback(
    (threadId: string) => {
      setDiscussionOpen(false);
      setThreadRing(false);
      setArrival(null);
      writeAddress(null);
      setFocusedThreadId(threadId);
      requestPassage(threadId, true);
    },
    [requestPassage, writeAddress],
  );

  // Bring a requested passage into view once the editor has answered where it
  // is. A thread with no wash — resolved, gone, page-level, or not handed to the
  // editor at all — is focused in the panel and scrolls nothing.
  const bodyRef = useRef<HTMLDivElement>(null);
  const handledRequest = useRef(0);
  useEffect(() => {
    const request = passageRequest;
    if (!request || handledRequest.current === request.seq) return;
    const root = inlineRoots.find((item) => item.id === request.threadId);
    const verdict = verdicts[request.threadId];
    if (!root || root.resolvedAt !== null || verdict === null) {
      handledRequest.current = request.seq;
      return;
    }
    // The editor has not answered for it yet (it loads lazily): wait for it.
    if (verdict === undefined) return;
    const frame = requestAnimationFrame(() => {
      handledRequest.current = request.seq;
      const washes = Array.from(
        bodyRef.current?.querySelectorAll<HTMLElement>('[data-wash-ids]') ?? [],
      ).filter((element) => element.dataset['washIds']?.split(' ').includes(request.threadId));
      const wash =
        washes.find((element) => element.dataset['washState'] === 'emphasis') ?? washes[0];
      if (wash) revealPassage(wash, request.focus);
    });
    return () => cancelAnimationFrame(frame);
  }, [passageRequest, inlineRoots, verdicts]);

  const toggleHistory = () => {
    if (historyOpen) {
      closeHistory();
      return;
    }
    if (discussionOpen) {
      setArrival(null);
      setFocusedThreadId(null);
      writeAddress(null);
    }
    setDiscussionOpen(false);
    setHistoryOpen(true);
  };

  const toggleDiscussion = () => {
    if (discussionOpen) {
      closeDiscussion();
      return;
    }
    resetHistory();
    setDiscussionOpen(true);
  };

  const select = useCallback((number: number | null) => {
    setGoneNumber(null);
    setRefusal(null);
    setFreshNumber(null);
    setSelected(number);
  }, []);

  // A version pruned between listing and opening: say so, and re-read the list.
  const onGone = useCallback((number: number) => {
    setSelected(null);
    setGoneNumber(number);
    setListKey((k) => k + 1);
  }, []);

  const onRestored = useCallback(
    (result: RestorePageVersionResultDto, from: number) => {
      setBodyState(result.bodyState);
      setGeneration((g) => g + 1);
      setSaveStatus('saved');
      setSelected(null);
      setRefusal(null);
      setFreshNumber(result.version.number);
      setListKey((k) => k + 1);
      toast({
        variant: 'success',
        title: t('history.restored', { from, number: result.version.number }),
      });
    },
    [t, toast],
  );

  const onRefused = useCallback(
    (kind: RestoreRefusal, number: number) => {
      if (kind === 'gone') onGone(number);
      else setRefusal({ kind, number });
    },
    [onGone],
  );

  // Esc closes the innermost layer first: compare, then the panel. A dialog
  // (the restore confirm) handles its own Esc, so a key pressed inside one is
  // left to it.
  useEffect(() => {
    if (!historyOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="dialog"], [role="alertdialog"]')) return;
      if (selected !== null) setSelected(null);
      else closeHistory();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [historyOpen, selected, closeHistory]);

  const comparing = historyOpen && selected !== null;
  const archived = page.archived ?? null;
  const shownTitle = page.title || t('untitled');
  // What the title field last saved: a rename re-reads nothing, and the ⋯ names the
  // page in a permanent delete, so it must not name it by the title it had.
  const menuTitle = (savedTitle ?? page.title) || t('untitled');
  // An archived page's versions can be read, not restored (MOTIR-7418 refuses a
  // version restore with PAGE_ARCHIVED, so the button is not drawn — `canEdit` is
  // false). A reader who could restore the page is told why, and what to do.
  const archivedHistoryNote =
    archived && (archived.canRestore || archived.canDelete) ? (
      <p
        id={RESTORE_NOTE_ID}
        className="flex items-start gap-1.5 px-(--spacing-card-padding) pt-3 text-[12.5px] text-(--el-text-secondary)"
      >
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
        {t('archive.history.readOnly')}
      </p>
    ) : null;

  return (
    <div
      ref={rootRef}
      data-side-panel-open={historyOpen || discussionOpen || undefined}
      className="flex gap-6"
    >
      <div className="flex min-w-0 flex-1 flex-col">
        {archived ? (
          <div className="mt-3">
            <PageArchivedBanner
              page={{ id: page.id, title: shownTitle, ...archived }}
              subPageCount={archived.subPageCount}
              parentTitle={page.parentTitle}
            />
          </div>
        ) : null}
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            {page.canEdit ? (
              <EditableTitle
                pageId={page.id}
                initialTitle={page.title}
                maxLength={titleMaxLength}
                onSaved={setSavedTitle}
                onEnter={() =>
                  rootRef.current
                    ?.querySelector<HTMLElement>('.motir-page-editor [contenteditable]')
                    ?.focus()
                }
              />
            ) : (
              <h1 className={`mt-3 ${TITLE_CLASS}`}>{page.title || t('untitled')}</h1>
            )}
          </div>
          <Button
            ref={discussionButtonRef}
            variant="secondary"
            size="sm"
            leftIcon={<MessageSquare className="h-4 w-4" />}
            aria-expanded={discussionOpen}
            aria-controls="page-discussion"
            aria-label={
              openCount > 0
                ? `${t('discussion.open')}, ${t('discussion.openCount', { count: openCount })}`
                : undefined
            }
            onClick={toggleDiscussion}
            className={cn(
              'mt-3 shrink-0',
              discussionOpen && 'border-(--el-border-strong) bg-(--el-surface)',
            )}
          >
            {t('discussion.open')}
            {openCount > 0 ? (
              <span
                aria-hidden
                data-testid="page-discussion-count"
                className="ml-0.5 inline-flex min-w-5 items-center justify-center rounded-(--radius-badge) bg-(--el-muted) px-(--spacing-chip-x-4) text-[11.5px] font-semibold text-(--el-text-secondary) tabular-nums"
              >
                {openCount}
              </span>
            ) : null}
          </Button>
          <Button
            ref={historyButtonRef}
            variant="secondary"
            size="sm"
            leftIcon={<History className="h-4 w-4" />}
            aria-expanded={historyOpen}
            aria-controls="page-history"
            onClick={toggleHistory}
            className={cn(
              'mt-3 shrink-0',
              historyOpen && 'border-(--el-border-strong) bg-(--el-surface)',
            )}
          >
            {t('history.open')}
          </Button>
          {page.canEdit ? (
            <div className="mt-3 shrink-0">
              <PageActionsMenu
                page={{ id: page.id, title: menuTitle }}
                parentTitle={page.parentTitle}
                canDelete={page.canDelete}
                currentParent={page.currentParent}
                placePath={page.placePath}
              />
            </div>
          ) : null}
        </div>
        {/* The Linked work items strip (MOTIR-9200): a LIVE page's hand links, above the
            editor and — in compare mode — above both columns, never inside either. An
            archived page mounts none and reads nothing. */}
        {archived ? null : (
          <LinkedWorkItemsStrip
            pageId={page.id}
            projectId={page.projectId}
            canLink={page.canLinkWorkItems ?? false}
          />
        )}
        {/* ⚠️ The live editor stays MOUNTED while a version is compared: it sits
            in the same slot of the same element either way, so compare never
            unmounts it — unsaved edits, the caret and the save indicator survive.
            The version column is the only thing compare adds. */}
        <div
          role={comparing ? 'region' : undefined}
          aria-label={comparing ? t('history.compare.label', { number: selected }) : undefined}
          className={cn('mt-3', comparing && 'grid gap-4 lg:grid-cols-2')}
        >
          <div ref={bodyRef} className={cn('min-w-0', comparing && 'flex flex-col gap-2')}>
            {comparing ? (
              <span className="text-[13.5px] font-semibold text-(--el-text)">
                {t('history.compare.current')}
              </span>
            ) : null}
            <PageEditorHost
              key={generation}
              focusedInlineThreadId={focusedThreadId}
              focusedInlineThreadRing={threadRing}
              onInlineThreadClick={onInlineThreadClick}
              pageId={page.id}
              bodyState={bodyState}
              canEdit={page.canEdit}
              onSaveStatusChange={setSaveStatus}
              projectId={page.projectId}
              workItemRefs={page.workItemRefs}
              inlineThreads={inlineRoots}
              onInlineAnchorsResolved={setVerdicts}
              passageComment={passageComment}
            />
          </div>
          {comparing ? (
            <PageVersionView
              key={selected}
              pageId={page.id}
              number={selected}
              projectId={page.projectId}
              viewerId={viewerId}
              onClose={() => select(null)}
              onGone={onGone}
              restoreSlot={
                page.canEdit
                  ? (version) =>
                      version.isCurrent ? null : (
                        <PageVersionRestore
                          pageId={page.id}
                          version={version}
                          held={saveStatus !== 'saved'}
                          refused={
                            refusal?.kind === 'tooLarge' && refusal.number === version.number
                          }
                          describedBy={RESTORE_NOTE_ID}
                          onBusyChange={setRestoring}
                          onRestored={onRestored}
                          onRefused={onRefused}
                        />
                      )
                  : undefined
              }
              notice={
                refusal !== null ? (
                  <div id={RESTORE_NOTE_ID} className="px-(--spacing-card-padding) pt-3">
                    <HistoryNotice>
                      {refusal.kind === 'tooLarge'
                        ? t('history.refusal.tooLarge', { number: refusal.number })
                        : t('history.refusal.failed', { number: refusal.number })}
                    </HistoryNotice>
                  </div>
                ) : archivedHistoryNote ? (
                  archivedHistoryNote
                ) : page.canEdit && saveStatus !== 'saved' ? (
                  <p
                    id={RESTORE_NOTE_ID}
                    className="flex items-start gap-1.5 px-(--spacing-card-padding) pt-3 text-[12.5px] text-(--el-text-secondary)"
                  >
                    <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
                    {t('history.unsavedHold')}
                  </p>
                ) : null
              }
            />
          ) : null}
        </div>
      </div>
      {historyOpen ? (
        <PageHistoryPanel
          pageId={page.id}
          viewerId={viewerId}
          selected={selected}
          onSelect={select}
          onClose={closeHistory}
          refreshKey={listKey}
          busy={restoring}
          freshNumber={freshNumber}
          notice={
            goneNumber !== null ? (
              <HistoryNotice>{t('history.refusal.gone', { number: goneNumber })}</HistoryNotice>
            ) : null
          }
        />
      ) : null}
      {discussionOpen ? (
        <PageDiscussionPanel
          pageId={page.id}
          archived={archived !== null}
          currentUserId={viewerId}
          currentUserName={viewerName}
          mentionCandidates={archived ? EMPTY_ROSTER : mentionCandidates}
          onClose={closeDiscussion}
          onOpenCountChange={setOpenCount}
          goneThreadIds={goneThreadIds}
          onInlineThreadChange={onInlineThreadChange}
          postedThread={postedThread}
          arrival={arrival}
          onThreadFocus={onThreadFocus}
          onThreadBlur={onThreadBlur}
          onShowInPage={onShowInPage}
        />
      ) : null}
      {/* A chip's click opens the item's quick-view peek (`?peek=<key>`), as it
          does on a description (MOTIR-7574) — the same controller /items, the
          board and the approvals room mount. */}
      <IssueQuickViewController />
    </div>
  );
}

/**
 * A title is one logical line, however many it wraps onto: a run of whitespace that
 * holds a line break — a paste, a drop, a title written through the API — is one space.
 */
function asOneLine(text: string): string {
  return text.replace(/\s+/g, (run) => (/[\r\n]/.test(run) ? ' ' : run));
}

/**
 * Insert a text that holds line breaks as one line, and say whether it was done. It is
 * typed in by the browser's own edit, so undo takes it back; a value written from script
 * is unknown to the undo history and corrupts it. `execCommand` is the one API for that.
 */
function insertAsOneLine(text: string): boolean {
  return /[\r\n]/.test(text) && document.execCommand('insertText', false, asOneLine(text));
}

// A `<textarea>`, because a single-line `<input>` cannot wrap and clipped a long title
// (MOTIR-13940). It fills a grid cell whose height is the title's own: the wrapper's
// invisible `::after` holds the same text in the same type, so the browser lays the
// field out as it lays out the read-only `<h1>` — in the server's HTML, when the column
// narrows and when the web font arrives — with nothing to measure.
function EditableTitle({
  pageId,
  initialTitle,
  maxLength,
  onSaved,
  onEnter,
}: {
  pageId: string;
  initialTitle: string;
  maxLength: number;
  /** The title the server now holds. */
  onSaved: (title: string) => void;
  onEnter: () => void;
}) {
  const t = useTranslations('pages');
  const [title, setTitle] = useState(() => asOneLine(initialTitle));
  const [error, setError] = useState<RenameError>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  /** The title last sent (or loaded), so nothing is sent twice; null after a failure. */
  const sentRef = useRef<string | null>(title);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Stamps each rename so an older response never overwrites a newer one's verdict. */
  const seqRef = useRef(0);

  // A fresh page asks for its title first (state 6): focus lands in the field.
  useEffect(() => {
    if (initialTitle === '') inputRef.current?.focus();
    // Mount only: a later empty title is the writer's, not an arrival.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    },
    [],
  );

  const send = useCallback(
    async (next: string) => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (next === sentRef.current) return;
      sentRef.current = next;
      const seq = ++seqRef.current;
      try {
        const res = await fetch(`/api/pages/${encodeURIComponent(pageId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: next }),
        });
        if (seq !== seqRef.current) return;
        if (res.ok) {
          setError(null);
          onSaved(next);
          document.title = next || t('untitled');
          return;
        }
        // Not saved: let the next edit or blur try again.
        sentRef.current = null;
        if (res.status === 422) {
          const body = (await res.json().catch(() => ({}))) as { limit?: unknown };
          setError({
            kind: 'tooLong',
            limit: typeof body.limit === 'number' ? body.limit : maxLength,
          });
        } else {
          setError({ kind: 'failed' });
        }
      } catch {
        if (seq !== seqRef.current) return;
        sentRef.current = null;
        setError({ kind: 'failed' });
      }
    },
    [pageId, maxLength, onSaved, t],
  );

  const onChange = ({ target }: ChangeEvent<HTMLTextAreaElement>) => {
    const next = asOneLine(target.value);
    if (next !== target.value) {
      // Only what `onPaste` and `onDrop` could not insert themselves. Written here, not
      // left to React, which would drop the caret at the end.
      const caret = asOneLine(target.value.slice(0, target.selectionStart)).length;
      target.value = next;
      target.setSelectionRange(caret, caret);
    }
    setTitle(next);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void send(next), TITLE_RENAME_QUIET_MS);
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (insertAsOneLine(event.clipboardData.getData('text/plain'))) event.preventDefault();
  };

  const onDrop = (event: DragEvent<HTMLTextAreaElement>) => {
    const field = event.currentTarget;
    const text = event.dataTransfer.getData('text/plain');
    if (!/[\r\n]/.test(text)) return;
    // Where the text was let go; a browser that cannot say drops it itself.
    const at = document.caretPositionFromPoint?.(event.clientX, event.clientY);
    if (at?.offsetNode !== field) return;
    field.focus();
    field.setSelectionRange(at.offset, at.offset);
    if (insertAsOneLine(text)) event.preventDefault();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    onEnter();
  };

  const errorId = `page-title-error-${pageId}`;
  return (
    <div className="mt-3">
      <div
        data-title={title}
        className={cn(
          TITLE_CLASS,
          "grid grid-cols-1 after:invisible after:col-start-1 after:row-start-1 after:wrap-break-word after:whitespace-pre-wrap after:content-[attr(data-title)_'_']",
        )}
      >
        <textarea
          ref={inputRef}
          rows={1}
          value={title}
          maxLength={maxLength}
          placeholder={t('untitled')}
          aria-label={t('page.titleLabel')}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={onChange}
          onPaste={onPaste}
          onDrop={onDrop}
          onBlur={() => void send(title)}
          onKeyDown={onKeyDown}
          className={cn(
            TITLE_CLASS,
            'col-start-1 row-start-1 h-full resize-none overflow-hidden border-0 bg-transparent outline-none placeholder:text-(--el-text-muted)',
          )}
        />
      </div>
      {error ? (
        <p id={errorId} role="alert" className="mt-1 text-sm text-(--el-danger-on-surface)">
          {error.kind === 'tooLong'
            ? t('page.titleTooLong', { limit: error.limit })
            : t('page.renameFailed')}
        </p>
      ) : null}
    </div>
  );
}
