import { notFound, redirect } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { Activity } from 'lucide-react';
import { getSession } from '@/lib/auth';
import { getActiveProject } from '@/lib/projects';
import {
  NotProjectAdminError,
  PermissionDeniedError,
  ProjectNotFoundError,
} from '@/lib/projects/errors';
import { allSettledOrThrow } from '@/lib/async/allSettledOrThrow';
import { projectAccessService } from '@/lib/services/projectAccessService';
import { canOfferNavDestination } from '@/lib/settings/projectNavAccess';
import { EmptyState } from '@/components/ui/EmptyState';
import { resolveCodeContextState } from '@/lib/services/codeContextService';
import { readProjectCodeIndexes } from '@/lib/services/codeSearchIndexService';
import type {
  CodeAuditSurfaceDTO,
  ConventionSurfaceDTO,
  RepoAuditSurfaceDTO,
} from '@/lib/dto/codeHealth';
import { loadCodeHealthSurfaces } from './_health';
import { CodeHealthClient } from './_components/CodeHealthClient';
import { CodeRepositories } from './_components/CodeRepositories';
import { CodeSections } from './_components/CodeSections';
import { sectionFromParam } from './_section';
import { NO_PROJECT_PATH } from '@/lib/navigation/landing';

// THE CODE PAGE (Story MOTIR-1754 · MOTIR-1768) — one room, two sections.
//
// It replaces `/code-health`, which now permanently redirects here, and it is
// the door the `Code` rail row opens (MOTIR-4643 owns the row itself).
//
// ⚠️ THE ROW IS BROWSE-REACHABLE AND EACH SECTION KEEPS ITS OWN GATE
// (design/code-context §2.1). This is the whole reason the collapse is legal.
// `/code-health` asserts `ai:configure`; the old `Git` row was ungated on
// purpose, because connecting your own account is *"the one action nobody can
// take on [a member's] behalf"*. A naive collapse fails either way — one gated
// row takes a capability off every member, one ungated row widens an audit to
// everyone. So: Repositories is browse-reachable, and Health is READ with
// `ai:plan` (the member key) and WRITTEN with `ai:configure` (MOTIR-9173,
// amending §2.1's "Health is admin-only"): a member sees the audit and the
// convention read-only, an admin also gets the editor and the re-audit
// controls, and a role holding neither read key gets Health's own admin-only
// empty state rather than a refusal.
//
// ⚠️ WHICH MEANS THE GATE MAY NOT SIT ON THE PAGE. The surface this absorbed
// returned a whole-page `EmptyState` on `NotProjectAdminError`; doing that here
// would take Repositories away from every member, which is the capability loss
// §3.1 forbids. The catch is scoped to the Health read alone.

// ── MOTIR-3446 — THE AWAIT COUNT IS A TRIGGER, NOT THE FINDING ──────────────
//
// Carried forward from the surface this absorbed, and RE-MEASURED for the split
// (MOTIR-1768). It is kept because a measurement in a pull-request body is
// somewhere nobody looks: the next sweep driven by an await count should meet
// this before it starts rather than re-derive it.
//
//   GATE — 3, and they must stay ahead of any paint
//     getSession · getTranslations('code') · getActiveProject
//
//   GENUINELY DEPENDENT — 2, each needing the previous one's output
//     resolveCodeContextState(projectId, ctx)  needs the project → yields repoRefs
//     loadCodeHealthSurfaces(..., repoRefs)    needs repoRefs
//
//   ALREADY CONCURRENT — the fan-out machinery, now in `./_health`
//     the two per-repo leaves (getAudit / getConvention) and the three
//     `allSettledOrThrow` call sites that fan them out. Untouched by the move.
//
// So there is NOTHING LEFT TO PARALLELISE, and that is the honest result rather
// than a gap. The expensive part — an audit and a convention for every indexed
// repository — has been concurrent since MOTIR-3077, and the serial remainder is
// serial because each step consumes the previous step's output.
//
// ⚠️ THE SPLIT DID NOT ADD A ROUND TRIP. `resolveCodeContextState` replaced
// `resolveCodeContext` one for one: both are a single transaction over the same
// database, neither reaches a motir-ai client, and the new one answers a
// STRICTER question (the project's set rather than the workspace's grant list)
// for the same cost.
//
// ⚠️ NO BOUNDARY IS ADDED, and that is a deferral with a named reason.
// `design/coding-convention/design-notes.md` § The streaming allocation at
// ARRIVAL gives this surface verdict NONE: a boundary would buy only the
// `Header` painting ahead of the island, and buying more means handing
// `CodeHealthClient` a pending state nobody has drawn.

export const dynamic = 'force-dynamic';

function Header({ title, subtitle }: { title: string; subtitle: string }) {
  return (
    <header className="flex flex-col gap-1">
      <h1 className="flex items-center gap-2 font-serif text-2xl font-semibold text-(--el-text)">
        <Activity className="h-6 w-6 text-(--el-text-secondary)" aria-hidden />
        {title}
      </h1>
      <p className="text-sm text-(--el-text-muted)">{subtitle}</p>
    </header>
  );
}

export default async function CodePage({
  searchParams,
}: {
  // ⚠️ THE SECTION IS RESOLVED ON THE SERVER, AND IT HAS TO BE (MOTIR-1754).
  // `CodeSections` used to seed itself from `useSearchParams()` inside a
  // `useState` initialiser. That initialiser runs during the SERVER render,
  // where the hook yields an EMPTY set — so the server always painted
  // Repositories, hydration reused that state, and `/code?section=health` never
  // opened Health. The whole point of the planning banner's deep link ("Review
  // code health", in ONE click) died there, and it is invisible from inside the
  // page: the Health body IS in the DOM, just `hidden`.
  searchParams: Promise<{ section?: string; repo?: string }>;
}) {
  const session = await getSession();
  if (!session) redirect('/sign-in');

  const t = await getTranslations('code');
  const ctx = await getActiveProject();

  // No active project: the reader can enter none of the workspace's projects
  // (MOTIR-6548) — the no-project landing, never `/sign-in`, which would
  // bounce a signed-in reader straight back.
  if (!ctx) redirect(NO_PROJECT_PATH);

  const svcCtx = { userId: ctx.userId, workspaceId: ctx.workspaceId };

  // ⚠️ THE PROJECT'S SET, NOT THE WORKSPACE'S GRANT LIST (§1, and MOTIR-1767's
  // correction). `resolveCodeContextState` resolves `project_repository` and
  // joins each row's freshness from the ONE derivation — so two projects in one
  // workspace with different sets render different lists, which is the property
  // the whole section exists to have.
  //
  // The `ai:configure` check rides the SAME wave: it needs only the project, so
  // it must not add a serial read to the page's chain (MOTIR-3449's ratchet).
  //
  // ⚠️ SO DOES THE SEARCH-INDEX READ (MOTIR-12245, design/code-context §18). It is
  // the page's one motir-ai read on the Repositories side, and it needs only the
  // project too, so it joins this wave rather than adding a step after it. It
  // never rejects on a motir-ai failure: each repository's failed read is that
  // row's own `unavailable` sentence (§18.5). The same status read answers each
  // repository's first index too (MOTIR-12758, §19): one read per row, not two.
  const [codeContext, held, codeIndexes] = await allSettledOrThrow([
    resolveCodeContextState(ctx.projectId, svcCtx),
    projectAccessService.getPermissions(ctx.projectId, svcCtx),
    readProjectCodeIndexes(ctx.projectId, svcCtx),
  ]);
  // ⚠️ THE CODE ROOM IS NOT OFFERED IN EVERY PROJECT KIND (Story MOTIR-13098 ·
  // MOTIR-13167). The navigation-access map's kind-taking gate answers for this
  // address — `/code` declares no kind scope, so a build-directly project's answer
  // is false — and the page is `notFound()` BEFORE any node is returned, so no
  // repository name, address, link or list renders for it. The gate adds no read:
  // it reuses the held set the combined read above already resolved.
  if (!canOfferNavDestination('/code', held, ctx.project.kind)) notFound();
  const repoRefs = codeContext.repos.map((repo) => repo.repoRef);

  let audits: RepoAuditSurfaceDTO[] = [];
  let selectedRepoKey: string | null = null;
  let selectedAudit: CodeAuditSurfaceDTO | null = null;
  let conventions: ConventionSurfaceDTO[] = [];
  // ⚠️ NOT AN ERROR — the ADMIN-ONLY state, and it is the Health SECTION's, not
  // the page's. True means this reader's role does not hold the Health READ key
  // and the section says so while everything else on the page keeps working.
  let healthDenied = false;
  // Does the reader hold the WRITE key? Resolved here so the island can hide the
  // editor and the re-audit controls (MOTIR-2258: hide what the actor cannot
  // reach); the write routes refuse a caller without it regardless.
  const canConfigure = held.has('ai:configure');

  if (repoRefs.length > 0) {
    try {
      const surfaces = await loadCodeHealthSurfaces(ctx.projectId, svcCtx, repoRefs);
      audits = surfaces.audits;
      selectedRepoKey = surfaces.selectedRepoKey;
      selectedAudit = surfaces.selectedAudit;
      conventions = surfaces.conventions;
    } catch (err) {
      if (
        err instanceof NotProjectAdminError ||
        err instanceof PermissionDeniedError ||
        err instanceof ProjectNotFoundError
      ) {
        healthDenied = true;
      } else {
        // Everything else is a genuine server error and is RETHROWN. There is no
        // `MotirAiError` arm: the per-repo containment in `_health.ts` absorbs
        // every one of them, so such an arm could never execute (MOTIR-3719).
        throw err;
      }
    }
  }

  const query = await searchParams;

  return (
    <div className="flex flex-col gap-6">
      <Header title={t('title')} subtitle={t('subtitle')} />
      <CodeSections
        initialSection={sectionFromParam(query.section)}
        label={t('sectionsLabel')}
        repositoriesLabel={t('tabs.repositories')}
        healthLabel={t('tabs.health')}
        repositories={
          <CodeRepositories
            repos={codeContext.repos}
            searchIndexes={codeIndexes.searchIndexes}
            firstIndexes={codeIndexes.firstIndexes}
            // §19.5: Resume is drawn for the key the server action checks.
            canResume={held.has('repository:manage')}
            // §20 (MOTIR-13140): which folders precise reading skips, and who may change it.
            preciseSkips={codeIndexes.preciseSkips}
            canManage={held.has('repository:manage')}
          />
        }
        health={
          healthDenied ? (
            <EmptyState title={t('adminOnlyTitle')} description={t('adminOnlyDescription')} />
          ) : (
            <CodeHealthClient
              projectId={ctx.projectId}
              repoRefs={repoRefs}
              initialAudits={audits}
              initialSelectedRepoKey={selectedRepoKey}
              initialSelectedAudit={selectedAudit}
              initialConventions={conventions}
              canConfigure={canConfigure}
              initialConventionRepo={query.repo ?? null}
            />
          )
        }
      />
    </div>
  );
}
