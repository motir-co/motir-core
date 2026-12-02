import type { ReactNode } from 'react';
import Link from 'next/link';
import { getLocale, getTranslations } from 'next-intl/server';
import { FolderGit2, TriangleAlert } from 'lucide-react';
import { Pill } from '@/components/ui/Pill';
import { EmptyState } from '@/components/ui/EmptyState';
import { GithubMark } from '@/components/icons/GithubMark';
import { GitlabMark } from '@/components/icons/GitlabMark';
import type {
  CodeContextRepoDTO,
  CodeSearchIndexDTO,
  CodeSearchIndexesDTO,
  CodeSearchIndexFailureDTO,
} from '@/lib/dto/codeContext';
import { formatGraphSize } from '@/lib/codeGraph/formatGraphSize';

// THE REPOSITORIES SECTION (Story MOTIR-1754 · MOTIR-1768).
//
// The project's configured repository set, one read-only row each, carrying the
// answer to the one question people come here with: *can Motir read this, and is
// what it read current?*
//
// ⚠️ IT READS THE PROJECT'S SET, NEVER THE WORKSPACE'S GRANT LIST
// (design/code-context §1). The rows come from `resolveCodeContextState`, which
// resolves `project_repository`. A repository absent from a project is absent
// because nobody configured it there — NOT because it is hidden, and there is no
// privacy boundary between projects of one org. The copy never implies one.
//
// ⚠️ AND THE SECTION HAS NO ACTION OF ITS OWN (design/code-context §3, as
// amended by MOTIR-4866). Configuring which repositories a project works on is
// an ORG-ADMIN act and lives at Settings → Project → Repositories; connecting
// YOUR OWN account is a per-member act — `GithubIdentity` is `userId @unique` —
// and lives at Settings → Account → Git. Both ship today. This section links to
// the first and draws neither, which is what keeps the collapse a change of door
// rather than a loss of capability (§3.1).

/** The verdict chip — the SAME four tones the org inventory draws (§4.2). */
function VerdictPill({
  indexState,
  labels,
}: {
  indexState: CodeContextRepoDTO['indexState'];
  labels: { indexed: string; stale: string; indexing: string; never: string };
}) {
  // ⚠️ FOUR STATES, DERIVED IN ONE PLACE. `lib/codeGraph/indexState.ts` is the
  // only thing that decides which of these a repository is in; this renders the
  // answer and computes nothing. `indexed` reads `Indexed`, never `Current`
  // (§4.1, MOTIR-4817) — the state claims a graph EXISTS and that nothing has
  // said it is behind, which is weaker than claiming it matches your code.
  if (indexState === 'indexing') return <Pill severity="info">{labels.indexing}</Pill>;
  if (indexState === 'stale') return <Pill severity="warning">{labels.stale}</Pill>;
  if (indexState === 'indexed') return <Pill severity="success">{labels.indexed}</Pill>;
  return <Pill tone="neutral">{labels.never}</Pill>;
}

/**
 * The drift, in COMMITS — never as an age (§9).
 *
 * ⚠️ AGE AND DRIFT DISAGREE ABOUT THE ANSWER, which is why this is not a
 * softer version of "indexed 3 days ago" but a different verdict. A graph built
 * three weeks ago on a repository nobody has pushed to is CURRENT; one built two
 * hours ago on a repository that took 300 commits since is badly stale. An
 * age-led reading gets both backwards.
 *
 * ⚠️ `null` IS A FIRST-CLASS ANSWER AND IS NOT ZERO (panel D3, MOTIR-4644). The
 * pair was never counted, has since moved, or has no common ancestor — all of
 * which mean *behind by an unknown number of commits*, and none of which mean
 * *matching*. It renders as its own sentence rather than being omitted, because
 * an omitted drift reads as no drift.
 */
function driftLine(
  indexState: CodeContextRepoDTO['indexState'],
  commitsBehind: number | null,
  t: (k: string, v?: Record<string, string | number | Date>) => string,
): string | null {
  // Only a `stale` repository is behind anything. `never` has no graph to be
  // behind with, and `indexing` is the one state that is actually moving (§10.1).
  if (indexState !== 'stale') return null;
  if (commitsBehind === null) return t('drift.unknown');
  return t('drift.commits', { count: commitsBehind });
}

/**
 * ⚠️ THE REFRESH IS DEAD, AND THE ROW SAYS SO (Story MOTIR-1754 · MOTIR-2105).
 *
 * `design/code-context` §10.1 settles the copy, and it is a rule about what may
 * NOT be said: *panel D promises nothing*. No "catching up", no "shortly", no
 * "check back", no "this will resolve" — because a refresh can be paused,
 * failing, or impossible for the provider, and **a stale repository may sit
 * stale for ever**. It states the drift, states the consequence, and says
 * **"This index is not updating."**
 *
 * ⚠️ WITHOUT THIS LINE THE WHOLE STATE IS INDISTINGUISHABLE FROM A QUEUE. A
 * graph whose refresh dead-lettered rendered exactly like one with a refresh
 * pending: `Stale`, N commits behind, still answering every tool call. The only
 * surface that knew was the job-runs tab, where 35 dead-letters over 48 hours
 * read as background and nobody acted for three days.
 *
 * It renders for the reasons that will not resolve themselves and for no
 * others — `refreshIsStuck` is the one place that judgement is made.
 */
function notUpdatingLine(repo: CodeContextRepoDTO, t: (k: string) => string): string | null {
  // ⚠️ A SIZE REFUSAL REPLACES THIS LINE (MOTIR-7132, design/code-context §17.3).
  // A refused run fails, so `refreshFailing` is true on every refused row too,
  // and a row carries ONE warning — the specific one.
  if (repo.graphTooLarge !== null) return null;
  // Only a graph that EXISTS can fail to update. `never` has its own chip and
  // its own answer — the first index is the connect path's, not a refresh.
  if (repo.indexState === 'never' || repo.indexState === 'indexing') return null;
  if (!repo.refreshFailing) return null;
  return t('notUpdating');
}

/**
 * ⚠️ THE LAST INDEX WAS REFUSED FOR SIZE, AND THE ROW SAYS WHY (Story MOTIR-7092 ·
 * MOTIR-7132; design/code-context §17, `code-context--graph-too-large.mock.html`).
 *
 * A full-width block, the row's LAST child: the title in the warning ink with the
 * shipped `TriangleAlert` (the same register as the `notUpdating` line it
 * replaces — the graph Motir plans against still exists, so not red), then the
 * last-graph sentence and the remedy in the secondary ink.
 *
 * Rendered in EVERY pill state, `indexing` included: the run may be refused
 * again, and the title is past tense, so it stays true until a run indexes and
 * the settle clears it (§17.6). In `never` there is no last graph, so that
 * sentence is left out (§17.4). Like §10.1's line, it promises nothing about when.
 */
function RefusedForSizeBlock({
  repo,
  refusal,
  locale,
  t,
}: {
  repo: CodeContextRepoDTO;
  refusal: NonNullable<CodeContextRepoDTO['graphTooLarge']>;
  locale: string;
  t: Awaited<ReturnType<typeof getTranslations<'code.repositories'>>>;
}) {
  return (
    <div className="flex basis-full items-start gap-1.5 font-sans text-sm">
      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-(--el-warning)" aria-hidden />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-(--el-warning-text)">
          {t('refusedForSize.title', {
            size: formatGraphSize(refusal.sizeBytes, locale),
            cap: formatGraphSize(refusal.capBytes, locale),
          })}
        </p>
        <p className="text-(--el-text-secondary)">
          {repo.indexState === 'never' ? null : <>{t('refusedForSize.lastGraph')} </>}
          {t.rich('refusedForSize.remedy', {
            code: (chunks) => <code className="font-mono text-xs text-(--el-text)">{chunks}</code>,
          })}
        </p>
      </div>
    </div>
  );
}

type RepositoriesT = Awaited<ReturnType<typeof getTranslations<'code.repositories'>>>;

/**
 * Every time on a search line: the service's own timestamp, ABSOLUTE, at the
 * locale's medium date and short time (design/code-context §18.4). Never relative —
 * "5 minutes ago" would read so for ever on a page nobody reloads. Pinned to UTC,
 * the zone every absolute time on the app renders in (`i18n/request.ts`).
 */
function formatSearchTime(iso: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(iso));
}

/** A job id at the git short-sha length (§18.4): a full uuid would wrap the row. */
const SHORT_JOB_ID_LENGTH = 8;

const monoCode = (chunks: ReactNode) => (
  <code className="font-mono text-xs text-(--el-text)">{chunks}</code>
);

/** §18.4 `lastFailure` — appended to either line, the service's words verbatim. */
function failureSentence(failure: CodeSearchIndexFailureDTO, locale: string, t: RepositoriesT) {
  return t.rich('searchIndex.lastFailure', {
    failedAt: formatSearchTime(failure.failedAt, locale),
    reason: failure.reason,
    message: failure.message,
    code: monoCode,
  });
}

/**
 * ⚠️ WHETHER THE REPOSITORY'S SEARCH ANSWERS (Bug MOTIR-12245 · design MOTIR-12506,
 * design/code-context §18, `code-context--search-index.mock.html`).
 *
 * A SECOND fact beside the chip, never folded into it: "Indexed" claims a graph
 * exists, never that search answers, so a current graph can carry a missing-index
 * warning and a stale one none (§18.3). A row carries at most one freshness warning
 * (unchanged) and at most ONE search line, its last child but for a size refusal.
 *
 *  - `building` (state 2) — a NEUTRAL full-width line, secondary ink, no glyph:
 *    something is building the index and nothing is wrong with the product.
 *  - `missing` (state 3) — the warning: §10.1's ink and `TriangleAlert`, then the
 *    incomplete-layers sentence and the re-index remedy in the secondary ink. The
 *    remedy is a sentence, not a button — the section keeps its one affordance (§3).
 *  - either with a last failure (state 4) — one more sentence, verbatim.
 *
 * Like §10.1 it promises nothing about when: a build that keeps losing its leases may
 * never finish (MOTIR-12236). `answering`, `null` and `unavailable` draw no line here.
 */
function SearchIndexLine({
  search,
  locale,
  t,
}: {
  search: CodeSearchIndexDTO;
  locale: string;
  t: RepositoriesT;
}) {
  if (search.state === 'building') {
    const { job } = search;
    const jobId = job.jobId.slice(0, SHORT_JOB_ID_LENGTH);
    return (
      <p className="basis-full font-sans text-sm text-(--el-text-secondary)">
        {job.startedAt !== null
          ? t.rich('searchIndex.building.jobStarted', {
              jobId,
              startedAt: formatSearchTime(job.startedAt, locale),
              code: monoCode,
            })
          : t.rich('searchIndex.building.jobQueued', {
              jobId,
              enqueuedAt: formatSearchTime(job.enqueuedAt, locale),
              code: monoCode,
            })}
        {search.lastFailure !== null ? (
          <> {failureSentence(search.lastFailure, locale, t)}</>
        ) : null}
      </p>
    );
  }
  if (search.state !== 'missing') return null;
  return (
    <div className="flex basis-full items-start gap-1.5 font-sans text-sm">
      <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-(--el-warning)" aria-hidden />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-(--el-warning-text)">{t('searchIndex.missing.title')}</p>
        <p className="text-(--el-text-secondary)">
          {search.incompleteSince !== null ? (
            <>
              {t('searchIndex.incomplete', {
                count: search.incompleteLayers,
                since: formatSearchTime(search.incompleteSince, locale),
              })}{' '}
            </>
          ) : null}
          {t('searchIndex.missing.remedy')}
        </p>
        {search.lastFailure !== null ? (
          <p className="text-(--el-text-secondary)">
            {failureSentence(search.lastFailure, locale, t)}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export async function CodeRepositories({
  repos,
  searchIndexes,
}: {
  repos: CodeContextRepoDTO[];
  /**
   * Each repository's search answer, by `repoRef` (MOTIR-12245). A ref absent from
   * the map, or `null`, says nothing about search and draws nothing.
   */
  searchIndexes: CodeSearchIndexesDTO;
}) {
  const t = await getTranslations('code.repositories');
  const locale = await getLocale();
  const labels = {
    indexed: t('index.indexed'),
    stale: t('index.stale'),
    indexing: t('index.indexing'),
    never: t('index.never'),
  };

  if (repos.length === 0) {
    // ⚠️ NOT A FAILURE, AND THE COPY SAYS SO. A project with no configured
    // repository is an ordinary state — it is how every project starts — so this
    // names where the set is configured rather than reporting an absence.
    return (
      <EmptyState
        title={t('emptyTitle')}
        description={t('emptyDescription')}
        action={
          <Link
            href="/settings/project/repositories"
            className="text-sm text-(--el-link) underline-offset-2 hover:underline"
          >
            {t('manageLink')}
          </Link>
        }
      />
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-col gap-2" aria-label={t('listLabel')}>
        {repos.map((repo) => {
          const drift = driftLine(repo.indexState, repo.commitsBehind, t);
          const notUpdating = notUpdatingLine(repo, t);
          const search = searchIndexes[repo.repoRef] ?? null;
          return (
            <li
              key={repo.repoRef}
              className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-(--radius-card) border border-(--el-border) bg-(--el-card) px-(--spacing-card-padding) py-(--spacing-card-padding-12)"
            >
              <span className="flex min-w-0 items-center gap-2">
                <FolderGit2 className="h-4 w-4 shrink-0 text-(--el-text-secondary)" aria-hidden />
                <span className="truncate font-medium text-(--el-text-strong)">{repo.repoRef}</span>
              </span>

              <span className="flex shrink-0 items-center gap-1.5 font-sans text-xs text-(--el-text-secondary)">
                {repo.provider === 'gitlab' ? (
                  <GitlabMark className="h-3.5 w-3.5" aria-hidden />
                ) : (
                  <GithubMark className="h-3.5 w-3.5" aria-hidden />
                )}
                {t(`provider.${repo.provider === 'gitlab' ? 'gitlab' : 'github'}`)}
              </span>

              <VerdictPill indexState={repo.indexState} labels={labels} />

              {/* The drift sits BESIDE the verdict, never inside it — the chip
                  says which state, the line says how far. A chip reading the
                  count would collapse two facts a reader needs separately. */}
              {drift !== null ? (
                <span className="shrink-0 font-sans text-sm text-(--el-text-secondary)">
                  {drift}
                </span>
              ) : null}

              {/* ⚠️ THE CONSEQUENCE, on the row it is about (MOTIR-2105). It is
                  drawn in the WARNING ink rather than the secondary one because
                  §10 puts this state one register up from the invitation
                  grammar: it reports that plans are being produced against code
                  that is not the code, which is a defect in the output rather
                  than an optional improvement to it. Still not alarming — no
                  red, no destructive family, no blocking. */}
              {notUpdating !== null ? (
                <span className="flex shrink-0 items-center gap-1.5 font-sans text-sm text-(--el-warning-text)">
                  <TriangleAlert className="h-3.5 w-3.5 text-(--el-warning)" aria-hidden />
                  {notUpdating}
                </span>
              ) : null}

              {/* ⚠️ THE STATUS READ FAILED (§18.5): one secondary-ink sentence in the
                  drift line's place and ink, no glyph. A bare row would read as
                  "search answers", and a warning would claim a defect nobody saw. */}
              {search?.state === 'unavailable' ? (
                <span className="shrink-0 font-sans text-sm text-(--el-text-secondary)">
                  {t('searchIndex.unavailable')}
                </span>
              ) : null}

              {/* The search line is the row's last child — except a size refusal,
                  whose block stays last with this line directly above it (§18.6). */}
              {search !== null ? <SearchIndexLine search={search} locale={locale} t={t} /> : null}

              {repo.graphTooLarge !== null ? (
                <RefusedForSizeBlock
                  repo={repo}
                  refusal={repo.graphTooLarge}
                  locale={locale}
                  t={t}
                />
              ) : null}
            </li>
          );
        })}
      </ul>

      {/* The section's ONLY affordance (§3, as amended by MOTIR-4866). */}
      <p className="text-sm text-(--el-text-secondary)">
        <Link
          href="/settings/project/repositories"
          className="text-(--el-link) underline-offset-2 hover:underline"
        >
          {t('manageLink')}
        </Link>
      </p>
    </div>
  );
}
