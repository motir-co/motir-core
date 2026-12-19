'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { useTranslations } from 'next-intl';
import { CircleDashed, SkipForward, Undo2, User } from 'lucide-react';
import { ReviewCommand } from '@/components/approvals/ReviewCommand';
import { ReviewedGlyph } from '@/components/approvals/ReviewedBadge';
import { useInPlaceFindings } from '@/components/approvals/ReviewFindingsInPlace';
import { cn } from '@/lib/utils/cn';
import { findingsHrefOf } from '@/lib/agentReview/verdictActivity';
import { useReaderRoutes } from '@/lib/visitor/useReaderRoutes';
import type {
  GithubReviewDTO,
  GithubReviewMemberDTO,
  ReviewLineDTO,
  ReviewRecordRefDTO,
} from '@/lib/dto/reviewState';
import { useRelativeTime } from '@/lib/hooks/useRelativeTime';

// THE REVIEW LINE (Story MOTIR-10327 · MOTIR-10342; `design/github/design-notes.md` § 32.4,
// `approvals-row--review-path.mock.html` A1, `approve-and-merge--review-path.mock.html`
// G1–G3, G7). ONE presentational line, fed by the review state read model, drawn on every
// approve-and-merge row on To approve and in the gate frame — so the two cannot disagree.
//
// Four values, and the GitHub segment BESIDE any of them after a divider (MOTIR-13014; § 36.3):
//   Reviewed by agent · who · when — Findings and checklist
//   Review skipped by {name} — “reason”
//   Review dismissed by {name} — “reason”
//   Not reviewed by an agent — [Last reviewed at an earlier commit] the command chip
//
// ⚠️ THE AGENT PART IS NOT DRAWN WHEN PEOPLE REVIEWED AND NO AGENT DID (§ 36.3): the GitHub
// segment is then the line's only part, so it never says *Not reviewed by an agent* of an item
// people reviewed. The segment names the reviewers whose approval counts and the number GitHub
// requires — *none required* and *could not be read* are told apart, and neither draws a count.
//
// ⚠️ EVIDENCE, NEVER A DECISION: its one verb is Copy. It computes nothing — a missing
// field draws nothing rather than a guess. Glyphs are decorative; the words carry the value.
// Secondary ink throughout (a row's hover fill is `--el-surface`, where muted fails AA).

const LINK =
  'relative z-10 text-(--el-link) underline-offset-2 hover:underline focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none';
const GLYPH = 'h-3.5 w-3.5 shrink-0 text-(--el-icon-muted)';

/** How many reviewers' names the segment lists before *and N more* — wide row, then the frame. */
const NAMES_ON_ROW = 3;
const NAMES_IN_FRAME = 4;

/** The distinct approvers of a set of pull requests, in the order they approved (newest first). */
function approversOf(members: readonly GithubReviewMemberDTO[]): string[] {
  return [
    ...new Set(
      members
        .flatMap((m) => m.approvals)
        .sort((a, b) => b.at.localeCompare(a.at))
        .map((a) => a.login),
    ),
  ];
}

/** The segment's one sentence — which of § 36.3's cases the facts are. */
function GithubSentence({
  github,
  size,
  b,
}: {
  github: GithubReviewDTO;
  size: 'row' | 'frame';
  b: (chunks: ReactNode) => ReactNode;
}) {
  const t = useTranslations('approvalGate.reviewPath.line');
  const members = github.members;
  const names = approversOf(members);
  const cap = size === 'frame' ? NAMES_IN_FRAME : NAMES_ON_ROW;
  const shown = names.slice(0, cap).map((login) => `@${login}`);
  const logins =
    names.length > cap
      ? t('namesMore', { logins: shown.join(', '), count: names.length - cap })
      : shown.join(', ');

  if (members.length === 1) {
    const m = members[0]!;
    const given = m.approvals.length;
    if (m.requiredState === 'none') {
      return (
        <>{given === 0 ? t.rich('githubNone', { b }) : t.rich('githubNoneGiven', { b, logins })}</>
      );
    }
    if (m.requiredState === 'unreadable' || m.requiredState === 'unknown') {
      return (
        <>
          {given === 0
            ? t.rich('githubUnknown', { b })
            : t.rich('githubUnknownGiven', { b, logins })}
        </>
      );
    }
    if (m.enough) {
      return (
        <>
          {given > m.required
            ? t.rich('githubMetMore', { b, logins, given, required: m.required })
            : t.rich('githubMet', { b, logins, given, required: m.required })}
        </>
      );
    }
    return (
      <>
        {t.rich('githubProgress', { b, given, required: m.required })}
        {given > 0 ? ` ${t('githubProgressWho', { logins })}` : ''}
      </>
    );
  }

  // Several pull requests, one sentence: how many are met, the first that is short, the rest.
  const short = members.filter((m) => !m.enough);
  const first = short[0];
  return (
    <>
      {t.rich('githubPrs', { b, approved: members.length - short.length, total: members.length })}
      {first
        ? ` ${t('githubPrsNeeds', {
            pr: `${first.repo}#${first.number}`,
            missing: first.required - first.approvals.length,
          })}`
        : ''}
      {short.length > 1 ? ` ${t('githubPrsOthers', { count: short.length - 1 })}` : ''}
      {logins ? ` ${t('githubPrsWho', { logins })}` : ''}
    </>
  );
}

export function ReviewLine({
  line,
  identifier,
  recordRef,
  title = null,
  size = 'row',
  className,
}: {
  line: ReviewLineDTO;
  identifier: string;
  /** The card's title — the in-place view's subtitle while its read loads. */
  title?: string | null;
  /** The answering pass — what *Findings and checklist* opens. */
  recordRef: ReviewRecordRefDTO | null;
  /** `row` on a To approve row (`text-xs`), `frame` in the gate frame (its META size). */
  size?: 'row' | 'frame';
  className?: string;
}) {
  const t = useTranslations('approvalGate.reviewPath.line');
  const tGate = useTranslations('approvalGate');
  const relativeTime = useRelativeTime();
  const routes = useReaderRoutes();
  const itemHref = routes.item(identifier);
  const b = (chunks: ReactNode) => <b className="font-semibold text-(--el-text)">{chunks}</b>;
  const nameOf = (person: { name: string | null } | null) => person?.name ?? tGate('theAssignee');
  // ON THE WORKBENCH the two findings links open the review IN PLACE (MOTIR-10460; § 42.3):
  // a plain primary click opens the view, any other click keeps the card link.
  const inPlace = useInPlaceFindings();
  const findingsLink = (href: string, ref: ReviewRecordRefDTO, earlier: boolean, label: string) => (
    <Link
      href={href}
      className={LINK}
      aria-haspopup={inPlace ? 'dialog' : undefined}
      onClick={inPlace ? (e) => inPlace(e, { identifier, title, ref, earlier }) : undefined}
    >
      {label}
    </Link>
  );

  let glyph: ReactNode;
  let body: ReactNode;
  switch (line.value) {
    case 'reviewed_by_agent': {
      const reviewer = line.reviewer;
      const who = !reviewer
        ? t('whoHosted')
        : reviewer.kind === 'hosted'
          ? t('whoHosted')
          : t('whoOwn', { name: nameOf(reviewer.person), harness: reviewer.harness });
      const when = line.at ? relativeTime(new Date(line.at)) : '';
      const findings = findingsHrefOf(itemHref, recordRef);
      glyph = <ReviewedGlyph className="text-(--el-icon-muted)" />;
      body = (
        <>
          <span>{t.rich('reviewed', { b, who, when })}</span>
          {findings && recordRef ? findingsLink(findings, recordRef, false, t('findings')) : null}
        </>
      );
      break;
    }
    case 'review_skipped':
      glyph = <SkipForward className={GLYPH} aria-hidden />;
      body = (
        <span>{t.rich('skipped', { b, name: nameOf(line.actor), reason: line.reason ?? '' })}</span>
      );
      break;
    case 'review_dismissed':
      glyph = <Undo2 className={GLYPH} aria-hidden />;
      body = (
        <span>
          {t.rich('dismissed', { b, name: nameOf(line.actor), reason: line.reason ?? '' })}
        </span>
      );
      break;
    case 'not_reviewed': {
      const earlier = line.lastReviewedVersion
        ? findingsHrefOf(itemHref, line.lastReviewedRef)
        : null;
      glyph = <CircleDashed className={GLYPH} aria-hidden />;
      body = (
        <>
          <span>{t.rich('notReviewed', { b })}</span>
          {earlier && line.lastReviewedRef
            ? findingsLink(earlier, line.lastReviewedRef, true, t('earlier'))
            : null}
          {line.command ? (
            <span className="relative z-10">
              <ReviewCommand command={line.command} identifier={identifier} />
            </span>
          ) : null}
        </>
      );
      break;
    }
  }

  const github = line.github;
  // PEOPLE ALONE (§ 36.3): the GitHub segment is the whole line.
  const peopleOnly = line.value === 'not_reviewed' && line.reviewedByPeople;
  const showSegment = github !== null && github.members.length > 0;

  return (
    <div
      role="group"
      aria-label={t('label')}
      data-review-line={peopleOnly ? 'reviewed_by_people' : line.value}
      className={cn(
        'flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-(--el-text-secondary)',
        size === 'row' ? 'text-xs' : 'text-[12.5px]',
        className,
      )}
    >
      {peopleOnly ? null : (
        <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {glyph}
          {body}
        </span>
      )}
      {showSegment ? (
        <span
          data-review-github=""
          className={cn(
            'inline-flex flex-wrap items-center gap-x-2 gap-y-1',
            !peopleOnly && 'border-l border-(--el-border) pl-2',
          )}
        >
          {line.reviewedByPeople ? (
            <ReviewedGlyph form="people" className="text-(--el-icon-muted)" />
          ) : (
            <User className={GLYPH} aria-hidden />
          )}
          <span>
            <GithubSentence github={github} size={size} b={b} />
          </span>
        </span>
      ) : null}
    </div>
  );
}
