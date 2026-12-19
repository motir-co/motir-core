'use client';

import { useId } from 'react';
import { useFormatter, useTranslations } from 'next-intl';
import { Check, CircleQuestionMark, Hourglass } from 'lucide-react';
import { cn } from '@/lib/utils/cn';
import { useRelativeTime } from '@/lib/hooks/useRelativeTime';
import {
  distinctApprovers,
  type CardGithubReviewDTO,
  type GithubReviewMemberDTO,
} from '@/lib/dto/reviewState';

// THE PEOPLE SECTION OF THE REVIEWED BADGE'S HOVER CARD (MOTIR-13014; `design/github/design-notes.md`
// § 36.2, `approve-and-merge--github-reviewers.mock.html` panels 2–7). It names the GitHub
// reviewers whose approval counts, ONE GROUP PER PULL REQUEST, each with the number GitHub
// requires and how many are still missing — the one place the required number is read on a glance
// surface (the badge itself says only that people reviewed).
//
// ⚠️ EVIDENCE, NEVER A DECISION: it draws what the review state already answered. *None
// required* and *could not be read* are told apart by `requiredState`, and neither ever draws a
// count. More approvals than required read *3 approvals · 2 required*, never *3 of 2*.
//
// A labelled, focusable region capped at 12.5rem, scrolling inside itself, so six reviewers or
// three pull requests stay readable by keyboard and the card keeps its place.

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** The status line of one pull request, with its glyph (a check, an hourglass or a question mark). */
function MemberStatus({ member }: { member: GithubReviewMemberDTO }) {
  const t = useTranslations('approvalGate.reviewPath.badge.card');
  const given = member.approvals.length;
  if (member.requiredState === 'none') {
    return (
      <>
        <Check className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
        <span>{t('requiredNone')}</span>
      </>
    );
  }
  if (member.requiredState === 'unreadable' || member.requiredState === 'unknown') {
    return (
      <>
        <CircleQuestionMark className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
        <span>{t('requiredUnknown')}</span>
      </>
    );
  }
  return member.enough ? (
    <>
      <Check className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
      <span>{t('requiredMet', { given, required: member.required })}</span>
    </>
  ) : (
    <>
      <Hourglass className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
      <span>
        {t('requiredPending', {
          given,
          required: member.required,
          missing: member.required - given,
        })}
      </span>
    </>
  );
}

function MemberGroup({ member }: { member: GithubReviewMemberDTO }) {
  const t = useTranslations('approvalGate.reviewPath.badge.card');
  const format = useFormatter();
  const relativeTime = useRelativeTime();
  const pr = `${member.repo}#${member.number}`;
  return (
    <li className="m-0 flex list-none flex-col gap-0.5" data-people-pr={pr}>
      <span className="font-mono text-(--el-text-identifier)">{`${pr} @ ${shortSha(member.headSha)}`}</span>
      <span
        className={cn(
          'flex items-start gap-1.5 text-(--el-text-secondary)',
          member.enough && 'text-(--el-text)',
        )}
      >
        <MemberStatus member={member} />
      </span>
      {member.approvals.length > 0 ? (
        <ul aria-label={t('list', { pr })} className="m-0 flex list-none flex-col gap-0.5 p-0 pl-4">
          {member.approvals.map((a) => (
            <li key={a.login} className="text-(--el-text-secondary)">
              <time
                dateTime={a.at}
                title={format.dateTime(new Date(a.at), { dateStyle: 'medium', timeStyle: 'short' })}
              >
                {t('approver', { login: a.login, when: relativeTime(new Date(a.at)) })}
              </time>
            </li>
          ))}
        </ul>
      ) : (
        <span className="pl-4 text-(--el-text-secondary)">{t('noApprovals')}</span>
      )}
    </li>
  );
}

export function ReviewedPeople({
  github,
  separated,
}: {
  github: CardGithubReviewDTO;
  /** An agent block sits above, so a 1px rule divides the two (§ 36.2). */
  separated: boolean;
}) {
  const t = useTranslations('approvalGate.reviewPath');
  const headingId = useId();
  const people = distinctApprovers(github).length;
  const short = github.members.filter((m) => !m.enough).length;
  return (
    <section
      role="region"
      aria-labelledby={headingId}
      tabIndex={0}
      data-reviewed-people=""
      className={cn(
        'mt-1 flex max-h-[12.5rem] flex-col gap-1 overflow-y-auto focus-visible:ring-2 focus-visible:ring-(--focus-ring-color) focus-visible:outline-none',
        separated && 'border-t border-(--el-border) pt-1.5',
      )}
    >
      <p id={headingId} className="m-0 font-medium text-(--el-text)">
        {github.byPeople ? t('badge.card.peopleHeading', { count: people }) : t('line.peopleLabel')}
      </p>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {github.members.map((m) => (
          <MemberGroup key={`${m.repo}#${m.number}`} member={m} />
        ))}
      </ul>
      {short > 1 ? (
        <p className="m-0 text-(--el-text-secondary)">
          {t('badge.card.stillNeeds', { count: short })}
        </p>
      ) : null}
      <p className="m-0 text-(--el-text-secondary)">{t('badge.card.source')}</p>
    </section>
  );
}
